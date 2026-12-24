import test from 'node:test';
import assert from 'node:assert/strict';
import { TravelEngine } from '../src/engine/travelEngine.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { AirportInfoProvider } from '../src/providers/airportInfoProvider.js';
import { BaseProvider } from '../src/providers/baseProvider.js';
import { rankOffers } from '../src/engine/ranking.js';
import { ProviderBudget } from '../src/engine/providerBudget.js';
import { ProviderCircuitBreaker } from '../src/engine/providerCircuitBreaker.js';
import { stableCacheKey, validateQuery } from '../src/engine/queryValidation.js';
import { MemoryCache } from '../src/utils/cache.js';
import { CurrencyConverter } from '../src/utils/currency.js';
import { PriceHistoryStore } from '../src/utils/priceHistory.js';
import { AlertStore } from '../src/utils/alertStore.js';
import { TokenBucketRateLimiter, KeyedRateLimiter } from '../src/utils/rateLimit.js';

class ThrowingProvider extends BaseProvider {
  constructor() { super({ name: 'throwing' }); }
  supports(type) { return type === 'flights'; }
  async search() { throw new Error('secret provider failure'); }
}

class CountingProvider extends MockProvider {
  constructor() { super({ name: 'counting' }); this.calls = 0; }
  async search(type, query) { this.calls += 1; return super.search(type, query); }
}

class FailingProvider extends BaseProvider {
  constructor(name, err) { super({ name }); this._err = err; }
  supports(type) { return type === 'flights'; }
  async search() { throw this._err; }
}

test('rankOffers sorts valid prices from lowest to highest by default', () => {
  const ranked = rankOffers([
    { price: { amount: 50 }, score: 100 },
    { price: { amount: 25 }, score: 1 }
  ]);

  assert.equal(ranked[0].price.amount, 25);
});

test('rankOffers can sort by score before price', () => {
  const ranked = rankOffers([
    { price: { amount: 50 }, score: 1 },
    { price: { amount: 75 }, score: 100 }
  ], { sort: 'score' });

  assert.equal(ranked[0].score, 100);
});

test('stableCacheKey is independent of query parameter order and whitespace', () => {
  assert.equal(
    stableCacheKey('flights', { from: ' LAX ', to: 'JFK' }),
    stableCacheKey('flights', { to: 'JFK', from: 'LAX' })
  );
});

test('validateQuery rejects malformed dates and same airport flights', () => {
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'JFK', date: '2026-99-99' }), /Invalid date format/);
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'LAX' }), /must be different/);
});

test('TravelEngine aggregates and ranks provider offers', async () => {
  const engine = new TravelEngine({ providers: [new MockProvider({ name: 'demo' })] });
  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });

  assert.equal(result.count, 3);
  assert.equal(result.offers[0].price.amount, 312);
  assert.equal(result.providers[0].status, 'success');
});

test('TravelEngine echoes applied sort, reports total, and supports limit', async () => {
  const engine = new TravelEngine({ providers: [new MockProvider({ name: 'demo' })] });

  const all = await engine.search('flights', { from: 'LAX', to: 'JFK' });
  assert.equal(all.sort, 'price');
  assert.equal(all.total, 3);
  assert.equal(all.count, 3);

  const limited = await engine.search('flights', { from: 'LAX', to: 'JFK', limit: '1' });
  assert.equal(limited.count, 1);
  assert.equal(limited.total, 3); // total reflects all matches before limiting
  assert.equal(limited.offers.length, 1);
});

test('TravelEngine returns an airport-specific message when a code is not found', async () => {
  const engine = new TravelEngine({ providers: [new AirportInfoProvider()] });
  const result = await engine.search('airports', { code: 'ZZZ' });
  assert.equal(result.count, 0);
  assert.equal(result.message, 'No matching airport was found for that code.');
});

test('TravelEngine flags demo placeholder data in freshness and message', async () => {
  const engine = new TravelEngine({ providers: [new MockProvider({ name: 'demo' })] });
  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });

  assert.equal(result.freshness, 'demo'); // never "live" for placeholder data
  assert.equal(result.offers[0].freshness, 'demo');
  assert.match(result.message, /demo placeholder data/);
});

test('TravelEngine reports temporary unavailability when every provider fails', async () => {
  const engine = new TravelEngine({ providers: [new ThrowingProvider()] });
  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });

  assert.equal(result.count, 0);
  assert.equal(result.message, 'Travel data sources are temporarily unavailable. Please try again shortly.');
  assert.equal(result.providers[0].status, 'error');
  assert.equal(result.providers[0].error, 'unavailable'); // coarse category, no internals
});

test('TravelEngine reports "no providers available" when none support the type', async () => {
  const engine = new TravelEngine({ providers: [new AirportInfoProvider()] });
  const result = await engine.search('cars', { city: 'Miami' });
  assert.equal(result.count, 0);
  assert.equal(result.message, 'No providers are currently available for this search.');
});

test('TravelEngine notes partial unavailability when some providers fail but others return nothing', async () => {
  // A provider that supports flights but returns no offers, alongside one that throws.
  class EmptyProvider extends BaseProvider {
    constructor() { super({ name: 'empty' }); }
    supports(type) { return type === 'flights'; }
    async search() { return []; }
  }
  const engine = new TravelEngine({ providers: [new EmptyProvider(), new ThrowingProvider()] });
  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });

  assert.equal(result.count, 0);
  assert.match(result.message, /Some sources were unavailable/);
});

test('TravelEngine categorizes a provider timeout distinctly from other failures', async () => {
  const engine = new TravelEngine({ providers: [new HangingProvider()] });
  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });
  assert.equal(result.providers.find((p) => p.provider === 'hang').error, 'timeout');
});

test('TravelEngine reports providers skipped by an open circuit as unavailable', async () => {
  const openBreaker = {
    canCall: (name) => name !== 'blocked',
    recordSuccess() {},
    recordFailure() {},
    status() { return { open: true }; }
  };
  class BlockedProvider extends BaseProvider {
    constructor() { super({ name: 'blocked' }); }
    supports(t) { return t === 'flights'; }
    async search() { return []; }
  }
  const engine = new TravelEngine({
    providers: [new MockProvider({ name: 'demo' }), new BlockedProvider()],
    circuitBreaker: openBreaker
  });
  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });
  const blocked = result.providers.find((p) => p.provider === 'blocked');

  assert.equal(blocked.status, 'error');
  assert.equal(blocked.error, 'unavailable'); // circuit-open is surfaced as unavailable
  assert.equal(result.count, 3); // demo still serves offers
});

