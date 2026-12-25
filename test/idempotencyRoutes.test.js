import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { brand } from '../src/config/brand.js';
import { handleRequest } from '../src/routes/router.js';
import { OrderStore } from '../src/booking/orderStore.js';
import { BookingService } from '../src/booking/bookingService.js';
import { createDuffelAdapter } from '../src/booking/duffelAdapter.js';
import { createStripeGateway } from '../src/billing/paymentGateway.js';
import { BillingService } from '../src/billing/billingService.js';
import { AccountStore } from '../src/accounts/accountStore.js';
import { fakeStripe } from './helpers/fakeStripe.js';
import { IdempotencyStore } from '../src/utils/idempotencyStore.js';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const config = { allowedOrigins: ['*'], requireApiKey: true, apiKeys: ['client-key'], trustProxyHops: 0 };

function fakeSupplier(answer = async () => ({ providerRef: 'r1', confirmation: 'C1', status: 'confirmed' })) {
  const calls = [];
  return {
    calls, name: 'fake', supports: 'flights', live: false,
    async book(request) { calls.push(request); return answer(); }
  };
}

async function withServer(adapter, fn, idempotencyStore = new IdempotencyStore()) {
  const store = new OrderStore();
  const bookingService = new BookingService({ store, adapters: [adapter] });
  const server = createServer((req, res) => handleRequest(req, res, { engine: {}, brand, logger, config, bookingService, idempotencyStore }));
  server.listen(0);
  await once(server, 'listening');
  const book = (key, over = {}) => fetch(`http://127.0.0.1:${server.address().port}/v1/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'client-key', ...(key === null ? {} : { 'idempotency-key': key }) },
    body: JSON.stringify({ type: 'flights', offer: { id: 'off_1', price: { total: 100, currency: 'USD' } }, passengers: [{ givenName: 'Ada', familyName: 'Lovelace' }], contact: { email: 'ada@example.com' }, ...over })
  });
  try { await fn({ book, store, idempotencyStore }); } finally { server.close(); await once(server, 'close'); }
}

test('simultaneous requests with one key book once', async () => {
  // The supplier answers only once both duplicates have been turned away.
  let answer;
  const answered = new Promise((resolve) => { answer = resolve; });
  const adapter = fakeSupplier(() => answered);
  await withServer(adapter, async ({ book, store }) => {
    let refused = 0;
    const requests = [book('k'), book('k'), book('k')].map((request) => request.then((res) => {
      if (res.status === 409 && (refused += 1) === 2) answer({ providerRef: 'r1', confirmation: 'C1', status: 'confirmed' });
      return res;
    }));
    const responses = await Promise.all(requests);
    assert.deepEqual(responses.map((res) => res.status).sort(), [201, 409, 409]);
    assert.equal(responses.find((res) => res.status === 409).headers.get('retry-after'), '2');
    assert.equal(adapter.calls.length, 1);
    assert.equal(store.count(), 1);
    const replay = await book('k');
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get('idempotent-replay'), 'true');
  });
});

test('a key is bound to its body, and an unusable key is refused', async () => {
  const adapter = fakeSupplier();
  await withServer(adapter, async ({ book }) => {
    assert.equal((await book('k')).status, 201);
    assert.equal((await book('k', { contact: { email: 'other@example.com' } })).status, 422);
    assert.equal((await book('x'.repeat(201))).status, 400);
    assert.equal((await book(' ')).status, 400);
    assert.equal(adapter.calls.length, 1);
  });
});

test('a refused request frees its key, so the corrected one goes through', async () => {
  await withServer(fakeSupplier(), async ({ book }) => {
    assert.equal((await book('k', { passengers: [] })).status, 400);
    assert.equal((await book('k')).status, 201);
  });
});

test('a supplier failure with an unknown outcome is never tried again under the same key', async () => {
  const timeout = Object.assign(new Error('timed out'), { statusCode: 502 });
  const adapter = fakeSupplier(async () => { throw timeout; });
  await withServer(adapter, async ({ book }) => {
    for (const replayed of [null, 'true']) {
      const res = await book('k');
      assert.equal(res.status, 502);
      assert.equal(res.headers.get('idempotent-replay'), replayed);
      assert.match((await res.json()).error.message, /could not confirm whether this went through/);
    }
    assert.equal(adapter.calls.length, 1);
  });
});

test('a request cut off long ago reports an unknown outcome instead of still running', async () => {
  const idempotencyStore = new IdempotencyStore({ now: () => Date.now() - 600000 });
  idempotencyStore.complete = () => {}; // the process stopped before it could answer
  await withServer(fakeSupplier(), async ({ book }) => {
    await book('k');
    const res = await book('k');
    assert.equal(res.status, 409);
    assert.match((await res.json()).error.message, /could not confirm/);
  }, idempotencyStore);
});

test('a booking still succeeds when its answer cannot be stored, and stays blocked from repeating', async () => {
  const idempotencyStore = new IdempotencyStore();
  idempotencyStore.complete = async () => { throw new Error('database down'); };
  const adapter = fakeSupplier();
  await withServer(adapter, async ({ book }) => {
    assert.equal((await book('k')).status, 201);
    assert.equal((await book('k')).status, 409);
    assert.equal(adapter.calls.length, 1);
  }, idempotencyStore);
});

test('a key that cannot be released does not hide why the request was refused', async () => {
  const idempotencyStore = new IdempotencyStore();
  idempotencyStore.release = async () => { throw new Error('database down'); };
  await withServer(fakeSupplier(), async ({ book }) => {
    const res = await book('k', { passengers: [] });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error.message, /passenger/);
  }, idempotencyStore);
});

test('a body that is not a JSON object is a 400', async () => {
  await withServer(fakeSupplier(), async ({ book }) => {
    assert.equal((await book(null)).status, 201);
  });
  const { readJsonBody } = await import('../src/utils/requestBody.js');
  const { Readable } = await import('node:stream');
  for (const text of ['null', '[]', '"text"', '5']) {
    await assert.rejects(() => readJsonBody(Readable.from([Buffer.from(text)])), (err) => err.statusCode === 400);
  }
});

test('the key reaches Stripe as a header per call, and Duffel as order metadata', async () => {
  const stripe = fakeStripe();
  const accounts = new AccountStore();
  const user = accounts.create({ email: 'a@example.com', passwordHash: 'h' });
  const billing = new BillingService({
    store: accounts, gateway: createStripeGateway({ secretKey: 'sk_test_x', fetchJson: stripe.fetchJson }),
    priceIds: { silver: 'price_s', gold: 'price_g' }, webhookSecret: 'whsec_x', appUrl: 'http://localhost:3000'
  });
  const keyOf = (path) => stripe.calls.filter((call) => call.method === 'POST' && call.path === path).at(-1).headers['Idempotency-Key'];
  await billing.subscribe(user, 'gold', { idempotencyKey: 'abc' });
  assert.equal(keyOf('/checkout/sessions'), 'abc-checkout');
  await billing.subscribe(accounts.get(user.id), 'gold');
  assert.equal(keyOf('/checkout/sessions'), undefined);

  const sent = [];
  const fetchJson = async (url, options) => { sent.push({ url, options }); return { data: { id: 'ord_1' } }; };
  await withServer(createDuffelAdapter({ token: 'duffel_test_x', fetchJson }), async ({ book }) => {
    await book('client-key-1');
    const { data } = JSON.parse(sent.at(-1).options.body);
    assert.match(data.metadata.idempotency_key, /^[0-9a-f]{64}$/, 'our own hash, not the client value');
    await book(null);
    assert.equal(JSON.parse(sent.at(-1).options.body).data.metadata, undefined);
  });
});
