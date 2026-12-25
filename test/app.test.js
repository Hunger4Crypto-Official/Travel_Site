import test from 'node:test';
import assert from 'node:assert/strict';
import { freezeClock, jsonResponse, loadApp } from './helpers/appScript.js';

const DEMO = 'DEMO, not a real booking';
const order = (over = {}) => ({ id: 'o1', type: 'flights', status: 'confirmed', provider: 'duffel', confirmation: 'ABC123', offer: { title: 'LAX to JFK' }, price: { currency: 'USD' }, total: 306, live: false, ...over });
const offer = (over = {}) => ({ id: 'off_1', type: 'flights', title: 'LAX to JFK', price: { total: 300, currency: 'USD' }, booking: 'demo', ...over });
const quiet = async () => jsonResponse(200, { data: null });

test('the confirmation says "You are booked" only for a live order', () => {
  const demo = loadApp({ fetch: quiet });
  demo.app.showConfirmation(order());
  assert.match(demo.body.text, /You are not booked/);
  assert.ok(demo.body.text.includes(DEMO));
  assert.doesNotMatch(demo.body.text, /You are booked/);

  const live = loadApp({ fetch: quiet });
  live.app.showConfirmation(order({ live: true }));
  assert.match(live.body.text, /You are booked/);
  assert.ok(!live.body.text.includes(DEMO));
});

test('trips label every order that is not live', async () => {
  const { app, node, run } = loadApp({ fetch: async () => jsonResponse(200, { data: { orders: [order(), order({ id: 'o2', live: true })] } }) });
  run("state.me = { email: 'ada@example.com', tier: 'free' }");
  const view = node();
  await app.renderTrips(view);
  assert.equal(view.text.split(DEMO).length - 1, 1);
});

test('an offer leads to a demo, a live booking, the provider site, or a plain statement', () => {
  const { app, node } = loadApp({ fetch: quiet });
  const action = (over) => { const card = node(); app.offerAction(card, offer(over)); return card; };
  assert.match(action({}).text, /Try a demo booking/);
  assert.match(action({ booking: 'live' }).text, /Book here/);

  const partner = action({ booking: null, deepLink: 'https://partner.example/x?marker=1', affiliate: { id: '1' } });
  assert.match(partner.find(/<a /).html, /href="https:\/\/partner\.example\/x\?marker=1"/);
  assert.match(partner.text, /We may earn a commission/);
  assert.doesNotMatch(action({ booking: null, deepLink: 'https://partner.example/x' }).text, /commission/);

  assert.match(action({ booking: null }).text, /cannot be booked here/);
  assert.equal(action({ booking: null, deepLink: 'javascript:alert(1)' }).find(/<a /), null);
});

test('the booking sheet says a demo reserves and charges nothing', () => {
  const { app, body, run } = loadApp({ fetch: quiet });
  run("state.me = { email: 'ada@example.com', tier: 'free' }");
  app.openBooking(offer());
  assert.ok(body.text.includes(DEMO));
  assert.match(body.text, /nothing is charged/);
});

test('every tap on one booking sheet sends the same key, and a new sheet sends another', async () => {
  const keys = [];
  const { app, body, run } = loadApp({ fetch: async (path, init) => { keys.push(init.headers['idempotency-key']); throw new Error('connection lost'); } });
  run("state.me = { email: 'ada@example.com', tier: 'free' }");
  app.openBooking(offer());
  await body.children[0].submit();
  await body.children[0].submit();
  app.openBooking(offer());
  await body.children.at(-1).submit();
  assert.match(keys[0], /^[0-9a-f]{32}$/);
  assert.equal(keys[1], keys[0]);
  assert.notEqual(keys[2], keys[0]);
});

test('subscribing keeps its key until the outcome is known', async () => {
  const keys = [];
  const answers = [() => { throw new Error('connection lost'); }, () => jsonResponse(409, {}), () => jsonResponse(400, {}), () => jsonResponse(400, {})];
  const { app } = loadApp({ fetch: async (path, init) => { keys.push(init.headers['idempotency-key']); return answers.shift()(); } });
  for (let i = 0; i < 4; i += 1) await app.subscribe('gold');
  assert.equal(keys[1], keys[0]);
  assert.equal(keys[2], keys[0]);
  assert.notEqual(keys[3], keys[0], 'a definite refusal ends the attempt');
});