test('TravelEngine maps provider failures to coarse, non-sensitive categories', async () => {
  const mk = (props) => Object.assign(new Error('boom'), props);
  const engine = new TravelEngine({
    providers: [
      new FailingProvider('unauth', mk({ statusCode: 401 })),
      new FailingProvider('forbidden', mk({ statusCode: 403 })),
      new FailingProvider('status-fallback', mk({ status: 403 })), // uses .status, not .statusCode
      new FailingProvider('throttled', mk({ statusCode: 429 })),
      new FailingProvider('aborted', mk({ name: 'AbortError' })),
      new FailingProvider('slow', mk({ message: 'Upstream request timed out after 8000ms' })),
      new FailingProvider('blank', new Error('')), // no name, empty message -> default
      new FailingProvider('generic', mk({}))
    ],
    // A logger present during a failure exercises the warn path in searchProvider.
    logger: { warn() {}, info() {} }
  });
  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });
  const category = (name) => result.providers.find((p) => p.provider === name).error;

  assert.equal(category('unauth'), 'auth');
  assert.equal(category('forbidden'), 'auth');
  assert.equal(category('status-fallback'), 'auth');
  assert.equal(category('throttled'), 'rate_limited');
  assert.equal(category('aborted'), 'timeout');
  assert.equal(category('slow'), 'timeout');
  assert.equal(category('blank'), 'unavailable');
  assert.equal(category('generic'), 'unavailable');
});

test('TravelEngine validates required query parameters', async () => {
  const engine = new TravelEngine({ providers: [new MockProvider({ name: 'demo' })] });

  await assert.rejects(
    () => engine.search('flights', { from: 'LAX' }),
    /Missing required query parameter: to/
  );
});

test('TravelEngine isolates provider failures and returns partial success', async () => {
  const engine = new TravelEngine({ providers: [new MockProvider({ name: 'demo' }), new ThrowingProvider()] });
  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });

  assert.equal(result.count, 3);
  assert.equal(result.providers.find((provider) => provider.provider === 'throwing').status, 'error');
});

test('TravelEngine caches identical validated searches', async () => {
  const provider = new CountingProvider();
  const engine = new TravelEngine({ providers: [provider], cache: new MemoryCache({ ttlMs: 1000, maxEntries: 10 }) });

  await engine.search('flights', { from: 'LAX', to: 'JFK' });
  await engine.search('flights', { to: 'JFK', from: 'LAX' });

  assert.equal(provider.calls, 1);
});

class HangingProvider extends BaseProvider {
  constructor() { super({ name: 'hang', timeoutMs: 10 }); }
  supports(type) { return type === 'flights'; }
  search() { return new Promise(() => {}); } // never resolves -> must be timed out
}

test('TravelEngine times out a hung provider and still returns other offers', async () => {
  const engine = new TravelEngine({ providers: [new MockProvider({ name: 'demo' }), new HangingProvider()] });
  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });

  assert.equal(result.count, 3); // the demo provider's offers still come back
  assert.equal(result.providers.find((p) => p.provider === 'hang').status, 'error');
});

class FixedPriceProvider extends BaseProvider {
  constructor(name, offers) { super({ name }); this._offers = offers; }
  supports() { return true; }
  async search() { return this._offers.map((offer) => ({ provider: this.name, ...offer })); }
}

test('TravelEngine converts offer prices to the base currency before ranking', async () => {
  const converter = new CurrencyConverter({ base: 'USD', rates: { EUR: 0.5 }, now: () => 0 });
  const engine = new TravelEngine({
    providers: [new FixedPriceProvider('eur', [
      { id: 'a', type: 'flights', price: { amount: 100, currency: 'EUR' }, score: 1 } // 200 USD
    ]), new FixedPriceProvider('usd', [
      { id: 'b', type: 'flights', price: { amount: 150, currency: 'USD' }, score: 1 } // cheaper once normalized
    ])],
    currencyConverter: converter,
    baseCurrency: 'USD'
  });

  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });

  assert.equal(result.offers[0].id, 'b'); // 150 USD ranks ahead of 200 USD
  const eurOffer = result.offers.find((o) => o.id === 'a');
  assert.equal(eurOffer.price.amount, 200);
  assert.equal(eurOffer.price.currency, 'USD');
  assert.equal(eurOffer.price.original.currency, 'EUR');

  // After conversion everything is one currency, so the lowest price is trustworthy.
  assert.equal(result.priceComparable, true);
  assert.equal(result.currency, 'USD');
  assert.equal(result.cheapest.offerId, 'b');
  assert.equal(result.cheapest.price.amount, 150);
});

test('TravelEngine converts full price breakdowns and leaves unpriced/unconvertible offers alone', async () => {
  const converter = new CurrencyConverter({ base: 'USD', rates: { EUR: 0.5 }, now: () => 0 });
  const engine = new TravelEngine({
    providers: [new FixedPriceProvider('mix', [
      { id: 'full', type: 'flights', price: { amount: 100, total: 110, base: 90, currency: 'EUR' }, score: 1 },
      { id: 'nullamount', type: 'flights', price: { amount: null, currency: 'EUR' }, score: 1 },
      { id: 'gbp', type: 'flights', price: { amount: 80, currency: 'GBP' }, score: 1 } // no GBP rate -> unconvertible
    ])],
    currencyConverter: converter,
    baseCurrency: 'USD',
    logger: { warn() {}, info() {} }
  });

  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });
  const byId = Object.fromEntries(result.offers.map((o) => [o.id, o]));

  // Full breakdown converted at 1 EUR = 2 USD (amount, total and base all move).
  assert.equal(byId.full.price.amount, 200);
  assert.equal(byId.full.price.total, 220);
  assert.equal(byId.full.price.base, 180);
  assert.equal(byId.full.price.currency, 'USD');
  // A null-amount offer and an offer with no rate keep their original price.
  assert.equal(byId.nullamount.price.currency, 'EUR');
  assert.equal(byId.gbp.price.currency, 'GBP');
});

test('TravelEngine reports the cheapest offer and the best price per provider', async () => {
  const engine = new TravelEngine({ providers: [
    new FixedPriceProvider('alpha', [
      { id: 'a1', type: 'flights', price: { amount: 300, currency: 'USD' }, score: 1 },
      { id: 'a2', type: 'flights', price: { amount: 250, currency: 'USD' }, score: 1 }
    ]),
    new FixedPriceProvider('beta', [
      { id: 'b1', type: 'flights', price: { amount: 199, currency: 'USD' }, score: 1 }
    ])
  ] });

  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });

  assert.equal(result.priceComparable, true);
  assert.equal(result.currency, 'USD');
  assert.equal(result.cheapest.price.amount, 199);
  assert.equal(result.cheapest.provider, 'beta');
  assert.equal(result.bestByProvider.find((b) => b.provider === 'alpha').price.amount, 250);
  assert.equal(result.bestByProvider.length, 2);
});

test('TravelEngine flags results that span multiple currencies as not directly comparable', async () => {
  const engine = new TravelEngine({ providers: [
    new FixedPriceProvider('eur', [{ id: 'e', type: 'flights', price: { amount: 180, currency: 'EUR' } }]),
    new FixedPriceProvider('usd', [{ id: 'u', type: 'flights', price: { amount: 200, currency: 'USD' } }])
  ] });

  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });

  assert.equal(result.priceComparable, false);
  assert.equal(result.currency, null);
  assert.match(result.message, /multiple currencies/);
});

