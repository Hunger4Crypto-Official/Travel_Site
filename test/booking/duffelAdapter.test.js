import test from 'node:test';
import assert from 'node:assert/strict';
import { createDuffelAdapter } from '../../src/booking/duffelAdapter.js';

// A minimal valid offer snapshot as produced by flight search.
function sampleOffer(overrides = {}) {
  return {
    type: 'flights',
    provider: 'duffel',
    id: 'off_0000AaBbCc',
    title: 'LHR to JFK',
    price: { total: 512.34, base: 400, taxes: 100, fees: 12.34, currency: 'GBP', estimated: false },
    details: {},
    ...overrides
  };
}

const validPassengers = [{ givenName: 'Ada', familyName: 'Lovelace' }];
const validContact = { email: 'ada@example.com' };

// --- Adapter shape ----------------------------------------------------------

test('adapter exposes name/supports and reports live=false without a token', () => {
  const adapter = createDuffelAdapter();
  assert.equal(adapter.name, 'duffel');
  assert.equal(adapter.supports, 'flights');
  assert.equal(adapter.live, false);
});

test('adapter reports live=true when a token is provided', () => {
  const adapter = createDuffelAdapter({ token: 'test_token' });
  assert.equal(adapter.live, true);
});

test('adapter exposes a default now() clock', () => {
  const adapter = createDuffelAdapter();
  assert.equal(typeof adapter.now(), 'number');
});

// --- Sandbox booking --------------------------------------------------------

test('sandbox book returns a deterministic simulated booking with no network', async () => {
  let called = false;
  const adapter = createDuffelAdapter({ fetchJson: () => { called = true; } });
  const offer = sampleOffer();

  const a = await adapter.book({ offer, passengers: validPassengers, contact: validContact });
  const b = await adapter.book({ offer, passengers: validPassengers, contact: validContact });

  assert.equal(called, false, 'sandbox must not touch the network');
  assert.equal(a.providerRef, `duffel_sandbox_${offer.id}`);
  assert.equal(a.status, 'confirmed');
  assert.equal(a.live, false);
  assert.deepEqual(a.bookedPrice, { total: offer.price.total, currency: offer.price.currency });
  assert.match(a.confirmation, /^[0-9A-Z]{6}$/, 'confirmation is 6-char uppercase base36');
  // Deterministic: identical across two calls.
  assert.equal(a.providerRef, b.providerRef);
  assert.equal(a.confirmation, b.confirmation);
});

// --- Sandbox cancel ---------------------------------------------------------

test('sandbox cancellation is simulated in both steps with no network', async () => {
  let called = false;
  const adapter = createDuffelAdapter({ fetchJson: () => { called = true; } });
  const none = { amount: null, currency: null };
  assert.deepEqual(await adapter.quoteCancel({ providerRef: 'duffel_sandbox_off_1' }), { quoteId: null, refund: none, expiresAt: null });
  assert.deepEqual(await adapter.confirmCancel({ providerRef: 'duffel_sandbox_off_1' }), { status: 'cancelled', refund: none });
  assert.equal(called, false);
});

test('a real booking is never reported cancelled without a connection, nor a simulated one sent to Duffel', async () => {
  const off = createDuffelAdapter();
  for (const step of ['quoteCancel', 'confirmCancel']) {
    await assert.rejects(() => off[step]({ providerRef: 'ord_1', quoteId: 'ore_1' }), (err) => err.statusCode === 502 && err.refused && /still active/.test(err.message));
  }
  const on = createDuffelAdapter({ token: 'duffel_test_x', fetchJson: async () => { throw new Error('not expected'); } });
  assert.equal((await on.confirmCancel({ providerRef: 'duffel_sandbox_off_1' })).status, 'cancelled');
});

// --- Validation errors ------------------------------------------------------

test('book rejects an invalid offer with a 400', async () => {
  const adapter = createDuffelAdapter();
  const cases = [
    undefined,
    null,
    'not-an-object',
    sampleOffer({ id: 123 }),      // id not a string
    { id: 'off_1' },               // no price
    sampleOffer({ price: 'nope' }) // price not an object
  ];
  for (const offer of cases) {
    await assert.rejects(
      () => adapter.book({ offer, passengers: validPassengers, contact: validContact }),
      (err) => {
        assert.equal(err.statusCode, 400);
        assert.equal(err.message, 'A valid flight offer is required to book');
        return true;
      }
    );
  }
});