test('a briefing lists the holidays still ahead, also when it was saved weeks ago', () => {
  const { app, node, run } = loadApp({ fetch: quiet });
  freezeClock(run, '2026-12-23T10:00:00Z');
  const briefing = (dates) => ({
    destination: { name: 'Lisbon', timezone: 'Europe/Lisbon' },
    sections: { holidays: { status: 'ok', data: { holidays: dates.map((date) => ({ date, name: `Day ${date}` })) } } }
  });

  const box = node();
  app.renderBriefing(box, briefing(['2026-12-01', '2026-12-08', '2026-12-25', '2027-01-01', '2027-04-03', '2027-04-05', '2027-04-25', '2027-05-01', '2027-06-04']), Date.parse('2026-12-02T10:00:00Z'));
  assert.match(box.text, /saved/);
  assert.match(box.text, /Upcoming public holidays/);
  assert.match(box.text, /Day 2026-12-25.*Day 2027-01-01.*Day 2027-05-01/);
  assert.doesNotMatch(box.text, /Day 2026-12-0|Day 2027-06-04/);

  const stale = node();
  app.renderBriefing(stale, briefing(['2026-12-01']), 1);
  assert.doesNotMatch(stale.text, /public holidays/i);
});

test('the concierge tab is hidden only when the server says the concierge is off', async () => {
  const tab = async (status) => {
    const { app, run } = loadApp({ fetch: async (path) => jsonResponse(path === '/v1/concierge' ? status : 404, { error: { message: 'x' } }) });
    await app.boot();
    await new Promise((resolve) => setImmediate(resolve));
    return run("document.getElementById('tab-concierge').style.display");
  };
  assert.equal(await tab(404), 'none');
  assert.equal(await tab(400), undefined);
  assert.equal(await tab(401), undefined);
});

const watchOffer = { freshness: 'live', provider: 'sky', price: { total: 312, currency: 'EUR' } };

// Opens the watch sheet for a LAX to JFK search and returns what the app sent.
function watchApp({ comparable = true, alertsList = {}, created = { triggered: false }, fields = {}, setup = '' } = {}) {
  const sent = [];
  const loaded = loadApp({
    fields,
    fetch: async (path, init) => {
      if (init.method === 'POST') { sent.push(JSON.parse(init.body)); return jsonResponse(201, { data: created }); }
      return jsonResponse(200, { data: { alerts: [], ...alertsList } });
    }
  });
  loaded.run(`state.lastQuery={type:'flights',query:{from:'LAX',to:'JFK',date:'2027-05-01'}}; state.found={priceComparable:${comparable}}; state.offers=${JSON.stringify([watchOffer])}; ${setup}`);
  return { ...loaded, sent, save: () => loaded.body.children.at(-1).submit() };
}

test('watching a price asks for a target and sends it with the currency shown', async () => {
  const { app, body, sent, save, setField } = watchApp();
  await app.createWatch();
  assert.match(body.text, /Lowest now: EUR 312/);
  assert.match(body.text, /We do not send email/);
  assert.doesNotMatch(body.text, /Notify me on this device/); // push is not configured here

  await save();
  assert.equal(sent.length, 0); // no target, no watch
  assert.match(body.text, /Enter the price you are waiting for/);
  setField('w_target', '250');
  await save();
  assert.deepEqual(sent, [{ type: 'flights', from: 'LAX', to: 'JFK', date: '2027-05-01', threshold: 250, currency: 'EUR' }]);
});

test('the watch sheet calls a price the lowest only when prices can be compared', async () => {
  const shown = async (setup) => { const { app, body } = watchApp({ comparable: false, setup }); await app.createWatch(); return body.text; };
  const estimate = await shown('state.offers[0].price.estimated=true;');
  assert.match(estimate, /Current estimate: EUR 312/);
  const mixed = await shown('');
  assert.match(mixed, /Current price: EUR 312/);
  for (const text of [estimate, mixed]) assert.doesNotMatch(text, /lowest/i);
});