test('TravelEngine keeps original prices when currency rates fail to load', async () => {
  const failing = new CurrencyConverter({ base: 'USD', now: () => 0 });
  failing.ensureRates = async () => { throw new Error('rates down'); };
  const engine = new TravelEngine({
    providers: [new FixedPriceProvider('eur', [{ id: 'a', type: 'flights', price: { amount: 100, currency: 'EUR' } }])],
    currencyConverter: failing,
    baseCurrency: 'USD',
    logger: { warn() {}, info() {} }
  });

  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });
  assert.equal(result.offers[0].price.currency, 'EUR');
});

// ---- price memory + trust fields --------------------------------------------

// The history key of a LAX to JFK search with nothing else said.
const UNDATED = 'LAX-JFK|oneway|economy|1a0c|any';

// An uncached engine so repeated identical searches hit providers (and the
// price-history store) every time.
function priceMemoryEngine(providers, priceHistory) {
  return new TravelEngine({ providers, priceHistory, cache: new MemoryCache({ maxEntries: 0 }) });
}

test('TravelEngine publishes the no-paid-placement ranking policy on every search', async () => {
  const engine = new TravelEngine({ providers: [new MockProvider({ name: 'demo' })] });
  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });
  assert.deepEqual(result.ranking, { basis: 'comparable all-in total', paidPlacement: false });
});

test('TravelEngine records real cheapest prices and adds priceContext after 3 samples', async () => {
  const store = new PriceHistoryStore({ now: () => 1000 });
  const engine = priceMemoryEngine([
    new FixedPriceProvider('real', [{ id: 'r1', type: 'flights', price: { amount: 200, total: 200, currency: 'USD' }, freshness: 'live' }])
  ], store);

  const first = await engine.search('flights', { from: 'LAX', to: 'JFK' });
  assert.equal(first.priceContext, undefined); // 1 sample: too little history to be honest
  await engine.search('flights', { from: 'LAX', to: 'JFK' });
  const third = await engine.search('flights', { from: 'LAX', to: 'JFK' });

  assert.equal(store.entries.length, 3);
  assert.equal(store.entries[0].key, UNDATED);
  assert.deepEqual(third.priceContext, {
    key: UNDATED,
    windowDays: 30,
    samples: 3,
    average: 200,
    lowest: 200,
    current: 200,
    currency: 'USD',
    deltaPercent: 0,
    position: 'near average'
  });
});

test('TravelEngine priceContext reports below/above average with a 5% honesty band', async () => {
  const store = new PriceHistoryStore({ now: () => 1000 });
  // Seed history so the live search compares against a known average.
  store.record({ type: 'flights', key: UNDATED, currency: 'USD', total: 300, provider: 'seed' });
  store.record({ type: 'flights', key: UNDATED, currency: 'USD', total: 300, provider: 'seed' });

  const cheap = priceMemoryEngine([
    new FixedPriceProvider('real', [{ id: 'r1', type: 'flights', price: { amount: 150, total: 150, currency: 'USD' }, freshness: 'live' }])
  ], store);
  const below = await cheap.search('flights', { from: 'LAX', to: 'JFK' });
  assert.equal(below.priceContext.position, 'below average'); // 150 vs avg 250 -> -40%
  assert.equal(below.priceContext.deltaPercent, -40);

  const expensive = priceMemoryEngine([
    new FixedPriceProvider('real', [{ id: 'r2', type: 'flights', price: { amount: 600, total: 600, currency: 'USD' }, freshness: 'live' }])
  ], store);
  const above = await expensive.search('flights', { from: 'LAX', to: 'JFK' });
  assert.equal(above.priceContext.position, 'above average');
});

test('TravelEngine keeps no price memory of offers in several currencies', async () => {
  const store = new PriceHistoryStore({ now: () => 1000 });
  for (let i = 0; i < 3; i += 1) store.record({ type: 'flights', key: UNDATED, currency: 'EUR', total: 212, provider: 'seed' });
  const price = (total, currency) => ({ amount: total, total, currency });
  const engine = priceMemoryEngine([
    new FixedPriceProvider('real', [{ id: 'e', type: 'flights', price: price(212, 'EUR'), freshness: 'live' }, { id: 'u', type: 'flights', price: price(220, 'USD'), freshness: 'live' }])
  ], store);
  const result = await engine.search('flights', { from: 'LAX', to: 'JFK' });
  assert.equal(result.priceContext, undefined); // 212 EUR is probably the dearer one
  assert.match(result.message, /multiple currencies/);
  assert.equal(store.entries.length, 3);
});

test('TravelEngine compares a price only with the same kind of trip', async () => {
  const store = new PriceHistoryStore({ now: () => 1000 });
  // Quotes the whole party, as live flight sources do.
  const provider = new FixedPriceProvider('real', []);
  provider.search = async (_type, query) => {
    const total = 100 * Number(query.adults || 1);
    return [{ id: 'r1', type: 'flights', provider: 'real', price: { amount: total, total, currency: 'USD' }, freshness: 'live' }];
  };
  const engine = priceMemoryEngine([provider], store);
  const one = { from: 'LAX', to: 'JFK', date: isoIn(20), adults: '1' };
  for (let i = 0; i < 3; i += 1) await engine.search('flights', one);

  assert.equal((await engine.search('flights', { ...one, adults: '4' })).priceContext, undefined);
  assert.equal((await engine.search('flights', { ...one, date: isoIn(200) })).priceContext, undefined);
  assert.equal((await engine.search('flights', one)).priceContext.samples, 4);
  assert.equal(engine.priceHistorySnapshot('flights', one).samples, 4);
  assert.equal(engine.priceHistorySnapshot('flights', { ...one, adults: '4' }).average, 400);
});

test('TravelEngine never records demo prices into history', async () => {
  const store = new PriceHistoryStore({ now: () => 1000 });
  const engine = priceMemoryEngine([new MockProvider({ name: 'demo' })], store);

  await engine.search('flights', { from: 'LAX', to: 'JFK' });
  await engine.search('flights', { from: 'LAX', to: 'JFK' });
  await engine.search('flights', { from: 'LAX', to: 'JFK' });

  assert.deepEqual(store.entries, []); // placeholder prices must never pollute history
});

test('TravelEngine skips recording without a store, without a key, or without offers', async () => {
  const store = new PriceHistoryStore({ now: () => 1000 });

  // No store configured: search still works and includes no context.
  const noStore = priceMemoryEngine([new MockProvider({ name: 'demo' })], null);
  assert.equal((await noStore.search('flights', { from: 'LAX', to: 'JFK' })).priceContext, undefined);

  // Airports have no meaningful price key (key builder returns null).
  const airports = priceMemoryEngine([new AirportInfoProvider()], store);
  await airports.search('airports', { code: 'LAX' });
  assert.deepEqual(store.entries, []);

  // A keyed vertical with zero offers has no cheapest -> nothing to record.
  const empty = priceMemoryEngine([new FixedPriceProvider('none', [])], store);
  await empty.search('flights', { from: 'LAX', to: 'JFK' });
  assert.deepEqual(store.entries, []);

  // A cheapest offer without a finite comparable total is never recorded.
  const unpriceable = priceMemoryEngine([
    new FixedPriceProvider('odd', [{ id: 'o1', type: 'flights', price: { amount: 100 }, freshness: 'live' }])
  ], store);
  const result = await unpriceable.search('flights', { from: 'LAX', to: 'JFK' });
  assert.equal(result.priceContext, undefined);
  assert.deepEqual(store.entries, []);
});

