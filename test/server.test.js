import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScratchDatabase, skipWithoutDatabase } from './helpers/testDatabase.js';
import { productionEnv, startServer } from './helpers/serverProcess.js';

const credentials = { email: 'keeper@example.com', password: 'correct-horse' };
const post = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

// Signs up, restarts the server, and expects both the session and the password
// to still work.
async function assertMembersSurviveRestart(env, kind) {
  const first = await startServer({ ...productionEnv, ...env });
  const signup = await post(`${first.base}/v1/auth/signup`, credentials);
  assert.equal(signup.status, 201, first.output());
  const cookie = signup.headers.get('set-cookie').split(';')[0];
  const ready = await (await fetch(`${first.base}/ready`)).json();
  assert.deepEqual(ready.data.storage, { kind, ok: true });
  assert.equal(await first.stop(), 0, 'SIGTERM closes the storage and exits cleanly');

  const second = await startServer({ ...productionEnv, ...env });
  try {
    assert.equal((await fetch(`${second.base}/v1/me`, { headers: { cookie } })).status, 200);
    assert.equal((await post(`${second.base}/v1/auth/login`, credentials)).status, 200);
  } finally {
    await second.stop();
  }
}

test('with DATABASE_URL set, members survive a restart', { skip: skipWithoutDatabase }, async () => {
  const database = await createScratchDatabase();
  await assertMembersSurviveRestart({ DATABASE_URL: database.url }, 'postgres');
  await database.drop();
});

test('with store files set, members survive a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'server-'));
  const file = (name) => join(dir, name);
  await assertMembersSurviveRestart({ ACCOUNTS_FILE: file('a.jsonl'), ORDERS_FILE: file('o.jsonl'), LOYALTY_FILE: file('l.jsonl') }, 'file');
  rmSync(dir, { recursive: true, force: true });
});

test('production refuses to start without durable storage, or with a database it cannot reach', async () => {
  const none = await startServer(productionEnv);
  assert.equal(await none.exited, 1);
  assert.match(none.output(), /DATABASE_URL must be set in production/);

  const unreachable = await startServer({ ...productionEnv, DATABASE_URL: 'postgres://travel:not-logged@127.0.0.1:1/travel' });
  assert.equal(await unreachable.exited, 1);
  assert.match(unreachable.output(), /The database could not be prepared/);
  assert.doesNotMatch(unreachable.output(), /not-logged/);
});

test('development starts in memory with a warning, and survives a malformed request', async () => {
  const server = await startServer();
  assert.match(server.output(), /in memory only/);
  await new Promise((resolve) => {
    const socket = connect(new URL(server.base).port, '127.0.0.1', () => socket.end('GET // HTTP/1.1\r\nHost: a b\r\n\r\n'));
    socket.on('close', resolve).resume();
  });
  assert.equal((await fetch(`${server.base}/health`)).status, 200);
  assert.equal(await server.stop(), 0);
});
