import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AlertStore } from '../src/utils/alertStore.js';

const DAY_MS = 86400000;

// Deterministic id/clock helpers so nothing depends on real time or randomness.
function counterId() {
  let n = 0;
  return () => `id-${(n += 1)}`;
}

test('create fills defaults and stamps id/createdAt from injected factory and clock', () => {
  const store = new AlertStore({ now: () => 111, idFactory: counterId() });
  const watch = store.create({ type: 'flights', query: { from: 'LAX' }, key: 'LAX-JFK' });
  assert.deepEqual(watch, {
    id: 'id-1',
    owner: 'anonymous',
    type: 'flights',
    query: { from: 'LAX' },
    key: 'LAX-JFK',
    threshold: null,
    currency: null,
    notifyUrl: null,
    pushEndpoint: null,
    createdAt: 111,
    endsAt: 111 + 90 * DAY_MS,
    active: true,
    lastPrice: null,
    lastPriceAt: null,
    triggered: false,
    lastTriggeredAt: null,
    lastCheckedAt: null
  });
  assert.equal(store.get('id-1'), watch);
});

test('create normalizes owner, threshold, currency, notifyUrl and opaque fields', () => {
  const store = new AlertStore({ now: () => 5, idFactory: counterId() });
  const withThreshold = store.create({
    type: 'hotels',
    owner: 'alice',
    threshold: 250,
    currency: 'USD',
    notifyUrl: 'https://example.test/hook'
  });
  assert.equal(withThreshold.owner, 'alice');
  assert.equal(withThreshold.threshold, 250);
  assert.equal(withThreshold.currency, 'USD');
  assert.equal(withThreshold.notifyUrl, 'https://example.test/hook');

  // Non-string / non-object inputs fall back to their defaults.
  const coerced = store.create({ type: 'cars', owner: 42, query: 'nope', key: 7, currency: 9, notifyUrl: {}, threshold: null });
  assert.equal(coerced.owner, 'anonymous');
  assert.deepEqual(coerced.query, {});
  assert.equal(coerced.key, null);
  assert.equal(coerced.currency, null);
  assert.equal(coerced.notifyUrl, null);
  assert.equal(coerced.threshold, null);
});

test('create rejects an invalid type with a 400', () => {
  const store = new AlertStore({ idFactory: counterId() });
  assert.throws(
    () => store.create({ type: 'trains' }),
    (err) => err.statusCode === 400 && /flights/.test(err.message)
  );
  assert.throws(() => store.create(), (err) => err.statusCode === 400); // zero-arg default input
});

test('create rejects a non-finite or negative threshold with a 400', () => {
  const store = new AlertStore({ idFactory: counterId() });
  assert.throws(() => store.create({ type: 'flights', threshold: Infinity }), (err) => err.statusCode === 400);
  assert.throws(() => store.create({ type: 'flights', threshold: -1 }), (err) => err.statusCode === 400);
});

test('list is owner-scoped and most-recent-first; get misses return null', () => {
  let clock = 0;
  const store = new AlertStore({ now: () => (clock += 1), idFactory: counterId() });
  const a1 = store.create({ type: 'flights', owner: 'a' });
  const b1 = store.create({ type: 'hotels', owner: 'b' });
  const a2 = store.create({ type: 'cars', owner: 'a' });

  assert.deepEqual(store.list('a').map((w) => w.id), [a2.id, a1.id]);
  assert.deepEqual(store.list('b').map((w) => w.id), [b1.id]);
  assert.deepEqual(store.list('nobody'), []);
  assert.equal(store.get('missing'), null);
});

test('remove only deletes an owned watch', () => {
  const store = new AlertStore({ now: () => 1, idFactory: counterId() });
  const watch = store.create({ type: 'flights', owner: 'alice' });
  assert.equal(store.remove(watch.id, 'bob'), false); // wrong owner
  assert.equal(store.remove('missing', 'alice'), false); // no such watch
  assert.ok(store.get(watch.id)); // still present
  assert.equal(store.remove(watch.id, 'alice'), true);
  assert.equal(store.get(watch.id), null);
});