test('book rejects missing or malformed passengers with a 400', async () => {
  const adapter = createDuffelAdapter();
  const cases = [
    null,                                             // not an array
    [],                                               // empty
    [null],                                           // falsy passenger
    [{ givenName: 42, familyName: 'X' }],             // givenName not a string
    [{ givenName: '   ', familyName: 'X' }],          // givenName blank
    [{ givenName: 'Ada', familyName: 55 }],           // familyName not a string
    [{ givenName: 'Ada' }],                           // familyName missing
    [{ givenName: 'Ada', familyName: '  ' }]          // familyName blank
  ];
  for (const passengers of cases) {
    await assert.rejects(
      () => adapter.book({ offer: sampleOffer(), passengers, contact: validContact }),
      (err) => {
        assert.equal(err.statusCode, 400);
        assert.equal(err.message, 'At least one passenger with a given and family name is required');
        return true;
      }
    );
  }
});

test('book rejects a missing or invalid contact email with a 400', async () => {
  const adapter = createDuffelAdapter();
  const cases = [
    undefined,             // no contact
    {},                    // email not a string
    { email: 'not-email' } // fails the shape regex
  ];
  for (const contact of cases) {
    await assert.rejects(
      () => adapter.book({ offer: sampleOffer(), passengers: validPassengers, contact }),
      (err) => {
        assert.equal(err.statusCode, 400);
        assert.equal(err.message, 'A contact email is required to book');
        return true;
      }
    );
  }
});

// --- Live booking -----------------------------------------------------------

test('live book posts to Duffel and maps the order response', async () => {
  const calls = [];
  const fetchJson = async (url, options) => {
    calls.push({ url, options });
    return {
      data: {
        id: 'ord_abc123',
        booking_reference: 'RF7QK2',
        total_amount: '540.00',
        total_currency: 'USD'
      }
    };
  };
  const adapter = createDuffelAdapter({ token: 'live_tok', fetchJson });
  const offer = sampleOffer();
  const result = await adapter.book({
    offer,
    passengers: [{ givenName: 'Ada', familyName: 'Lovelace' }],
    contact: validContact
  });

  assert.deepEqual(result, {
    providerRef: 'ord_abc123',
    confirmation: 'RF7QK2',
    status: 'confirmed',
    bookedPrice: { total: 540, currency: 'USD' },
    live: true
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.duffel.com/air/orders');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer live_tok');
  assert.equal(calls[0].options.headers['Duffel-Version'], 'v2');
  assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body, {
    data: {
      type: 'instant',
      selected_offers: [offer.id],
      passengers: [{ type: 'adult', given_name: 'Ada', family_name: 'Lovelace' }],
      payments: [{ type: 'balance', amount: '512.34', currency: 'GBP' }]
    }
  });
});

test('live book falls back to the offer price when the order omits totals', async () => {
  const fetchJson = async () => ({ data: { id: 'ord_1' } });
  const adapter = createDuffelAdapter({ token: 'live_tok', fetchJson });
  const offer = sampleOffer();
  const result = await adapter.book({ offer, passengers: validPassengers, contact: validContact });

  assert.equal(result.providerRef, 'ord_1');
  assert.equal(result.confirmation, undefined);
  assert.deepEqual(result.bookedPrice, { total: offer.price.total, currency: offer.price.currency });
  assert.equal(result.live, true);
});

test('live book without an order id in the answer is an error, not a confirmed booking', async () => {
  const adapter = createDuffelAdapter({ token: 'live_tok', fetchJson: async () => null });
  await assert.rejects(() => adapter.book({ offer: sampleOffer(), passengers: validPassengers, contact: validContact }), (err) => err.statusCode === 502);
});

test('a fare from another source is refused before anything is sent', async () => {
  let called = false;
  const adapter = createDuffelAdapter({ token: 'live_tok', fetchJson: async () => { called = true; } });
  assert.equal(adapter.canBook(sampleOffer()), true);
  await assert.rejects(() => adapter.book({ offer: sampleOffer({ id: 'skyscanner-1' }), passengers: validPassengers, contact: validContact }), (err) => err.statusCode === 400);
  assert.equal(called, false);
});

test('live book wraps upstream failures into a 502 without leaking the cause', async () => {
  const raw = new Error('duffel 429 rate limited');
  const fetchJson = async () => { throw raw; };
  const adapter = createDuffelAdapter({ token: 'live_tok', fetchJson });
  await assert.rejects(
    () => adapter.book({ offer: sampleOffer(), passengers: validPassengers, contact: validContact }),
    (err) => {
      assert.equal(err.statusCode, 502);
      assert.equal(err.message, 'The flight could not be booked with the airline right now. Please try again.');
      assert.equal(err.cause, raw);
      return true;
    }
  );
});

// --- Live cancel ------------------------------------------------------------

