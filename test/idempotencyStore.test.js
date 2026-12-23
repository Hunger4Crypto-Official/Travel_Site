import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdempotencyStore, bodyFingerprint, idempotencyKey } from '../src/utils/idempotencyStore.js';

test('idempotencyKey is deterministic for identical inputs', () => {
  const a = idempotencyKey('user-1', 'POST', '/bookings', 'idem-abc');
  const b = idempotencyKey('user-1', 'POST', '/bookings', 'idem-abc');
  assert.equal(a, b);
  assert.equal(typeof a, 'string');
});

test('idempotencyKey yields different keys for different inputs', () => {
  const base = idempotencyKey('user-1', 'POST', '/bookings', 'idem-abc');
  assert.notEqual(base, idempotencyKey('user-2', 'POST', '/bookings', 'idem-abc'));
  assert.notEqual(base, idempotencyKey('user-1', 'GET', '/bookings', 'idem-abc'));
  assert.notEqual(base, idempotencyKey('user-1', 'POST', '/orders', 'idem-abc'));
  assert.notEqual(base, idempotencyKey('user-1', 'POST', '/bookings', 'idem-xyz'));
});

test('idempotencyKey length-prefixing prevents boundary collisions', () => {
  assert.notEqual(
    idempotencyKey('a', 'bc', 'd', 'e'),
    idempotencyKey('ab', 'c', 'd', 'e'),
  );
});

test('idempotencyKey coerces nullish parts without throwing', () => {
  const withNulls = idempotencyKey(null, undefined, '/p', 'k');
  const withEmpties = idempotencyKey('', '', '/p', 'k');
  assert.equal(typeof withNulls, 'string');
  // null/undefined both coerce to empty, matching explicit empty strings.
  assert.equal(withNulls, withEmpties);
});

test('bodyFingerprint tells different bodies apart', () => {
  assert.equal(bodyFingerprint({ tier: 'gold' }), bodyFingerprint({ tier: 'gold' }));
  assert.notEqual(bodyFingerprint({ tier: 'gold' }), bodyFingerprint({ tier: 'silver' }));
  assert.equal(bodyFingerprint(undefined), bodyFingerprint(null));
});

// begin, complete, and release are covered for both stores in
// test/data/storeContract.test.js. This file covers what is specific to memory.

test('a key expires after ttlMs', () => {
  let clock = 1000;
  const store = new IdempotencyStore({ ttlMs: 500, now: () => clock });
  store.begin('k', 'f');
  clock = 1499;
  assert.equal(store.begin('k', 'f').state, 'in_progress');
  clock = 1500; // createdAt + ttlMs === now -> expired boundary.
  assert.equal(store.begin('k', 'f').state, 'new');
});

test('past maxEntries a finished request is dropped before one still running', () => {
  const store = new IdempotencyStore({ maxEntries: 2 });
  store.begin('running', 'f');
  store.begin('finished', 'f');
  store.complete('finished', 200, 'ok');
  store.begin('third', 'f');
  assert.deepEqual([...store.byKey.keys()], ['running', 'third']);
  store.begin('fourth', 'f'); // nothing has finished, so the oldest goes
  assert.deepEqual([...store.byKey.keys()], ['third', 'fourth']);
});

test('complete and release ignore a key that is no longer held', () => {
  const store = new IdempotencyStore();
  store.complete('gone', 200, 'ok');
  store.release('gone');
  assert.equal(store.byKey.size, 0);
});

test('keys persist to JSONL, so a restart still recognizes a finished or interrupted request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idem-'));
  const filePath = join(dir, 'keys.jsonl');
  const store = new IdempotencyStore({ filePath });
  store.begin('done', 'f');
  store.complete('done', 201, { id: 'o1' });
  store.begin('interrupted', 'f');

  const reloaded = new IdempotencyStore({ filePath });
  assert.deepEqual(reloaded.begin('done', 'f').body, { id: 'o1' });
  assert.equal(reloaded.begin('interrupted', 'f').state, 'in_progress');

  writeFileSync(filePath, 'not json\n\n{"noKey":true}\n{"key":"kept","state":"done","createdAt":9e15}\n');
  assert.deepEqual([...new IdempotencyStore({ filePath }).byKey.keys()], ['kept']);

  const unreadable = new IdempotencyStore({ filePath: dir });
  unreadable.begin('k', 'f');
  assert.match(unreadable.lastPersistError, /EISDIR/);
  const unwritable = new IdempotencyStore({ filePath: join(dir, 'missing', 'keys.jsonl') });
  unwritable.begin('k', 'f');
  assert.match(unwritable.lastPersistError, /ENOENT/);
  rmSync(dir, { recursive: true, force: true });
});