test('priceHistorySnapshot returns stats + series, and honest emptiness before any data', () => {
  const store = new PriceHistoryStore({ now: () => 1000 });
  const engine = new TravelEngine({ providers: [], priceHistory: store });

  const empty = engine.priceHistorySnapshot('flights', { from: 'LAX', to: 'JFK' });
  assert.equal(empty.samples, 0);
  assert.match(empty.message, /No price history recorded yet/);

  store.record({ type: 'flights', key: UNDATED, currency: 'USD', total: 100, provider: 'a' });
  store.record({ type: 'flights', key: UNDATED, currency: 'USD', total: 140, provider: 'b' });
  const snapshot = engine.priceHistorySnapshot('flights', { from: 'LAX', to: 'JFK' });

  assert.equal(snapshot.currency, 'USD');
  assert.equal(snapshot.samples, 2);
  assert.equal(snapshot.average, 120);
  assert.equal(snapshot.series.length, 2);
});

// ---- flexible-date calendar -------------------------------------------------

const isoIn = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

class DatePricedProvider extends BaseProvider {
  constructor(prices) { super({ name: 'datep' }); this.prices = prices; }
  supports(type) { return type === 'flights'; }
  async search(_type, query) {
    const total = this.prices[query.date];
    return total ? [{ id: `d-${query.date}`, type: 'flights', provider: 'datep', price: { amount: total, total, currency: 'USD', estimated: false }, freshness: 'live' }] : [];
  }
}

test('flexibleSearch fans a flight search across a date window and finds the cheapest day', async () => {
  const center = isoIn(30), before = isoIn(29), after = isoIn(31);
  const engine = new TravelEngine({
    providers: [new DatePricedProvider({ [before]: 250, [center]: 300, [after]: 150 })],
    cache: new MemoryCache({ maxEntries: 0 })
  });

  const result = await engine.flexibleSearch('flights', { from: 'LAX', to: 'JFK', date: center }, {}, { flexDays: 1 });
  assert.equal(result.calendar.length, 3);
  assert.deepEqual(result.calendar.map((d) => d.date), [before, center, after]);
  assert.equal(result.calendar[2].cheapest.total, 150);
  assert.equal(result.cheapestDate, after); // 150 beats 250 and 300
  assert.equal(result.flexDays, 1);
});

test('flexibleSearch clamps the window so it never offers a past date', async () => {
  const today = isoIn(0), tomorrow = isoIn(1);
  const engine = new TravelEngine({ providers: [new MockProvider({ name: 'demo' })], cache: new MemoryCache({ maxEntries: 0 }) });
  // Center on tomorrow with flex 3: days tomorrow-3..tomorrow-1 are in the past and must be dropped.
  const result = await engine.flexibleSearch('flights', { from: 'LAX', to: 'JFK', date: tomorrow }, {}, { flexDays: 3 });
  assert.equal(result.calendar[0].date, today); // earliest offered day is today, not a past day
  assert.ok(result.calendar.every((d) => d.date >= today));
});

test('flexibleSearch clamps flex to 1-7 and defaults a bad value to 3', async () => {
  const center = isoIn(60);
  const engine = new TravelEngine({ providers: [new MockProvider({ name: 'demo' })], cache: new MemoryCache({ maxEntries: 0 }) });
  const wide = await engine.flexibleSearch('flights', { from: 'LAX', to: 'JFK', date: center }, {}, { flexDays: '99' });
  assert.equal(wide.flexDays, 7); // clamped to max
  const def = await engine.flexibleSearch('flights', { from: 'LAX', to: 'JFK', date: center }, {}, { flexDays: 'abc' });
  assert.equal(def.flexDays, 3); // garbage -> default
  assert.equal(def.calendar.length, 7); // 3 each side + center
});

test('flexibleSearch requires a center date and is rate limited', async () => {
  const engine = new TravelEngine({ providers: [new MockProvider({ name: 'demo' })] });
  await assert.rejects(
    () => engine.flexibleSearch('flights', { from: 'LAX', to: 'JFK' }, {}),
    (err) => err.statusCode === 400 && /center date is required/.test(err.message)
  );

  const limited = new TravelEngine({
    providers: [new MockProvider({ name: 'demo' })],
    limiter: new TokenBucketRateLimiter({ capacity: 0, refillPerMinute: 0 })
  });
  await assert.rejects(
    () => limited.flexibleSearch('flights', { from: 'LAX', to: 'JFK', date: isoIn(20) }, {}),
    (err) => err.statusCode === 429
  );
});

test('flexibleSearch charges one rate-limit token per day searched', async () => {
  const query = { from: 'LAX', to: 'JFK', date: isoIn(30) };
  const engine = (capacity) => new TravelEngine({
    providers: [new MockProvider({ name: 'demo' })],
    limiter: new KeyedRateLimiter({ capacity, refillPerMinute: 60 })
  });

  const roomy = engine(20);
  await roomy.flexibleSearch('flights', query, { clientKey: 'a' }, { flexDays: 7 }); // 15 days
  await roomy.search('flights', query, { clientKey: 'a' });
  await assert.rejects(
    () => roomy.flexibleSearch('flights', query, { clientKey: 'a' }, { flexDays: 7 }),
    (err) => err.statusCode === 429 && err.retryAfter === 14
  );
  // A bucket smaller than the window is emptied, never made impossible to use.
  const small = engine(5);
  assert.equal((await small.flexibleSearch('flights', query, { clientKey: 'a' }, { flexDays: 7 })).calendar.length, 15);
  await assert.rejects(() => small.search('flights', query, { clientKey: 'a' }), (err) => err.statusCode === 429);
});

// ---- provider quota ---------------------------------------------------------

function countingProvider({ metered = false } = {}) {
  const provider = new FixedPriceProvider('counted', [
    { id: 'c1', type: 'flights', price: { amount: 200, total: 200, currency: 'USD' }, freshness: 'live', score: 1 },
    { id: 'c2', type: 'flights', price: { amount: 300, total: 300, currency: 'USD' }, freshness: 'live', score: 9 }
  ]);
  if (metered) provider.apiKey = 'metered';
  const search = provider.search.bind(provider);
  provider.calls = 0;
  provider.search = async (...args) => { provider.calls += 1; await new Promise((resolve) => setImmediate(resolve)); return search(...args); };
  return provider;
}

test('parameters that do not change the question reuse one provider call', async () => {
  const provider = countingProvider();
  const engine = new TravelEngine({ providers: [provider] });
  const base = { from: 'LAX', to: 'JFK' };
  for (const junk of ['1', '2', '3']) await engine.search('flights', { ...base, junk });
  await engine.search('flights', { from: 'lax', to: 'jfk', adults: '1' });
  const limited = await engine.search('flights', { ...base, limit: '1' });
  const scored = await engine.search('flights', { ...base, sort: 'score' });
  assert.equal(provider.calls, 1);

  // Each caller still gets its own view of the shared result.
  assert.deepEqual([limited.count, limited.total, limited.query.limit], [1, 2, '1']);
  assert.deepEqual([scored.sort, scored.offers[0].id], ['score', 'c2']);
  assert.equal((await engine.search('flights', base)).offers[0].id, 'c1');
});

