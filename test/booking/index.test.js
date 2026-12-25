import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBookingService, serializeBody } from '../../src/booking/index.js';

const baseConfig = {
  bookingEnabled: true, ordersFile: null, ordersMaxEntries: 100,
  duffelToken: null, duffelEnv: 'test',
  hotelbedsApiKey: null, hotelbedsSecret: null, hotelbedsEnv: 'test',
  providerTimeoutMs: 8000
};

test('serializeBody stringifies objects and passes strings/empties through', () => {
  assert.equal(serializeBody({ a: 1 }), '{"a":1}');
  assert.equal(serializeBody('already'), 'already');
  assert.equal(serializeBody(null), null);
  assert.equal(serializeBody(undefined), undefined);
});

test('createBookingService returns null when disabled and wires both adapters when enabled', () => {
  assert.equal(createBookingService({ ...baseConfig, bookingEnabled: false }), null);
  const svc = createBookingService(baseConfig);
  assert.deepEqual([...svc.adapters.keys()].sort(), ['flights', 'hotels']);
});

test('the injected fetch is used once credentials are set, with an object body serialized to a string', async () => {
  const captured = [];
  const fakeFetch = async (url, opts) => {
    captured.push({ url, opts });
    return { data: { id: 'duf_1', booking_reference: 'REF9', total_amount: '300.00', total_currency: 'USD' } };
  };
  const svc = createBookingService({ ...baseConfig, duffelToken: 'live-token' }, { fetchJson: fakeFetch });
  const order = await svc.createOrder(
    { type: 'flights', offer: { type: 'flights', id: 'off_1', price: { total: 300, currency: 'USD' } }, passengers: [{ givenName: 'Ada', familyName: 'Lovelace' }], contact: { email: 'ada@example.com' } },
    { principal: 'user:1' }
  );
  assert.equal(order.confirmation, 'REF9');
  assert.equal(order.live, false, 'the supplier test environment makes no real reservation');
  assert.equal(captured.length, 1);
  assert.equal(typeof captured[0].opts.body, 'string', 'the object body was serialized');
  assert.equal(captured[0].opts.timeoutMs, 8000);
});

test('bookings with live supplier credentials are refused until the adapters are production ready', () => {
  const live = createBookingService({ ...baseConfig, duffelToken: 'duffel_live_abc', hotelbedsApiKey: 'k', hotelbedsSecret: 's', hotelbedsEnv: 'production' });
  assert.equal(live.modeFor('flights'), null, 'a live token counts as live even with DUFFEL_ENV=test');
  assert.equal(live.modeFor('hotels'), null);
});

test('production refuses sandbox and supplier test bookings', () => {
  for (const credentials of [{}, { duffelToken: 'duffel_test_abc', hotelbedsApiKey: 'k', hotelbedsSecret: 's' }]) {
    const service = createBookingService({ ...baseConfig, ...credentials, nodeEnv: 'production' });
    assert.equal(service.modeFor('flights'), null);
    assert.equal(service.modeFor('hotels'), null);
  }
});

test('with supplier credentials, only offers that supplier quoted can be booked here', async () => {
  const service = createBookingService({ ...baseConfig, duffelToken: 'duffel_test_abc', hotelbedsApiKey: 'k', hotelbedsSecret: 's' }, { fetchJson: async () => { throw new Error('not expected'); } });
  assert.equal(service.modeFor('flights', { id: 'off_1' }), 'demo');
  assert.equal(service.modeFor('flights', { id: 'skyscanner-1' }), null);
  assert.equal(service.modeFor('hotels', { id: 'hotelbeds-1', details: { rateKey: 'R' } }), 'demo');
  assert.equal(service.modeFor('hotels', { id: 'bookingcom-1', details: {} }), null);
  await assert.rejects(
    () => service.createOrder({ type: 'hotels', offer: { id: 'bookingcom-1', price: { total: 1, currency: 'USD' } }, passengers: [{ givenName: 'A', familyName: 'B' }], contact: { email: 'a@b.com' } }),
    (err) => err.statusCode === 400 && /provider site/.test(err.message)
  );
  assert.equal(service.store.count(), 0);
  assert.equal(createBookingService(baseConfig).modeFor('hotels', { id: 'demo-1' }), 'demo', 'the sandbox takes any offer');
});