test('update shallow-merges into an existing watch and returns null when missing', () => {
  const store = new AlertStore({ now: () => 1, idFactory: counterId() });
  const watch = store.create({ type: 'flights' });
  const updated = store.update(watch.id, { lastPrice: 99, triggered: true, lastTriggeredAt: 7, lastCheckedAt: 8 });
  assert.equal(updated.lastPrice, 99);
  assert.equal(updated.triggered, true);
  assert.equal(updated.lastTriggeredAt, 7);
  assert.equal(updated.lastCheckedAt, 8);
  assert.equal(store.get(watch.id).lastPrice, 99);
  assert.equal(store.update('missing', { lastPrice: 1 }), null);
  assert.equal(store.update('missing'), null); // zero-patch default path
});

test('a full store refuses new watches and keeps every saved one', () => {
  const store = new AlertStore({ maxEntries: 2, idFactory: counterId() });
  const first = store.create({ type: 'flights', owner: 'a' });
  store.create({ type: 'hotels', owner: 'b' });
  assert.throws(() => store.create({ type: 'cars', owner: 'c' }), (err) => err.statusCode === 503 && err.expose === true);
  assert.ok(store.get(first.id));
  assert.equal(store.watches.size, 2);
  store.remove(first.id, 'a');
  assert.ok(store.create({ type: 'cars', owner: 'c' }));
});

test('a watch ends after its day of travel, or after 90 days without one', () => {
  let clock = Date.parse('2026-06-01T12:00:00Z');
  const store = new AlertStore({ now: () => clock, idFactory: counterId() });
  const running = () => store.activeWatches().map((watch) => watch.id);
  const flight = store.create({ type: 'flights', owner: 'a', query: { date: '2026-06-10' } });
  const stay = store.create({ type: 'hotels', owner: 'a', query: { checkin: '2026-06-11', checkout: '2026-07-20' } });
  const undated = store.create({ type: 'cars', owner: 'a', query: { city: 'Rome' } });
  assert.equal(undated.endsAt, clock + 90 * DAY_MS);
  clock = Date.parse('2026-06-10T23:59:59Z');
  assert.deepEqual(running(), [flight.id, stay.id, undated.id]);
  clock += 1000;
  assert.deepEqual(running(), [stay.id, undated.id]);
  clock = undated.endsAt;
  assert.deepEqual(running(), []);
});

test('ended watches free both limits, stay listed for four weeks, and are then deleted', () => {
  let clock = 0;
  const store = new AlertStore({ maxEntries: 3, maxPerOwner: 2, now: () => clock, idFactory: counterId() });
  for (const owner of ['a', 'a', 'b']) store.create({ type: 'cars', owner });
  assert.throws(() => store.create({ type: 'cars', owner: 'a' }), (err) => err.statusCode === 409);
  assert.throws(() => store.create({ type: 'cars', owner: 'c' }), (err) => err.statusCode === 503);

  clock = 91 * DAY_MS; // only ended watches are left
  for (const owner of ['a', 'a', 'c']) store.create({ type: 'cars', owner });
  assert.equal(store.list('a').length, 4);
  assert.throws(() => store.create({ type: 'cars', owner: 'a' }), (err) => err.statusCode === 409);
  assert.equal(store.removeEnded(), 0);

  clock = 118 * DAY_MS;
  assert.equal(store.removeEnded(), 3);
  assert.deepEqual([store.list('a').length, store.list('b').length], [2, 0]);
});

test('watches saved without an end get one when they are loaded', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'alert-store-')), 'watches.jsonl');
  writeFileSync(file, `${JSON.stringify({ id: 'dated', owner: 'a', type: 'flights', query: { date: '2026-06-10' }, createdAt: 1 })}\n${JSON.stringify({ id: 'undated', owner: 'a', type: 'cars', query: {}, createdAt: 2 })}\n`);
  const now = Date.parse('2026-06-01T00:00:00Z');
  const store = new AlertStore({ filePath: file, now: () => now, idFactory: counterId() });
  assert.equal(store.get('dated').endsAt, Date.parse('2026-06-11T00:00:00Z'));
  assert.equal(store.get('undated').endsAt, now + 90 * DAY_MS);
});