test('identical searches that arrive together are merged', async () => {
  const provider = countingProvider();
  const engine = new TravelEngine({ providers: [provider] });
  const results = await Promise.all([1, 2, 3].map(() => engine.search('flights', { from: 'LAX', to: 'JFK' })));
  assert.equal(provider.calls, 1);
  assert.deepEqual(results.map((result) => result.count), [2, 2, 2]);
});

test('a metered provider stops at its daily limit and says so', async () => {
  const metered = countingProvider({ metered: true });
  const engine = new TravelEngine({ providers: [metered, new MockProvider({ name: 'demo' })], budget: new ProviderBudget({ limitPerDay: 2 }) });
  await engine.search('flights', { from: 'LAX', to: 'JFK' });
  await engine.search('flights', { from: 'LAX', to: 'SFO' });
  const over = await engine.search('flights', { from: 'LAX', to: 'SEA' });
  assert.equal(metered.calls, 2);
  assert.deepEqual(over.providers.find((provider) => provider.provider === 'counted'), { provider: 'counted', status: 'error', error: 'daily_limit' });
  assert.equal(over.offers.length, 3); // free sources keep answering
});

test('a result that misses a failed source is asked for again within seconds', async () => {
  let clock = 0;
  let down = true;
  const provider = countingProvider();
  const answer = provider.search;
  provider.search = (...args) => (down ? (provider.calls += 1, Promise.reject(Object.assign(new Error('timed out'), { statusCode: 504 }))) : answer(...args));
  const engine = new TravelEngine({ providers: [provider], cache: new MemoryCache({ ttlMs: 300000, now: () => clock }) });
  const search = () => engine.search('flights', { from: 'LAX', to: 'JFK' });
  assert.match((await search()).message, /temporarily unavailable/);
  await search(); // an impatient second click
  assert.equal(provider.calls, 1);

  down = false;
  clock = 5001;
  assert.equal((await search()).count, 2);
  assert.equal(provider.calls, 2);
  // A complete result is kept for the whole time.
  clock += 299000;
  await search();
  assert.equal(provider.calls, 2);
});

test('a result that misses a source with an open circuit is not kept either', async () => {
  let clock = 0;
  const provider = countingProvider();
  const breaker = new ProviderCircuitBreaker({ failureThreshold: 1 });
  const engine = new TravelEngine({ providers: [provider], circuitBreaker: breaker, cache: new MemoryCache({ now: () => clock }) });
  breaker.recordFailure('counted');
  assert.equal((await engine.search('flights', { from: 'LAX', to: 'JFK' })).count, 0);
  breaker.recordSuccess('counted');
  clock = 5001;
  assert.equal((await engine.search('flights', { from: 'LAX', to: 'JFK' })).count, 2);
});

test('only failures of the provider itself open its circuit', async () => {
  const failuresAfter = async (props) => {
    const engine = new TravelEngine({ providers: [new FailingProvider('p', Object.assign(new Error('no'), props))], cache: new MemoryCache({ maxEntries: 0 }) });
    for (let i = 0; i < 3; i += 1) await engine.search('flights', { from: 'LAX', to: 'JFK' });
    const { failures, open } = engine.readiness().providers[0].circuit;
    return [failures, open];
  };
  // It answered, and turned down what this caller asked for.
  for (const statusCode of [400, 404, 422]) assert.deepEqual(await failuresAfter({ statusCode }), [0, false], String(statusCode));
  for (const statusCode of [401, 403, 408, 429, 500, 504, undefined]) assert.deepEqual(await failuresAfter({ statusCode }), [3, true], String(statusCode));
});

test('one client cannot use up a metered provider for everybody', async () => {
  const metered = countingProvider({ metered: true });
  const engine = new TravelEngine({ providers: [metered, new MockProvider({ name: 'demo' })], budget: new ProviderBudget({ limitPerDay: 20, clientPercent: 10 }) });
  const statusFor = async (to, caller) => (await engine.search('flights', { from: 'LAX', to }, caller)).providers.find((provider) => provider.provider === 'counted').error ?? 'ok';
  const greedy = { clientKey: '192.0.2.1', address: '192.0.2.1', visitor: true };
  const other = { clientKey: '192.0.2.2', address: '192.0.2.2', visitor: true };

  assert.deepEqual([await statusFor('SFO', greedy), await statusFor('SEA', greedy), await statusFor('BOS', greedy)], ['ok', 'ok', 'daily_limit']);
  assert.equal(metered.calls, 2);
  // What it already searched is still answered from the cache.
  assert.equal(await statusFor('SFO', greedy), 'ok');
  // The answer without the provider is not handed to somebody who may use it, and
  // then the full one serves both.
  assert.equal(await statusFor('BOS', other), 'ok');
  assert.equal(await statusFor('BOS', greedy), 'ok');
  assert.equal(metered.calls, 3);

  // A new account on the same address does not get a new part.
  assert.equal(await statusFor('DEN', { clientKey: 'user:1', address: '192.0.2.1' }), 'daily_limit');
  assert.equal(await statusFor('DEN', { clientKey: 'user:1', address: '192.0.2.3' }), 'ok');
});

test('searches that arrive together do not share the answer of a client that is over its part', async () => {
  const metered = countingProvider({ metered: true });
  const engine = new TravelEngine({ providers: [metered, new MockProvider({ name: 'demo' })], budget: new ProviderBudget({ limitPerDay: 20, clientPercent: 5 }) });
  const search = (to, clientKey) => engine.search('flights', { from: 'LAX', to }, { clientKey, visitor: true });
  const results = await Promise.all([search('SFO', 'a'), search('SEA', 'a'), search('SEA', 'b'), search('SEA', 'c')]);
  assert.deepEqual(results.map((result) => result.providers.some((provider) => provider.error === 'daily_limit')), [false, true, false, false]);
  assert.equal(metered.calls, 2);
});

test('flexibleSearch reports when no date in the window has a priced offer', async () => {
  const engine = new TravelEngine({ providers: [new AirportInfoProvider()], cache: new MemoryCache({ maxEntries: 0 }) });
  const result = await engine.flexibleSearch('flights', { from: 'LAX', to: 'JFK', date: isoIn(15) }, {}, { flexDays: 2 });
  assert.equal(result.cheapestDate, null);
  assert.match(result.message, /No priced offers/);
});

// ---- price alerts / saved searches ------------------------------------------

function alertEngine(providers, { cache = new MemoryCache({ maxEntries: 0 }), ...options } = {}) {
  let n = 0;
  const store = new AlertStore({ now: () => 1000, idFactory: () => `a${(n += 1)}` });
  const engine = new TravelEngine({ providers, alertStore: store, cache, ...options });
  return { engine, store };
}

