import test from 'node:test';
import assert from 'node:assert/strict';
import { jsonResponse, loadApp } from './helpers/appScript.js';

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
