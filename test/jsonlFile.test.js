import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeJsonlAtomic } from '../src/utils/jsonlFile.js';
import { AccountStore } from '../src/accounts/accountStore.js';
import { AlertStore } from '../src/utils/alertStore.js';
import { OrderStore } from '../src/booking/orderStore.js';
import { LoyaltyLedger } from '../src/loyalty/loyaltyLedger.js';

const dir = mkdtempSync(join(tmpdir(), 'jsonl-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('a write replaces the file in one step and leaves no temporary behind', () => {
  const file = join(dir, 'a.jsonl');
  writeJsonlAtomic(file, [{ id: 1 }, { id: 2 }]);
  const before = statSync(file).ino;
  writeJsonlAtomic(file, [{ id: 3 }], { flush: false });
  assert.equal(readFileSync(file, 'utf8'), '{"id":3}\n');
  assert.notEqual(statSync(file).ino, before, 'the new file was renamed into place, not written over');
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), []);
});

test('a write that fails part way keeps the previous file', () => {
  const file = join(dir, 'b.jsonl');
  writeJsonlAtomic(file, [{ id: 'kept' }]);
  const unserializable = { id: 'bad', toJSON() { throw new Error('boom'); } };
  assert.throws(() => writeJsonlAtomic(file, [{ id: 'new' }, unserializable]), /boom/);
  assert.throws(() => writeJsonlAtomic(join(dir, 'missing', 'c.jsonl'), []), /ENOENT/);
  assert.equal(readFileSync(file, 'utf8'), '{"id":"kept"}\n');
});

test('new files are private and existing permissions are preserved', () => {
  const file = join(dir, 'd.jsonl');
  writeJsonlAtomic(file, []);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  chmodSync(file, 0o640);
  writeJsonlAtomic(file, [{ id: 1 }]);
  assert.equal(statSync(file).mode & 0o777, 0o640);
});

test('a store that could not read its file at startup never replaces it', () => {
  const path = join(dir, 'e.jsonl');
  mkdirSync(path); // reading a directory fails, whoever runs the tests
  const accounts = new AccountStore({ filePath: path });
  const alerts = new AlertStore({ filePath: path });
  assert.match(accounts.lastPersistError, /EISDIR/);
  assert.match(alerts.lastPersistError, /EISDIR/);

  rmSync(path, { recursive: true });
  writeFileSync(path, '{"id":"real","email":"real@example.com"}\n');
  accounts.create({ email: 'new@example.com', passwordHash: 'h' });
  alerts.create({ type: 'flights', owner: 'user:1' });
  assert.equal(readFileSync(path, 'utf8'), '{"id":"real","email":"real@example.com"}\n');
  assert.match(accounts.lastPersistError, /EISDIR/, 'the failure stays visible');
});

test('a failed write is recorded and the change still applies in memory', () => {
  const filePath = join(dir, 'missing', 'f.jsonl');
  const accounts = new AccountStore({ filePath });
  accounts.create({ email: 'a@example.com', passwordHash: 'h' });
  const orders = new OrderStore({ filePath });
  orders.create({ owner: 'user:1' });
  const ledger = new LoyaltyLedger({ filePath });
  ledger.record({ owner: '1', type: 'earn', points: 1, balanceAfter: 1 });
  for (const store of [accounts, orders, ledger]) {
    assert.match(store.lastPersistError, /ENOENT/);
    assert.equal(store.count(), 1);
  }
});