test('createAlert stores an owner-scoped watch and never echoes the notify URL', async () => {
  const { engine } = alertEngine([new MockProvider({ name: 'demo' })]);
  const alert = await engine.createAlert('flights', { from: 'LAX', to: 'JFK', date: isoIn(30), threshold: '250', notifyUrl: 'https://hooks.example/x' }, { principal: 'api-key:abc' });

  assert.equal(alert.id, 'a1');
  assert.equal(alert.type, 'flights');
  assert.equal(alert.key, `LAX-JFK|oneway|economy|1a0c|${isoIn(30).slice(0, 7)}`);
  assert.equal(alert.threshold, 250);
  assert.equal(alert.triggered, false);
  assert.equal(alert.notifyConfigured, true);
  assert.equal(alert.notifyUrl, undefined); // the webhook URL is never returned
});

test('createAlert resolves the alert currency from input, base currency, or USD', async () => {
  // Explicit input currency wins.
  const a = alertEngine([new MockProvider({ name: 'demo' })]);
  assert.equal((await a.engine.createAlert('flights', { from: 'LAX', to: 'JFK', date: isoIn(30), currency: 'eur' }, {})).currency, 'EUR');

  // Else the engine's base currency.
  const b = alertEngine([new MockProvider({ name: 'demo' })], { baseCurrency: 'GBP' });
  assert.equal((await b.engine.createAlert('flights', { from: 'LAX', to: 'JFK', date: isoIn(30) }, {})).currency, 'GBP');

  // Else USD (no input currency, no base currency, empty principal -> anonymous owner).
  const c = alertEngine([new MockProvider({ name: 'demo' })]);
  const anon = await c.engine.createAlert('flights', { from: 'LAX', to: 'JFK', date: isoIn(30) }, {});
  assert.equal(anon.currency, 'USD');
  await assert.rejects(() => c.engine.createAlert('flights', { from: 'LAX', to: 'JFK', currency: 'dollars' }, {}), (e) => e.statusCode === 400 && /Invalid currency/.test(e.message));
  assert.equal((await c.engine.listAlerts({})).alerts[0].id, anon.id); // owned by 'anonymous'
});

test('createAlert validates enablement, type, watchability, and threshold', async () => {
  const { engine } = alertEngine([new MockProvider({ name: 'demo' })]);
  await assert.rejects(() => engine.createAlert('cruises', {}, {}), (e) => e.statusCode === 400 && /Invalid type/.test(e.message));
  await assert.rejects(() => engine.createAlert('flights', { from: 'LAX' }, {}), /Missing required query parameter/);
  await assert.rejects(() => engine.createAlert('flights', { from: 'LAX', to: 'JFK', date: isoIn(30), threshold: '-5' }, {}), (e) => e.statusCode === 400 && /threshold/.test(e.message));

  const noStore = new TravelEngine({ providers: [] });
  await assert.rejects(() => noStore.createAlert('flights', { from: 'LAX', to: 'JFK' }, {}), (e) => e.statusCode === 404);
  await assert.rejects(() => noStore.listAlerts({}), (e) => e.statusCode === 404);
  await assert.rejects(() => noStore.deleteAlert('x', {}), (e) => e.statusCode === 404);
});

test('listAlerts and deleteAlert are scoped to the owner', async () => {
  const { engine } = alertEngine([new MockProvider({ name: 'demo' })]);
  const mine = await engine.createAlert('flights', { from: 'LAX', to: 'JFK', date: isoIn(30) }, { principal: 'me' });
  await engine.createAlert('flights', { from: 'SFO', to: 'JFK', date: isoIn(30) }, { principal: 'other' });

  assert.equal((await engine.listAlerts({ principal: 'me' })).count, 1);
  assert.equal((await engine.listAlerts({ principal: 'me' })).alerts[0].id, mine.id);

  // Another owner cannot delete my alert.
  await assert.rejects(() => engine.deleteAlert(mine.id, { principal: 'other' }), (e) => e.statusCode === 404);
  await assert.rejects(() => engine.deleteAlert('', { principal: 'me' }), (e) => e.statusCode === 400);
  assert.deepEqual(await engine.deleteAlert(mine.id, { principal: 'me' }), { deleted: true, id: mine.id });
  assert.equal((await engine.listAlerts({ principal: 'me' })).count, 0);
});

test('checkAlerts records prices, fires once on crossing the threshold, and notifies', async () => {
  const notifyCalls = [];
  const notifier = { notify: (url, payload) => { notifyCalls.push([url, payload]); return Promise.resolve({ delivered: true }); } };
  const { engine, store } = alertEngine([
    new FixedPriceProvider('cheap', [{ id: 'c1', type: 'flights', price: { amount: 200, total: 200, currency: 'USD' }, freshness: 'live' }])
  ], { notifier });
  const alert = await engine.createAlert('flights', { from: 'LAX', to: 'JFK', date: isoIn(30), threshold: 250, notifyUrl: 'https://hooks.example/x' }, { principal: 'me' });

  const first = await engine.checkAlerts();
  assert.deepEqual(first, { checked: 1, triggered: 1 });
  assert.equal(store.get(alert.id).lastPrice, 200);
  assert.equal(store.get(alert.id).triggered, true);
  assert.equal(notifyCalls.length, 1);
  assert.equal(notifyCalls[0][0], 'https://hooks.example/x');
  assert.equal(notifyCalls[0][1].price, 200);

  // Still below on the next sweep, but already triggered -> no second notify.
  const second = await engine.checkAlerts();
  assert.equal(second.triggered, 0);
  assert.equal(notifyCalls.length, 1);
});

test('a sweep that is due while the last one still runs is skipped', async () => {
  const notified = [];
  const { engine, store } = alertEngine([countingProvider()], { notifier: { notify: async (url) => { notified.push(url); } } });
  for (const to of ['JFK', 'SFO', 'SEA']) {
    await engine.createAlert('flights', { from: 'LAX', to, date: isoIn(30), threshold: 100, notifyUrl: `https://hooks.example/${to}` }, { principal: 'me' });
  }
  for (const watch of await store.activeWatches()) await store.update(watch.id, { threshold: 250 }); // the price is 200
  assert.deepEqual(await Promise.all([engine.checkAlerts(), engine.checkAlerts()]), [{ checked: 3, triggered: 3 }, { checked: 0, triggered: 0 }]);
  assert.equal(notified.length, 3);
  // The next one runs again, also after a sweep that broke off.
  assert.equal((await engine.checkAlerts()).checked, 3);
  const { removeEnded } = store;
  store.removeEnded = async () => { throw new Error('database is away'); };
  await assert.rejects(engine.checkAlerts(), /database is away/);
  store.removeEnded = removeEnded;
  assert.equal((await engine.checkAlerts()).checked, 3);
});

test('checkAlerts swallows a notifier rejection without failing the sweep', async () => {
  const notifier = { notify: () => Promise.reject(new Error('webhook down')) };
  const { engine } = alertEngine([
    new FixedPriceProvider('cheap', [{ id: 'c1', type: 'flights', price: { amount: 100, total: 100, currency: 'USD' }, freshness: 'live' }])
  ], { notifier });
  await engine.createAlert('flights', { from: 'LAX', to: 'JFK', date: isoIn(30), threshold: 200, notifyUrl: 'https://hooks.example/x' }, { principal: 'me' });

  const summary = await engine.checkAlerts();
  assert.deepEqual(summary, { checked: 1, triggered: 1 }); // sweep succeeds despite the failed webhook
  await new Promise((resolve) => setTimeout(resolve, 0)); // let the swallowed rejection settle
});