test('one owner cannot take more than their share', () => {
  const store = new AlertStore({ maxPerOwner: 2, idFactory: counterId() });
  store.create({ type: 'flights', owner: 'a' });
  store.create({ type: 'flights', owner: 'a' });
  assert.throws(() => store.create({ type: 'flights', owner: 'a' }), (err) => err.statusCode === 409);
  assert.ok(store.create({ type: 'flights', owner: 'b' }));
});

test('activeWatches returns every watch that is not explicitly inactive, across owners', () => {
  const store = new AlertStore({ now: () => 1, idFactory: counterId() });
  const a = store.create({ type: 'flights', owner: 'a' });
  const b = store.create({ type: 'hotels', owner: 'b' });
  store.update(b.id, { active: false });
  const ids = store.activeWatches().map((w) => w.id);
  assert.deepEqual(ids, [a.id]);
});

test('persists to JSONL and reloads across owners', () => {
  const dir = mkdtempSync(join(tmpdir(), 'alert-store-'));
  const file = join(dir, 'watches.jsonl');
  const store = new AlertStore({ filePath: file, now: () => 42, idFactory: counterId() });
  store.create({ type: 'flights', owner: 'a', threshold: 100 });
  store.create({ type: 'hotels', owner: 'b' });
  assert.equal(store.lastPersistError, null);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 2);

  const reloaded = new AlertStore({ filePath: file, now: () => 99, idFactory: counterId() });
  assert.equal(reloaded.list('a').length, 1);
  assert.equal(reloaded.list('a')[0].threshold, 100);
  assert.equal(reloaded.list('b').length, 1);
});

test('reload skips malformed, id-less, and ownerless lines, and keeps every watch even over the limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'alert-store-'));
  const file = join(dir, 'watches.jsonl');
  const good = [1, 2, 3].map((createdAt) => JSON.stringify({ id: `w${createdAt}`, owner: 'a', type: 'cars', createdAt, active: true }));
  // Two stampless rows so the sort comparator exercises the createdAt fallback on both sides.
  const noStamp = ['w0a', 'w0b'].map((id) => JSON.stringify({ id, owner: 'a', type: 'cars', active: true }));
  writeFileSync(file, `${good.join('\n')}\n${noStamp.join('\n')}\nnot json\n{"id":"old","owner":"anonymous","type":"cars"}\n{"noId":true}\nnull\n\n`);

  const store = new AlertStore({ filePath: file, maxEntries: 2, now: () => 1, idFactory: counterId() });
  assert.deepEqual(store.list('a').map((w) => w.id).sort(), ['w0a', 'w0b', 'w1', 'w2', 'w3']);
  assert.throws(() => store.create({ type: 'cars', owner: 'b' }), (err) => err.statusCode === 503);
});

test('a missing file is a no-op and an absent filePath skips persistence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'alert-store-'));
  const missing = new AlertStore({ filePath: join(dir, 'nope.jsonl'), idFactory: counterId() });
  assert.equal(missing.watches.size, 0);

  const inMemory = new AlertStore({ idFactory: counterId() });
  inMemory.create({ type: 'flights' });
  assert.equal(inMemory.lastPersistError, null); // no filePath, nothing to persist
});

test('persist rewrites an empty file when the last watch is removed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'alert-store-'));
  const file = join(dir, 'watches.jsonl');
  const store = new AlertStore({ filePath: file, now: () => 1, idFactory: counterId() });
  const watch = store.create({ type: 'flights', owner: 'a' });
  store.remove(watch.id, 'a');
  assert.equal(readFileSync(file, 'utf8'), '');
});

test('a failing persist path still mutates in memory and records lastPersistError', () => {
  const store = new AlertStore({ filePath: '/nonexistent-dir/deep/watches.jsonl', now: () => 1, idFactory: counterId() });
  const watch = store.create({ type: 'cars', owner: 'a' });
  assert.ok(store.get(watch.id)); // create succeeded in memory
  assert.ok(store.lastPersistError); // and the failure is observable
});

test('the default idFactory produces unique ids', () => {
  const store = new AlertStore(); // zero-arg construction exercises every default
  assert.equal(store.watches.size, 0);
  const a = store.create({ type: 'flights' });
  const b = store.create({ type: 'flights' });
  assert.notEqual(a.id, b.id);
  assert.equal(typeof a.id, 'string');
});
