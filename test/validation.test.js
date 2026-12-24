import test from 'node:test';
import assert from 'node:assert/strict';
import { validateQuery, stableCacheKey } from '../src/engine/queryValidation.js';

// A fixed "today" so date validation is deterministic regardless of when the
// suite runs. All sample dates below are on/after this date.
const NOW = Date.UTC(2026, 0, 1); // 2026-01-01
const opts = (extra = {}) => ({ now: NOW, ...extra });
const stay = { checkin: '2026-07-01', checkout: '2026-07-05' };

test('validateQuery reports a single missing parameter', () => {
  assert.throws(() => validateQuery('flights', { from: 'LAX' }), /Missing required query parameter: to/);
});

test('validateQuery reports multiple missing parameters (plural)', () => {
  assert.throws(() => validateQuery('flights', {}), /Missing required query parameters: from, to/);
});

test('validateQuery rejects over-long parameters (known and unknown)', () => {
  assert.throws(
    () => validateQuery('hotels', { city: 'x'.repeat(200) }, { maxQueryLength: 50 }),
    /too long: city/
  );
  // Unknown fields are length-capped too, so they cannot bloat the cache key.
  assert.throws(
    () => validateQuery('flights', { from: 'LAX', to: 'JFK', junk: 'y'.repeat(200) }, { maxQueryLength: 50 }),
    /too long: junk/
  );
});

test('validateQuery rejects too many parameters', () => {
  const many = { from: 'LAX', to: 'JFK' };
  for (let i = 0; i < 30; i += 1) many[`p${i}`] = '1';
  assert.throws(() => validateQuery('flights', many, { maxParams: 24 }), /Too many query parameters/);
});

test('validateQuery rejects malformed and impossible dates', () => {
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'JFK', date: 'nope' }), /Invalid date format/);
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'JFK', date: '2026-02-30' }), /Invalid date format/);
});

test('validateQuery refuses dates further ahead than anybody sells', () => {
  const flight = (over) => validateQuery('flights', { from: 'LAX', to: 'JFK', ...over }, opts());
  assert.equal(flight({ date: '2027-01-02' }).date, '2027-01-02'); // 366 days
  assert.throws(() => flight({ date: '2027-01-03' }), /date is too far ahead. Travel can be searched until 2027-01-02/);
  assert.throws(() => flight({ date: '2026-12-20', returnDate: '2027-01-03' }), /returnDate is too far ahead/);
  assert.throws(() => validateQuery('hotels', { city: 'X', checkin: '2030-01-01', checkout: '2030-01-02' }, opts()), /checkin is too far ahead/);
  assert.throws(() => validateQuery('cars', { city: 'X', date: '2030-01-01' }, opts()), /too far ahead/);
});

test('validateQuery needs both dates of a hotel stay', () => {
  assert.throws(() => validateQuery('hotels', { city: 'X' }, opts()), /Missing required query parameters: checkin, checkout/);
  assert.throws(() => validateQuery('hotels', { city: 'X', checkin: '2026-07-01' }, opts()), /parameter: checkout/);
});

test('validateQuery validates optional cityCode', () => {
  assert.throws(() => validateQuery('hotels', { city: 'Palma', cityCode: 'PALMA', ...stay }, opts()), /Invalid cityCode/);
  const ok = validateQuery('hotels', { city: 'Palma', cityCode: 'pmi', checkin: '2026-07-01', checkout: '2026-07-05' }, opts());
  assert.equal(ok.cityCode, 'PMI');
});

test('validateQuery enforces airport code shape and distinct endpoints', () => {
  assert.throws(() => validateQuery('flights', { from: '12', to: 'JFK' }), /Invalid airport code for from/);
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'LAX' }), /must be different/);
  assert.throws(() => validateQuery('airports', { code: 'LONGCODE' }), /Invalid airport code for code/);
});

test('validateQuery enforces icao24 and date ordering and sort', () => {
  assert.throws(() => validateQuery('tracking', { icao24: 'xyz' }), /Invalid icao24/);
  assert.throws(
    () => validateQuery('hotels', { city: 'X', checkin: '2026-07-05', checkout: '2026-07-01' }, opts()),
    /checkout must be after checkin/
  );
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'JFK', sort: 'bogus' }), /Invalid sort/);
});

test('validateQuery enforces non-negative integers for numeric fields', () => {
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'JFK', adults: 'two' }), /Invalid adults/);
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'JFK', limit: '-1' }), /Invalid limit. Expected a non-negative integer/);
  assert.throws(() => validateQuery('hotels', { city: 'X', rooms: '1.5', ...stay }, opts()), /Invalid rooms/);
  const ok = validateQuery('flights', { from: 'LAX', to: 'JFK', adults: '2', children: '0', limit: '10' });
  assert.equal(ok.adults, '2');
});

test('validateQuery enforces the documented limit range of 1-50', () => {
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'JFK', limit: '0' }), /integer from 1 to 50/);
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'JFK', limit: '51' }), /integer from 1 to 50/);
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'JFK', limit: '999' }), /integer from 1 to 50/);
  assert.equal(validateQuery('flights', { from: 'LAX', to: 'JFK', limit: '1' }).limit, '1');
  assert.equal(validateQuery('flights', { from: 'LAX', to: 'JFK', limit: '50' }).limit, '50');
});