test('checkAlerts resets a triggered watch once the price climbs back above the threshold', async () => {
  const { engine, store } = alertEngine([
    new FixedPriceProvider('pricey', [{ id: 'p1', type: 'flights', price: { amount: 400, total: 400, currency: 'USD' }, freshness: 'live' }])
  ]);
  const alert = await engine.createAlert('flights', { from: 'LAX', to: 'JFK', date: isoIn(30), threshold: 300 }, { principal: 'me' });
  store.update(alert.id, { triggered: true }); // pretend it fired earlier
  await engine.checkAlerts();
  assert.equal(store.get(alert.id).triggered, false); // 400 > 300 -> reset so it can fire again
});

test('checkAlerts records a null price when a watch yields no offers', async () => {
  // AirportInfoProvider does not serve flights, so the flight search finds nothing.
  const { engine, store } = alertEngine([new AirportInfoProvider()]);
  const alert = await engine.createAlert('flights', { from: 'LAX', to: 'JFK', date: isoIn(30), threshold: 250 }, { principal: 'me' });
  const summary = await engine.checkAlerts();
  assert.equal(summary.triggered, 0);
  assert.equal(store.get(alert.id).lastPrice, null); // no cheapest -> null, never a false trigger
  assert.equal(store.get(alert.id).triggered, false);
});

const watchedFlight = () => ({ from: 'LAX', to: 'JFK', date: isoIn(30) });
const flightAt = (total, currency = 'USD', freshness = 'live') => ({ id: `${currency}${total}`, type: 'flights', price: { amount: total, total, currency }, freshness });

test('checkAlerts compares prices only in the currency of the watch', async () => {
  const { engine, store } = alertEngine([new FixedPriceProvider('mixed', [flightAt(100, 'JPY'), flightAt(300)])]);
  const usd = await engine.createAlert('flights', { ...watchedFlight(), threshold: 120, currency: 'USD' }, {});
  const jpy = await engine.createAlert('flights', { ...watchedFlight(), threshold: 120, currency: 'JPY' }, {});
  const eur = await engine.createAlert('flights', { ...watchedFlight(), threshold: 120, currency: 'EUR' }, {});
  await engine.checkAlerts();
  assert.deepEqual([store.get(usd.id).lastPrice, store.get(usd.id).triggered], [300, false]); // 100 JPY is not 100 USD
  assert.deepEqual([store.get(jpy.id).lastPrice, store.get(jpy.id).triggered], [100, true]);
  assert.deepEqual([store.get(eur.id).lastPrice, store.get(eur.id).triggered], [null, false]); // nothing comparable
});

test('checkAlerts converts to the currency of the watch when rates are known', async () => {
  const calls = [];
  const { engine, store } = alertEngine([new FixedPriceProvider('jp', [flightAt(30000, 'JPY')])], {
    baseCurrency: 'USD',
    currencyConverter: new CurrencyConverter({ base: 'USD', rates: { JPY: 150, EUR: 0.5 } }),
    notifier: { notify: async (url, payload) => { calls.push(payload); } }
  });
  const eur = await engine.createAlert('flights', { ...watchedFlight(), threshold: 100, currency: 'EUR' }, {});
  await engine.checkAlerts();
  assert.deepEqual([store.get(eur.id).lastPrice, store.get(eur.id).triggered], [100, true]); // 30000 JPY = 200 USD = 100 EUR
  assert.deepEqual([calls[0].price, calls[0].currency, calls[0].cheapest.provider], [100, 'EUR', 'jp']);
});

test('demo prices never set or trigger a watch', async () => {
  const { engine, store } = alertEngine([new MockProvider({ name: 'demo' })]);
  const alert = await engine.createAlert('flights', { ...watchedFlight(), threshold: 5000 }, {});
  assert.deepEqual(await engine.checkAlerts(), { checked: 1, triggered: 0 });
  assert.equal(store.get(alert.id).lastPrice, null);
  assert.ok(store.get(alert.id).lastCheckedAt);
});

test('an outage changes neither the last price nor a reached target', async () => {
  const provider = new FixedPriceProvider('flaky', [flightAt(200)]);
  let notified = 0;
  const { engine, store } = alertEngine([provider], { notifier: { notify: async () => { notified += 1; } } });
  const alert = await engine.createAlert('flights', { ...watchedFlight(), threshold: 250 }, {});
  await engine.checkAlerts();
  const search = provider.search;
  provider.search = async () => { throw new Error('down'); };
  await engine.checkAlerts();
  assert.deepEqual([store.get(alert.id).lastPrice, store.get(alert.id).triggered, store.get(alert.id).active], [200, true, true]);
  provider.search = search;
  await engine.checkAlerts();
  assert.equal(notified, 1); // back at the same price: not news
});

test('a watch made right after its search starts with that price and costs no provider call', async () => {
  const provider = countingProvider(); // cheapest is 200 USD
  const { engine } = alertEngine([provider], { cache: new MemoryCache() });
  await engine.search('flights', watchedFlight());
  const above = await engine.createAlert('flights', { ...watchedFlight(), threshold: 150 }, {});
  const already = await engine.createAlert('flights', { ...watchedFlight(), threshold: 250 }, {});
  assert.deepEqual([above.lastPrice, above.triggered, already.triggered], [200, false, true]);
  assert.equal(provider.calls, 1);
});

test('a reached target is pushed once, and a dropped subscription is forgotten', async () => {
  const pushEndpoint = `https://fcm.googleapis.com/fcm/send/${'x'.repeat(200)}`;
  const sent = [];
  const pushSender = { publicKey: 'BPub', send: async (endpoint) => { sent.push(endpoint); return { delivered: false, gone: true }; } };
  const { engine, store } = alertEngine([new FixedPriceProvider('cheap', [flightAt(200)])], { pushSender });
  const alert = await engine.createAlert('flights', { ...watchedFlight(), threshold: 250, pushEndpoint }, {});
  assert.equal(alert.pushConfigured, true);
  const listed = await engine.listAlerts({});
  assert.equal(listed.pushPublicKey, 'BPub');
  assert.ok(!JSON.stringify(listed).includes('fcm.googleapis.com')); // never echoed back

  await engine.checkAlerts();
  await new Promise((resolve) => setImmediate(resolve));
  await engine.checkAlerts();
  assert.deepEqual(sent, [pushEndpoint]);
  assert.equal(store.get(alert.id).pushEndpoint, null);

  await assert.rejects(() => engine.createAlert('flights', { ...watchedFlight(), pushEndpoint: 'https://example.com/x' }, {}), (e) => e.statusCode === 400);
  const withoutPush = alertEngine([]).engine;
  assert.equal((await withoutPush.listAlerts({})).pushPublicKey, null);
  await assert.rejects(() => withoutPush.createAlert('flights', { ...watchedFlight(), pushEndpoint }, {}), /not enabled/);
  await assert.rejects(() => engine.createAlert('flights', { ...watchedFlight(), notifyUrl: `https://a.example/${'x'.repeat(2048)}` }, {}), /Invalid notifyUrl/);
});

