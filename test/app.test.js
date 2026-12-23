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