test('validateQuery rejects past dates but accepts today and future', () => {
  assert.throws(
    () => validateQuery('flights', { from: 'LAX', to: 'JFK', date: '2025-12-31' }, opts()),
    /date cannot be in the past/
  );
  assert.throws(
    () => validateQuery('hotels', { city: 'X', checkin: '2025-11-01', checkout: '2026-07-05' }, opts()),
    /checkin cannot be in the past/
  );
  // The clock day itself is allowed.
  const today = validateQuery('flights', { from: 'LAX', to: 'JFK', date: '2026-01-01' }, opts());
  assert.equal(today.date, '2026-01-01');
  const future = validateQuery('flights', { from: 'LAX', to: 'JFK', date: '2026-07-01' }, opts());
  assert.equal(future.date, '2026-07-01');
});

test('validateQuery trims and returns a normalized query for valid input', () => {
  const out = validateQuery('flights', { from: ' lax ', to: 'JFK', date: '2026-07-01', sort: 'score' }, opts());
  assert.equal(out.from, 'LAX');
  assert.equal(out.sort, 'score');
});

test('validateQuery keeps only the fields a vertical uses', () => {
  const out = validateQuery('flights', { from: 'LAX', to: 'JFK', junk: 'x', city: 'Miami', icao24: 'zzz', threshold: 5 });
  assert.deepEqual(out, { from: 'LAX', to: 'JFK' });
  assert.deepEqual(validateQuery('cars', { city: ' New   York ', dropoff: '2026-07-05', adults: '2' }, opts()), { city: 'New York', dropoff: '2026-07-05' });
  assert.deepEqual(validateQuery('tracking', { icao24: '4B1814' }), { icao24: '4b1814' });
  // An unrecognized type has no fields at all, so nothing is missing either.
  assert.deepEqual(validateQuery('widgets', { anything: 'ok' }), {});
});

test('validateQuery puts JSON values into the same form as query strings', () => {
  assert.equal(validateQuery('flights', { from: 'LAX', to: 'JFK', adults: 2 }).adults, '2');
  assert.equal(validateQuery('flights', { from: 'LAX', to: 'JFK', adults: '02' }).adults, '2');
  assert.deepEqual(validateQuery('flights', { from: 'LAX', to: 'JFK', returnDate: null }), { from: 'LAX', to: 'JFK' });
  assert.throws(() => validateQuery('hotels', { city: ['Rome'] }), /Invalid city. Expected a single value/);
});

test('validateQuery refuses party sizes and cabins no provider would honor', () => {
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'JFK', adults: '9' }), /Invalid adults. Expected an integer from 1 to 8/);
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'JFK', adults: '0' }), /integer from 1 to 8/);
  assert.throws(() => validateQuery('hotels', { city: 'X', rooms: '9', ...stay }, opts()), /Invalid rooms/);
  assert.throws(() => validateQuery('flights', { from: 'LAX', to: 'JFK', cabin: 'throne' }), /Invalid cabin/);
  assert.equal(validateQuery('flights', { from: 'LAX', to: 'JFK', cabin: 'Business' }).cabin, 'business');
});

test('stableCacheKey is the same for searches that ask providers the same thing', () => {
  const key = stableCacheKey('flights', { from: 'LAX', to: 'JFK' });
  for (const variant of [{ junk: '1' }, { sort: 'score' }, { limit: '7' }, { adults: '1' }, { adults: 1, children: '0', cabin: 'ECONOMY' }]) {
    assert.equal(stableCacheKey('flights', { from: 'lax', to: 'jfk', ...variant }), key, JSON.stringify(variant));
  }
  assert.notEqual(stableCacheKey('flights', { from: 'LAX', to: 'JFK', adults: '2' }), key);
  assert.equal(stableCacheKey('hotels', { city: 'LAS  vegas', rooms: '1' }), stableCacheKey('hotels', { city: 'Las Vegas' }));
});

test('stableCacheKey is order- and whitespace-independent', () => {
  assert.equal(
    stableCacheKey('flights', { from: ' LAX ', to: 'JFK' }),
    stableCacheKey('flights', { to: 'JFK', from: 'LAX' })
  );
});

test('validateQuery refuses a return before departure and a party no provider can price', () => {
  const flight = (over) => validateQuery('flights', { from: 'LAX', to: 'JFK', date: '2026-07-05', ...over }, opts());
  assert.throws(() => flight({ returnDate: '2026-07-04' }), /returnDate must not be before date/);
  assert.equal(flight({ returnDate: '2026-07-05' }).returnDate, '2026-07-05');
  assert.throws(() => validateQuery('cars', { city: 'Miami', date: '2026-07-05', dropoff: '2026-07-01' }, opts()), /dropoff must not be before date/);
  assert.throws(() => flight({ adults: 7, children: 2 }), /at most 8 adults and children together/);
  assert.equal(flight({ adults: 6, children: 2 }).children, '2');
});