test('the sweep leaves half the daily provider limit to members and resumes with the watches it missed', async () => {
  let clock = 0;
  const provider = countingProvider({ metered: true });
  const { engine, store } = alertEngine([provider], { budget: new ProviderBudget({ limitPerDay: 4, now: () => clock }) });
  const ids = [];
  for (const to of ['SFO', 'SEA', 'BOS']) ids.push((await engine.createAlert('flights', { ...watchedFlight(), to }, {})).id);
  assert.deepEqual(await engine.checkAlerts(), { checked: 2, triggered: 0 });
  assert.equal(store.get(ids[2]).lastCheckedAt, null);
  assert.equal((await engine.search('flights', watchedFlight())).offers.length, 2); // members can still search

  clock = 86400000;
  await engine.checkAlerts();
  assert.ok(store.get(ids[2]).lastCheckedAt);
});

test('checkAlerts deactivates a watch whose query is no longer valid, without crashing', async () => {
  const { engine, store } = alertEngine([new MockProvider({ name: 'demo' })]);
  // Insert a watch with a now-past date directly (createAlert would reject it).
  const watch = store.create({ owner: 'me', type: 'flights', query: { from: 'LAX', to: 'JFK', date: '2020-01-01' }, key: 'LAX-JFK', threshold: 100 });
  const summary = await engine.checkAlerts();
  assert.equal(summary.checked, 1);
  assert.equal(store.get(watch.id).active, false);
  assert.match(store.get(watch.id).lastError, /past/);
  assert.ok(Date.now() - store.get(watch.id).endsAt < 60000, 'its four weeks in the list start now');
});

test('the sweep deletes watches that ended weeks ago, and the list tells which are over', async () => {
  let clock = Date.now();
  const store = new AlertStore({ now: () => clock });
  const engine = new TravelEngine({ providers: [new MockProvider({ name: 'demo' })], alertStore: store });
  const { id, active, endsAt } = await engine.createAlert('cars', { city: 'Rome' }, {});
  assert.deepEqual([active, endsAt], [true, clock + 90 * 86400000]);
  store.update(id, { endsAt: clock - 1 });
  assert.equal((await engine.listAlerts({})).alerts[0].active, false);
  assert.deepEqual(await engine.checkAlerts(), { checked: 0, triggered: 0 });
  assert.ok(store.get(id));
  clock += 28 * 86400000;
  await engine.checkAlerts();
  assert.equal(store.get(id), null);
});

test('a watch removed while its price was looked up notifies nobody', async () => {
  const provider = new FixedPriceProvider('cheap', [flightAt(200)]);
  let notified = 0;
  const { engine } = alertEngine([provider], { notifier: { notify: async () => { notified += 1; } } });
  const { id } = await engine.createAlert('flights', { ...watchedFlight(), threshold: 250 }, {});
  const search = provider.search.bind(provider);
  provider.search = async (...args) => { await engine.deleteAlert(id, {}); return search(...args); };
  assert.deepEqual(await engine.checkAlerts(), { checked: 1, triggered: 0 });
  assert.equal(notified, 0);
});

test('checkAlerts is a no-op without a store', async () => {
  const engine = new TravelEngine({ providers: [] });
  assert.deepEqual(await engine.checkAlerts(), { checked: 0, triggered: 0 });
});

test('priceHistorySnapshot validates type and required params, and 404s when disabled', () => {
  const engine = new TravelEngine({ providers: [], priceHistory: new PriceHistoryStore({ now: () => 0 }) });

  assert.throws(() => engine.priceHistorySnapshot('cruises', {}), (err) => err.statusCode === 400 && /Invalid type/.test(err.message));
  assert.throws(() => engine.priceHistorySnapshot('flights', { from: 'LAX' }), (err) => err.statusCode === 400 && /from and to/.test(err.message));
  assert.throws(() => engine.priceHistorySnapshot('hotels', {}), (err) => err.statusCode === 400 && /city/.test(err.message));

  const disabled = new TravelEngine({ providers: [] });
  assert.throws(() => disabled.priceHistorySnapshot('flights', { from: 'LAX', to: 'JFK' }), (err) => err.statusCode === 404);
});

test('TravelEngine exposes readiness with provider health', () => {
  const engine = new TravelEngine({ providers: [new MockProvider({ name: 'demo' })] });
  const readiness = engine.readiness();

  assert.equal(readiness.ok, true);
  assert.deepEqual(readiness.providers[0].supports, ['flights', 'hotels', 'cars']);
  // health() is an alias of readiness().
  assert.deepEqual(engine.health(), readiness);
});

test('TravelEngine exposes a metrics snapshot', async () => {
  const engine = new TravelEngine({ providers: [new MockProvider({ name: 'demo' })] });
  await engine.search('flights', { from: 'LAX', to: 'JFK' });
  const snap = engine.metricsSnapshot();
  assert.ok('counters' in snap && 'timings' in snap);
});

test('TravelEngine throws 429 when the rate limiter is exhausted', async () => {
  const engine = new TravelEngine({
    providers: [new MockProvider({ name: 'demo' })],
    limiter: new TokenBucketRateLimiter({ capacity: 0, refillPerMinute: 0 })
  });
  await assert.rejects(
    () => engine.search('flights', { from: 'LAX', to: 'JFK' }),
    (err) => err.statusCode === 429
  );
});

test('TravelEngine rate-limits each client key independently', async () => {
  const engine = new TravelEngine({
    providers: [new MockProvider({ name: 'demo' })],
    limiter: new KeyedRateLimiter({ capacity: 1, refillPerMinute: 0 })
  });

  await engine.search('flights', { from: 'LAX', to: 'JFK' }, { clientKey: 'alice' });
  // alice is now exhausted...
  await assert.rejects(
    () => engine.search('flights', { from: 'LAX', to: 'SFO' }, { clientKey: 'alice' }),
    (err) => err.statusCode === 429
  );
  // ...but bob is unaffected.
  const bob = await engine.search('flights', { from: 'LAX', to: 'JFK' }, { clientKey: 'bob' });
  assert.equal(bob.count, 3);
});

test('a followed provider link is counted by type and provider, and nothing else is accepted', () => {
  const lines = [];
  const provider = { name: 'p', ready: true, supports: (type) => type === 'flights', status: () => ({}) };
  const engine = new TravelEngine({ providers: [provider], logger: { info: (message, fields) => lines.push([message, fields]) } });
  assert.deepEqual(engine.recordClick({ type: 'flights', provider: 'p', email: 'ada@example.com' }), { recorded: true });
  assert.equal(engine.metricsSnapshot().counters['offer.click{provider=p,type=flights}'], 1);
  assert.deepEqual(lines, [['Provider link opened', { provider: 'p', type: 'flights' }]]);
  for (const bad of [undefined, {}, { type: 'hotels', provider: 'p' }, { type: 'flights', provider: 'made-up' }]) {
    assert.throws(() => engine.recordClick(bad), (err) => err.statusCode === 400);
  }
});
