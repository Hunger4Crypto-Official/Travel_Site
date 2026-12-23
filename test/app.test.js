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
  assert.match(action({ booking: 'live' }).text, /Book this/);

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
  const confirm = body.children[0].children[0].children.at(-1);
  await confirm.onclick();
  await confirm.onclick();
  app.openBooking(offer());
  await body.children.at(-1).children[0].children.at(-1).onclick();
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
  app.renderBriefing(box, briefing(['2026-12-01', '2026-12-08', '2026-12-25', '2027-01-01', '2027-04-03', '2027-04-05', '2027-04-25', '2027-05-01', '2027-06-04']), true);
  assert.match(box.text, /Upcoming public holidays/);
  assert.match(box.text, /2026-12-25.*2027-01-01.*2027-05-01/);
  assert.doesNotMatch(box.text, /2026-12-0|2027-06-04/);

  const stale = node();
  app.renderBriefing(stale, briefing(['2026-12-01']), true);
  assert.doesNotMatch(stale.text, /public holidays/);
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
function watchApp({ alertsList = {}, created = { triggered: false }, fields = {}, setup = '' } = {}) {
  const sent = [];
  const loaded = loadApp({
    fields,
    fetch: async (path, init) => {
      if (init.method === 'POST') { sent.push(JSON.parse(init.body)); return jsonResponse(201, { data: created }); }
      return jsonResponse(200, { data: { alerts: [], ...alertsList } });
    }
  });
  loaded.run(`state.lastQuery={type:'flights',query:{from:'LAX',to:'JFK',date:'2027-05-01'}}; state.offers=${JSON.stringify([watchOffer])}; ${setup}`);
  return { ...loaded, sent, save: () => loaded.body.find(/Start watching/).onclick() };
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
  const { app, run } = watchApp({ alertsList: { alerts: [watch(), watch({ lastPrice: 240, triggered: true }), watch({ active: false, threshold: null })] } });
  await app.loadWatches();
  const [waiting, reached, ended] = run("document.getElementById('watchList')").children.map((line) => line.text);
  assert.match(waiting, /LAX to JFK watching.*2027-05-01.*Target USD 250.*no live price seen yet/);
  assert.match(reached, /target reached.*last price USD 240/);
  assert.match(ended, /ended.*No target set/);
});

test('the sign-up screen promises only what a free account gets', () => {
  const { app, node } = loadApp({ fetch: quiet });
  const view = node();
  app.renderAuth(view);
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