test('a watch for a search without a date says when it ends', async () => {
  const note = /This search has no date, so the watch ends after 90 days/;
  const dated = watchApp();
  await dated.app.createWatch();
  assert.doesNotMatch(dated.body.text, note);
  const undated = watchApp({ setup: 'delete state.lastQuery.query.date;' });
  await undated.app.createWatch();
  assert.match(undated.body.text, note);
});

test('the watch sheet is plain about demo prices', async () => {
  const { app, body } = watchApp({ setup: "state.offers[0].freshness='demo';" });
  await app.createWatch();
  assert.match(body.text, /These are demo prices/);
  assert.doesNotMatch(body.text, /Lowest now/);
});

test('a member can have the watch notify this device', async () => {
  const { app, sent, save, body, setField, run } = watchApp({
    alertsList: { pushPublicKey: 'BKey' },
    setup: `window.PushManager={}; window.Notification=globalThis.Notification={permission:'default',answer:'denied',async requestPermission(){ return this.answer; }};
      navigator.serviceWorker={ready:Promise.resolve({pushManager:{subscribe:async(o)=>({endpoint:'https://fcm.googleapis.com/'+o.applicationServerKey})}})};`
  });
  await app.createWatch();
  assert.match(body.text, /Notify me on this device/);
  setField('w_target', '250');
  run("document.getElementById('w_push').checked=true");
  await save();
  assert.equal(sent.length, 0);
  assert.match(body.text, /Notifications are blocked/);
  run("Notification.answer='granted'");
  await save();
  assert.equal(sent[0].pushEndpoint, 'https://fcm.googleapis.com/BKey');
});

test('the watch list shows target, last price, and state', async () => {
  const watch = (fields) => ({ id: 'w', type: 'flights', query: { from: 'LAX', to: 'JFK', date: '2027-05-01' }, currency: 'USD', threshold: 250, lastPrice: null, active: true, triggered: false, ...fields });
  const { app, run } = watchApp({ alertsList: { alerts: [watch(), watch({ lastPrice: 240, triggered: true }), watch({ active: false, threshold: null }), watch({ query: { from: 'LAX', to: 'JFK' }, endsAt: Date.UTC(2027, 2, 9, 12) })] } });
  await app.loadWatches();
  const [waiting, reached, ended, undated] = run("document.getElementById('watchList')").children.map((line) => line.text);
  assert.match(waiting, /LAX to JFK watching.*2027.*Target USD 250.*no live price seen yet/);
  assert.match(reached, /target reached.*last price USD 240/);
  assert.match(ended, /ended.*No target set/);
  assert.match(undated, /flights until .*2027/);
});

test('the sign-up screen promises only what a free account gets', () => {
  const { app, node } = loadApp({ fetch: quiet });
  const view = node();
  app.renderAuth(view, 'join');
  assert.match(view.text, /Create my account/);
  assert.doesNotMatch(view.text, /member rate|loyalty/i);
});

test('the loyalty card offers no redemption and explains a balance below zero', async () => {
  const summary = { balance: -50, multiplier: 2, redemptionOpen: false, transactions: [] };
  const { app, node, run } = loadApp({ fetch: async (path) => jsonResponse(200, { data: path === '/v1/loyalty' ? summary : { alerts: [] } }) });
  run("state.me = { email: 'ada@example.com', tier: 'silver' }");
  const view = node();
  app.renderAccount(view);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(view.text, /-50 points.*You earn 2 per USD.*cannot be spent yet.*below zero/);
  assert.doesNotMatch(view.text, /redeem|1 USD/i);
});

const plans = [
  { id: 'silver', name: 'Voyager', priceMonthlyUsd: 9.99, benefits: ['2x loyalty points on bookings made here'] },
  { id: 'gold', name: 'Globetrotter', priceMonthlyUsd: 24.99, benefits: ['No service fee on bookings made here'] }
];
const billing = (over = {}) => ({ mode: 'live', plans, tier: 'free', subscriptionStatus: null, subscriptionTier: null, periodEnd: null, ...over });