const CANCELLATION = { id: 'ore_1', order_id: 'ord_1', refund_amount: '90.80', refund_currency: 'GBP', expires_at: '2027-01-17T10:42:14Z', confirmed_at: null };
const confirmed = { data: { ...CANCELLATION, confirmed_at: '2027-01-17T10:00:00Z' } };
const failure = (statusCode) => Object.assign(new Error(`upstream ${statusCode}`), { statusCode });

// Answers the confirm and lookup calls in turn; an Error is thrown.
function cancelling({ confirm, lookup }) {
  const calls = [];
  const answer = (value) => { if (value instanceof Error) throw value; return value; };
  const fetchJson = async (url, { method = 'GET', headers }) => {
    calls.push(`${method} ${url.replace('https://api.duffel.com/air/', '')}`);
    assert.equal(headers.Authorization, 'Bearer live_tok');
    return answer(method === 'GET' ? lookup : confirm);
  };
  const adapter = createDuffelAdapter({ token: 'live_tok', fetchJson });
  return { calls, run: () => adapter.confirmCancel({ providerRef: 'ord_1', quoteId: 'ore_1' }) };
}

test('quoting a cancellation asks Duffel for the refund and its deadline', async () => {
  const calls = [];
  const adapter = createDuffelAdapter({ token: 'live_tok', fetchJson: async (url, options) => { calls.push({ url, options }); return { data: CANCELLATION }; } });
  assert.deepEqual(await adapter.quoteCancel({ providerRef: 'ord_1' }), { quoteId: 'ore_1', refund: { amount: 90.8, currency: 'GBP' }, expiresAt: Date.parse('2027-01-17T10:42:14Z') });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.duffel.com/air/order_cancellations');
  assert.deepEqual(JSON.parse(calls[0].options.body), { data: { order_id: 'ord_1' } });
});

test('a refund the airline would not state is unknown, not zero', async () => {
  const adapter = createDuffelAdapter({ token: 'live_tok', fetchJson: async () => ({ data: { ...CANCELLATION, refund_amount: null, expires_at: null } }) });
  assert.deepEqual(await adapter.quoteCancel({ providerRef: 'ord_1' }), { quoteId: 'ore_1', refund: { amount: null, currency: null }, expiresAt: null });
});

test('a quote that fails or comes back empty is a 502 that says the booking stands', async () => {
  const raw = new Error('network down');
  for (const fetchJson of [async () => { throw raw; }, async () => null]) {
    await assert.rejects(() => createDuffelAdapter({ token: 'live_tok', fetchJson }).quoteCancel({ providerRef: 'ord_1' }), (err) => err.statusCode === 502 && /still active/.test(err.message));
  }
});

test('a cancellation counts only once Duffel has confirmed it', async () => {
  const { calls, run } = cancelling({ confirm: confirmed });
  assert.deepEqual(await run(), { status: 'cancelled', refund: { amount: 90.8, currency: 'GBP' } });
  assert.deepEqual(calls, ['POST order_cancellations/ore_1/actions/confirm']);
});

test('a confirm that failed after it had worked is recognized', async () => {
  for (const error of [failure(504), failure(422)]) {
    const { calls, run } = cancelling({ confirm: error, lookup: confirmed });
    assert.equal((await run()).status, 'cancelled');
    assert.deepEqual(calls, ['POST order_cancellations/ore_1/actions/confirm', 'GET order_cancellations/ore_1']);
  }
});

test('a refused confirm says the booking is active; anything else is unknown', async () => {
  const outcome = (answers) => cancelling(answers).run().then(() => 'cancelled', (err) => err.refused);
  const open = { data: CANCELLATION };
  assert.equal(await outcome({ confirm: failure(422), lookup: open }), true);
  assert.equal(await outcome({ confirm: failure(504), lookup: open }), false);
  assert.equal(await outcome({ confirm: failure(429), lookup: open }), false);
  assert.equal(await outcome({ confirm: open, lookup: open }), false);
  assert.equal(await outcome({ confirm: failure(422), lookup: failure(500) }), false);
  assert.equal(await outcome({ confirm: null, lookup: failure(500) }), false);
});

test('cancelling needs a booking reference, and confirming needs a quote', async () => {
  const adapter = createDuffelAdapter({ token: 'live_tok', fetchJson: async () => ({}) });
  for (const providerRef of [undefined, '', '   ', 42]) {
    for (const step of ['quoteCancel', 'confirmCancel']) {
      await assert.rejects(() => adapter[step]({ providerRef }), (err) => err.statusCode === 400 && err.message === 'A booking reference is required to cancel');
    }
  }
  await assert.rejects(() => adapter.confirmCancel({ providerRef: 'ord_1' }), (err) => err.statusCode === 400);
});