test('a plan shows its price, renewal, and cancellation terms before the button that agrees to them', async () => {
  const sent = [];
  const { app, node, body, visited } = loadApp({ fetch: async (path, init) => { sent.push([path, init.body]); return jsonResponse(200, { data: { checkoutUrl: 'https://checkout.stripe.com/c/1', member: { tier: 'free' } } }); } });
  const box = node();
  app.renderPlans(box, billing());
  assert.match(box.text, /Voyager USD 9\.99 per month.*Globetrotter USD 24\.99 per month/);
  box.find(/Choose Globetrotter/).onclick();
  assert.deepEqual(sent, [], 'choosing a plan only opens the terms');
  assert.match(body.text, /From today, you pay USD 24\.99 now and USD 24\.99 every month\. It renews automatically until you cancel\..*not refunded/);
  await body.find(/Agree and continue to payment/).onclick();
  assert.deepEqual(sent, [['/v1/billing/subscribe', '{"tier":"gold"}']]);
  assert.deepEqual(visited, ['https://checkout.stripe.com/c/1']);
});

test('the plan card reflects what can be bought and what is owed', () => {
  const { app, node, body } = loadApp({ fetch: quiet });
  const card = (over) => { const box = node(); app.renderPlans(box, billing(over)); return box; };
  const closed = card({ mode: null, plans: [] });
  assert.match(closed.text, /not on sale yet/);
  assert.equal(closed.find(/<button/), null);

  const held = card({ subscriptionTier: 'silver', subscriptionStatus: 'active', periodEnd: 1_900_000_000_000 });
  assert.match(held.text, /Renews on .*Your current plan.*Switch to Globetrotter.*Cancel membership/);
  held.find(/Switch to Globetrotter/).onclick();
  assert.match(body.text, /price difference for the rest of this billing month/);

  const unpaid = card({ subscriptionTier: 'gold', subscriptionStatus: 'past_due' });
  assert.match(unpaid.text, /did not go through.*Pay the open invoice.*Cancel membership/);
  assert.doesNotMatch(unpaid.text, /Switch to|current plan/);

  const demo = loadApp({ fetch: quiet });
  demo.app.openPlan(plans[1], billing({ mode: 'demo' }));
  assert.match(demo.body.text, /DEMO, no real payment.*nothing is charged/);
});

test('cancelling a membership asks first and says what is lost', async () => {
  const sent = [];
  const { app, body } = loadApp({ fetch: async (path) => { sent.push(path); return jsonResponse(500, {}); } });
  app.openCancelPlan();
  assert.deepEqual(sent, []);
  assert.match(body.text, /ends right away.*not refunded/);
  const button = body.find(/Cancel membership now/);
  await button.onclick();
  assert.deepEqual(sent, ['/v1/billing/cancel']);
  assert.equal(button.disabled, false, 'a failed attempt can be repeated');
});

test('after paying, the app waits for the confirmed plan instead of assuming it', async () => {
  let asked = 0;
  const me = () => ({ email: 'ada@example.com', tier: asked > 2 ? 'gold' : 'free', tierName: asked > 2 ? 'Globetrotter' : 'Explorer', benefits: [] });
  const { app, toast, run } = loadApp({ search: '?billing=success', runTimers: true, fetch: async (path) => { if (path === '/v1/me') { asked += 1; return jsonResponse(200, { data: me() }); } return jsonResponse(404, {}); } });
  await app.boot();
  assert.equal(run('state.view'), 'account');
  assert.equal(run('location.search'), '', 'a reload does not wait again');
  for (let i = 0; i < 50 && !/now a Globetrotter/.test(toast()); i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.match(toast(), /You are now a Globetrotter member/);

  const back = loadApp({ search: '?billing=cancelled', fetch: async () => jsonResponse(404, {}) });
  await back.app.boot();
  assert.match(back.toast(), /Nothing was charged/);
});

test('cancelling a trip shows the refund and its deadline, and cancels only when confirmed', async () => {
  const sent = [];
  const quote = { quote: 'q1', refund: { amount: 90.8, currency: 'GBP' }, expiresAt: 1_900_000_000_000 };
  const live = order({ live: true, loyaltyEarned: 300 });
  const { app, node, body, run } = loadApp({ fetch: async (path, init) => { sent.push(`${init.method} ${path}`); return jsonResponse(200, { data: path.endsWith('/cancellation') ? quote : { orders: [live] } }); } });
  run("state.me = { email: 'ada@example.com', tier: 'free' }");
  const view = node();
  await app.renderTrips(view);
  await view.find(/Cancel booking/).onclick();
  assert.deepEqual(sent, ['GET /v1/orders', 'POST /v1/orders/o1/cancellation'], 'one tap cancels nothing');
  assert.match(body.text, /You get back GBP 90\.8.*Offer valid until.*300 points from this trip are taken back/);
  await body.find(/Confirm cancellation/).onclick();
  assert.equal(sent[2], 'DELETE /v1/orders/o1?quote=q1');
});

test('a trip card says what was refunded, and when a cancellation is not confirmed yet', async () => {
  const card = async (over) => {
    const { app, node, run } = loadApp({ fetch: async () => jsonResponse(200, { data: { orders: [order(over)] } }) });
    run("state.me = { email: 'ada@example.com', tier: 'free' }");
    const view = node();
    await app.renderTrips(view);
    return view.text;
  };
  const cancelled = { status: 'cancelled', live: true };
  assert.match(await card({ ...cancelled, refund: { amount: 540, currency: 'USD' } }), /Refund: USD 540/);
  assert.match(await card({ ...cancelled, refund: { amount: 0, currency: 'USD' } }), /No refund/);
  assert.match(await card({ ...cancelled, refund: { amount: null, currency: null } }), /has not said how much/);
  assert.match(await card({ status: 'cancelled' }), /nothing to refund/);
  const pending = await card({ status: 'cancel_pending', live: true });
  assert.match(pending, /cancellation pending.*still booked.*Check the cancellation again/);
  assert.doesNotMatch(pending, /Cancel booking/);
});

const search = (over = {}) => ({ type: 'flights', query: { from: 'lax', to: 'jfk', date: '2027-05-01', adults: '1' }, ...over });
// Shows a search result and returns the page parts a member reads.
function results(found, { lastQuery = search(), me = null } = {}) {
  const { run, app } = loadApp({ fetch: quiet });
  run(`state.lastQuery=${JSON.stringify(lastQuery)}; state.found=${JSON.stringify(found)}; state.offers=state.found.offers; state.me=${JSON.stringify(me)}`);
  app.renderResults();
  return { status: run("document.getElementById('searchStatus')").text, box: run("document.getElementById('results')") };
}

test('results carry the warnings of the engine and name the sources that failed', () => {
  const { box, status } = results({
    message: 'Some sources were unavailable, so more options may exist.',
    priceComparable: true,
    priceContext: { current: 289, average: 328, currency: 'USD', deltaPercent: -12, position: 'below average', windowDays: 30, samples: 5 },
    providers: [{ provider: 'sky-scrapper', status: 'error', error: 'timeout' }, { provider: 'x<y', status: 'error', error: 'auth' }, { provider: 'booking-com', status: 'success' }],
    offers: [offer(), offer({ id: 'off_2' })]
  });
  assert.equal(status, `2 offers for LAX to JFK, ${loadApp({ fetch: quiet }).app.day('2027-05-01')} one way, 1 traveler`);
  assert.match(box.text, /more options may exist/);
  assert.match(box.text, /No answer from: Skyscanner \(took too long\), x&lt;y \(not available\)\./);
  assert.match(box.text, /The lowest price, USD 289, is 12% below the 30-day average of USD 328 .*\(5 searches\)/);
  assert.deepEqual(box.children.filter((card) => card.find(/badge best/)).length, 1);
  assert.match(box.text, /all-in total/);
});

test('an estimate or a sample is never called an all-in total or the lowest', () => {
  const shown = (over) => results({ priceComparable: false, offers: [offer(over)] }).box.text;
  const estimate = shown({ price: { total: 300, currency: 'USD', estimated: true } });
  assert.match(estimate, /estimate, taxes and fees may be added/);
  const sample = shown({ freshness: 'demo', price: { total: 300, currency: 'USD', estimated: true } });
  assert.match(sample, /sample price, not a quote/);

  // Compared with recent prices, which is where the word used to come back.
  const priceContext = { current: 212, average: 210, currency: 'USD', deltaPercent: 1, position: 'near average', windowDays: 30, samples: 3 };
  const compared = (price) => results({ priceComparable: false, cheapest: { price }, priceContext, offers: [offer({ price })] }).box.text;
  const estimateCompared = compared({ total: 212, currency: 'USD', estimated: true });
  assert.match(estimateCompared, /The cheapest estimate, USD 212, is close to the 30-day average/);
  for (const text of [estimate, sample, estimateCompared]) assert.doesNotMatch(text, /all-in total|\blowest\b/);
  // An exact total among estimates.
  const among = compared({ total: 212, currency: 'USD', estimated: false });
  assert.match(among, /The cheapest offer, USD 212, is/);
  assert.doesNotMatch(among, /\blowest\b/);
});

test('no result says why, instead of blaming the dates', () => {
  const { box, status } = results({ message: 'Travel data sources are temporarily unavailable. Please try again shortly.', providers: [{ provider: 'hotelbeds', status: 'error', error: 'daily_limit' }], offers: [] });
  assert.match(status, /temporarily unavailable/);
  assert.match(box.text, /Hotelbeds \(is at its limit for today\)/);
  assert.doesNotMatch(status + box.text, /different dates/);
});

test('the provider link comes first, falls back to another source, and is reported', async () => {
  const sent = [];
  const { app, node } = loadApp({ fetch: async (path, init) => { sent.push([path, init.body]); return jsonResponse(200, { data: {} }); } });
  const box = node();
  app.offerAction(box, offer({ provider: 'hotelbeds', alternatives: [{ provider: 'booking-com', price: { total: 320, currency: 'USD' }, deepLink: 'https://www.booking.com/x', affiliate: { id: '1' } }] }));
  assert.match(box.children[0].text, /^Book on booking\.com for USD 320/);
  assert.match(box.children.at(-1).text, /Try a demo booking/);
  assert.match(box.children.at(-1).html, /ghost/);
  box.children[0].onclick();
  assert.deepEqual(sent, [['/v1/clicks', '{"type":"flights","provider":"booking-com"}']]);
  assert.match(box.text, /We may earn a commission/);

  const insecure = node();
  app.offerAction(insecure, offer({ booking: null, deepLink: 'http://partner.example/x' }));
  assert.equal(insecure.find(/<a /), null);
});

test('a booking asks for every traveler, guesses no name, and sends the trip', async () => {
  let sent;
  const { app, body, run, setField } = loadApp({ fetch: async (path, init) => { if (init.method === 'POST') sent = JSON.parse(init.body); return jsonResponse(200, { data: order() }); } });
  run(`state.me={ email: 'ada.l99@example.com', tier: 'free' }; state.lastQuery=${JSON.stringify(search({ query: { from: 'LAX', to: 'JFK', date: '2027-05-01', returnDate: '2027-05-08', adults: '1', children: '1' } }))}`);
  app.openBooking(offer());
  assert.match(body.text, /exactly as on the passport.*Traveler 1 .*Traveler 2 \(child\)/);
  assert.equal(body.find(/id="b_given0"/).html.includes('value='), false);
  for (const [id, value] of [['b_given0', 'Ada'], ['b_family0', 'Lovelace'], ['b_given1', 'Byron'], ['b_family1', 'King'], ['b_email', 'ada@example.com']]) setField(id, value);
  await body.children[0].submit();
  assert.deepEqual(sent.passengers, [{ givenName: 'Ada', familyName: 'Lovelace' }, { givenName: 'Byron', familyName: 'King' }]);
  assert.deepEqual(sent.trip, { destination: 'JFK', start: '2027-05-01', end: '2027-05-08' });
});

test('a search sends the return date and the travelers, and leaves out what is empty', async () => {
  const paths = [];
  const { app, run, setField } = loadApp({ fetch: async (path) => { paths.push(path); return jsonResponse(200, { data: { offers: [], message: 'x' } }); }, fields: { q_from: 'LAX', q_to: 'JFK', q_date: '2027-05-01', q_adults: '2', q_children: '1' } });
  await app.doSearch();
  setField('q_return', '2027-05-08');
  await app.doSearch();
  run("state.type='cars'");
  for (const [id, value] of [['q_city', 'Miami'], ['q_dropoff', '2027-05-04']]) setField(id, value);
  await app.doSearch();
  assert.deepEqual(paths, [
    '/v1/flights/search?from=LAX&to=JFK&date=2027-05-01&adults=2&children=1',
    '/v1/flights/search?from=LAX&to=JFK&date=2027-05-01&returnDate=2027-05-08&adults=2&children=1',
    '/v1/cars/search?city=Miami&date=2027-05-01&dropoff=2027-05-04'
  ]);
});

const lisbon = { destination: { name: 'Lisbon', timezone: 'Europe/Lisbon' }, sections: {} };

test('a briefing that cannot be loaded falls back to the closest saved one and says so', async () => {
  const saved = (ask, savedAt, name) => ({ ask, savedAt, data: { ...lisbon, destination: { name } } });
  const stored = { 'tc.briefings': JSON.stringify([saved({ city: 'Lisbon', category: 'eat' }, 2e12, 'Any'), saved({ city: 'lisbon', from: '2027-05-01' }, 1e12, 'Trip'), saved({ city: 'Porto' }, 3e12, 'Porto')]) };
  const show = async (ask, fetch) => { const { app, node, run } = loadApp({ stored, fetch }); const out = node(); await app.loadBriefing(out, ask); return `${run("document.getElementById('concStatus')").text} ${out.text}`.trim(); };
  const offline = async () => { throw new TypeError('Failed to fetch'); };
  assert.match(await show({ city: 'Lisbon', from: '2027-05-01' }, offline), /You are offline\. This is the copy saved on .* Trip/);
  assert.match(await show({ city: 'Lisbon' }, offline), / Any/);
  assert.match(await show({ city: 'Lisbon' }, async () => jsonResponse(502, { error: { message: 'Destination lookup is unavailable.' } })), /^Destination lookup is unavailable\. This is the copy/);
  assert.match(await show({ city: 'Faro' }, offline), /^No connection\. Check your network and try again\.$/);
  assert.match(await show({ city: 'Lisbon' }, async () => jsonResponse(404, { error: { message: 'No destination matched' } })), /^No destination matched$/);
});

test('trips that start soon are saved for offline use, once a day and with the town picked before', async () => {
  const asked = [];
  const trip = (id, start, over = {}) => ({ id, status: 'confirmed', trip: { destination: 'Lisbon', start, end: null }, ...over });
  const stored = { 'tc.briefings': JSON.stringify([{ ask: { city: 'Lisbon', from: '2027-01-02', place: '7' }, savedAt: 0, data: lisbon }]) };
  const { app, run } = loadApp({ stored, fetch: async (path) => { asked.push(path); return jsonResponse(200, { data: lisbon }); } });
  freezeClock(run, '2026-12-23T10:00:00Z');
  const orders = [trip('late', '2027-03-01'), trip('soon', '2027-01-02'), trip('gone', '2026-12-01'), trip('off', '2026-12-24', { status: 'cancelled' }), { id: 'old', status: 'confirmed', trip: null }];
  await app.saveSoonBriefings(orders);
  await app.saveSoonBriefings(orders);
  assert.deepEqual(asked, ['/v1/concierge?city=Lisbon&from=2027-01-02&place=7']);
});

test('the stay is flagged in the briefing, and an unknown is not shown as "none"', () => {
  const { app, node, run } = loadApp({ fetch: quiet });
  freezeClock(run, '2026-12-23T10:00:00Z');
  const text = (duringStay) => {
    const box = node();
    app.renderBriefing(box, { ...lisbon, stay: { from: '2027-01-01', to: '2027-01-05' }, sections: { holidays: { status: 'ok', data: { duringStay, holidays: [{ date: '2027-01-01', name: 'New Year' }, { date: '2027-02-01', name: 'Later' }] } } } }, null);
    return box.text;
  };
  assert.match(text([{ date: '2027-01-01', name: 'New Year' }]), /during your stay .*New Year.*Other public holidays Later/);
  assert.match(text([]), /during your stay None\./);
  assert.match(text(null), /could not check the dates of your stay/);
});
