import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScratchDatabase, skipWithoutDatabase } from './helpers/testDatabase.js';
import { productionEnv, startServer } from './helpers/serverProcess.js';
import { smokeServer } from '../scripts/smokeServer.js';

const credentials = { email: 'keeper@example.com', password: 'correct-horse' };
const isoIn = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const post = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

// Signs up, saves a watch, restarts the server, and expects the session, the
// password, and the watch to still be there.
async function assertMembersSurviveRestart(env, kind) {
  const first = await startServer({ ...productionEnv, ...env });
  const signup = await post(`${first.base}/v1/auth/signup`, credentials);
  assert.equal(signup.status, 201, first.output());
  const cookie = signup.headers.get('set-cookie').split(';')[0];
  const ready = await (await fetch(`${first.base}/ready`)).json();
  assert.deepEqual(ready.data.storage, { kind, ok: true });
  const watch = await (await post(`${first.base}/v1/alerts`, { type: 'hotels', city: 'Lisbon', checkin: isoIn(30), checkout: isoIn(33), threshold: 90 }, { cookie })).json();
  assert.equal(watch.data.threshold, 90, JSON.stringify(watch));
  assert.equal(await first.stop(), 0, 'SIGTERM closes the storage and exits cleanly');

  const second = await startServer({ ...productionEnv, ...env });
  try {
    assert.equal((await fetch(`${second.base}/v1/me`, { headers: { cookie } })).status, 200);
    assert.equal((await post(`${second.base}/v1/auth/login`, credentials)).status, 200);
    assert.deepEqual((await (await fetch(`${second.base}/v1/alerts`, { headers: { cookie } })).json()).data.alerts, [watch.data]);
  } finally {
    await second.stop();
  }
}

test('with DATABASE_URL set, members and their watches survive a restart', { skip: skipWithoutDatabase }, async () => {
  const database = await createScratchDatabase();
  await assertMembersSurviveRestart({ DATABASE_URL: database.url }, 'postgres');
  await database.drop();
});

test('with store files set, members and their watches survive a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'server-'));
  const file = (name) => join(dir, name);
  await assertMembersSurviveRestart({ ACCOUNTS_FILE: file('a.jsonl'), ORDERS_FILE: file('o.jsonl'), LOYALTY_FILE: file('l.jsonl'), IDEMPOTENCY_FILE: file('i.jsonl'), ALERTS_FILE: file('w.jsonl') }, 'file');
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

test('a browser that signed in before is not locked out by guesses made elsewhere', async () => {
  const server = await startServer({ LOGIN_FAILURE_LIMIT: '1', COOKIE_SECURE: 'true' });
  try {
    const signup = await post(`${server.base}/v1/auth/signup`, credentials);
    const [session, device] = signup.headers.getSetCookie();
    assert.match(session, /^tc_session=/);
    assert.match(device, /^tc_device=[^;]+; HttpOnly; SameSite=Lax; Path=\/v1\/auth; Max-Age=31536000; Secure$/);
    const login = async (password, cookie = '') => post(`${server.base}/v1/auth/login`, { ...credentials, password }, { cookie });
    const known = device.split(';')[0];
    assert.equal((await login('wrong-password')).status, 401);
    assert.equal((await login(credentials.password)).status, 429);
    assert.equal((await login(credentials.password, known)).status, 200);

    // Signing out keeps the cookie, deleting the account removes it.
    const cookie = `${session.split(';')[0]}; ${known}`;
    const fresh = (await login(credentials.password, cookie)).headers.getSetCookie()[0].split(';')[0];
    const deleted = await post(`${server.base}/v1/me/delete`, { password: credentials.password }, { cookie: fresh });
    assert.equal(deleted.status, 200);
    assert.match(deleted.headers.getSetCookie()[1], /^tc_device=;.*Path=\/v1\/auth; Max-Age=0/);
  } finally {
    await server.stop();
  }
});

test('the daily limit for new accounts reaches the sign-up route', async () => {
  const server = await startServer({ SIGNUPS_PER_ADDRESS_PER_DAY: '1' });
  try {
    assert.equal((await post(`${server.base}/v1/auth/signup`, credentials)).status, 201);
    assert.equal((await post(`${server.base}/v1/auth/signup`, { ...credentials, email: 'second@example.com' })).status, 429);
  } finally {
    await server.stop();
  }
});

test('development starts in memory with a warning, and survives malformed requests', async () => {
  const server = await startServer();
  try {
    assert.match(server.output(), /in memory only/);
    await smokeServer(server.base);
  } finally {
    assert.equal(await server.stop(), 0);
  }
});

test('production serves its pages and public routes, and survives malformed requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'server-'));
  const file = (name) => join(dir, name);
  const server = await startServer({ ...productionEnv, ACCOUNTS_FILE: file('a.jsonl'), ORDERS_FILE: file('o.jsonl'), LOYALTY_FILE: file('l.jsonl'), IDEMPOTENCY_FILE: file('i.jsonl'), ALERTS_FILE: file('w.jsonl') });
  try {
    await smokeServer(server.base);
  } finally {
    assert.equal(await server.stop(), 0);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('production refuses a demo booking and never offers one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'server-'));
  const file = (name) => join(dir, name);
  const server = await startServer({ ...productionEnv, ACCOUNTS_FILE: file('a.jsonl'), ORDERS_FILE: file('o.jsonl'), LOYALTY_FILE: file('l.jsonl'), IDEMPOTENCY_FILE: file('i.jsonl'), ALERTS_FILE: file('w.jsonl') });
  try {
    const signup = await post(`${server.base}/v1/auth/signup`, credentials);
    const cookie = signup.headers.get('set-cookie').split(';')[0];
    const day = (ahead) => new Date(Date.now() + ahead * 86400000).toISOString().slice(0, 10);
    const search = await (await fetch(`${server.base}/v1/hotels/search?city=Lisbon&checkin=${day(30)}&checkout=${day(33)}`)).json();
    const [offer] = search.data.offers;
    assert.equal(offer.booking, null);

    const res = await post(`${server.base}/v1/orders`, { type: 'hotels', offer, passengers: [{ givenName: 'Ada', familyName: 'Lovelace' }], contact: { email: 'ada@example.com' } }, { cookie });
    assert.equal(res.status, 503);
    assert.match((await res.json()).error.message, /Nothing was booked or charged/);
    const orders = await (await fetch(`${server.base}/v1/orders`, { headers: { cookie } })).json();
    assert.equal(orders.data.count, 0);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sign-in guesses against one account are limited even from many addresses', async () => {
  // Trusting a proxy hop with no proxy in front is the misconfiguration that
  // lets a caller choose its own address.
  const server = await startServer({ TRUST_PROXY_HOPS: '1', LOGIN_FAILURE_LIMIT: '3' });
  try {
    const statuses = [];
    let last;
    for (let i = 0; i < 5; i += 1) {
      last = await post(`${server.base}/v1/auth/login`, { ...credentials, password: 'wrong-password' }, { 'x-forwarded-for': `203.0.113.${i}` });
      statuses.push(last.status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
    assert.equal(last.headers.get('retry-after'), '60');
  } finally {
    await server.stop();
  }
});

test('a push key pair that could never work stops the start with a reason', async () => {
  const server = await startServer({ VAPID_PUBLIC_KEY: 'not-a-key', VAPID_PRIVATE_KEY: 'x', VAPID_SUBJECT: 'mailto:ops@example.com' });
  assert.equal(await server.exited, 1);
  assert.match(server.output(), /Startup blocked.*VAPID_PUBLIC_KEY/);
});

test('production starts without the concierge, and says why, until Open-Meteo is licensed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'server-'));
  const file = (name) => join(dir, name);
  const env = { ...productionEnv, CONCIERGE_ENABLED: 'true', ACCOUNTS_FILE: file('a.jsonl'), ORDERS_FILE: file('o.jsonl'), LOYALTY_FILE: file('l.jsonl'), IDEMPOTENCY_FILE: file('i.jsonl'), ALERTS_FILE: file('w.jsonl') };
  const server = await startServer(env);
  try {
    assert.equal((await fetch(`${server.base}/v1/concierge`)).status, 404);
    assert.match(server.output(), /concierge is off: Open-Meteo needs a commercial plan/);
  } finally {
    await server.stop();
  }
  const licensed = await startServer({ ...env, OPEN_METEO_API_KEY: 'example-key' });
  try {
    assert.equal((await fetch(`${licensed.base}/v1/concierge`)).status, 400); // on, and asking for a city
  } finally {
    await licensed.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('production refuses to sell a membership even with live Stripe keys, and says so in the log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'server-'));
  const file = (name) => join(dir, name);
  const server = await startServer({
    ...productionEnv, ACCOUNTS_FILE: file('a.jsonl'), ORDERS_FILE: file('o.jsonl'), LOYALTY_FILE: file('l.jsonl'), IDEMPOTENCY_FILE: file('i.jsonl'), ALERTS_FILE: file('w.jsonl'),
    STRIPE_SECRET_KEY: 'sk_live_example', STRIPE_WEBHOOK_SECRET: 'whsec_example', STRIPE_PRICE_SILVER: 'price_s', STRIPE_PRICE_GOLD: 'price_g', APP_URL: 'https://club.example'
  });
  try {
    assert.match(server.output(), /paid memberships stay off/);
    const signup = await post(`${server.base}/v1/auth/signup`, credentials);
    const cookie = signup.headers.get('set-cookie').split(';')[0];
    const { data } = await (await fetch(`${server.base}/v1/billing`, { headers: { cookie } })).json();
    assert.deepEqual([data.mode, data.plans], [null, []]);
    const res = await post(`${server.base}/v1/billing/subscribe`, { tier: 'gold' }, { cookie });
    assert.equal(res.status, 503);
    assert.match((await res.json()).error.message, /Nothing was charged/);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a member can download and delete their data; privacy and terms are public', async () => {
  const server = await startServer({ CONTACT_EMAIL: 'help@example.com' });
  try {
    const cookie = (await post(`${server.base}/v1/auth/signup`, credentials)).headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(`${server.base}/v1/me/export`)).status, 401);
    const exported = await fetch(`${server.base}/v1/me/export`, { headers: { cookie } });
    assert.match(exported.headers.get('content-disposition'), /attachment/);
    assert.equal((await exported.json()).data.profile.email, credentials.email);

    assert.equal((await post(`${server.base}/v1/me/delete`, credentials)).status, 401);
    assert.equal((await post(`${server.base}/v1/me/delete`, { password: 'wrong-password' }, { cookie })).status, 403);
    const deleted = await post(`${server.base}/v1/me/delete`, credentials, { cookie });
    assert.deepEqual((await deleted.json()).data, { deleted: true, bookingsKept: 0 });
    assert.match(deleted.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await fetch(`${server.base}/v1/me`, { headers: { cookie } })).status, 401);
    assert.equal((await post(`${server.base}/v1/auth/login`, credentials)).status, 401);

    const reset = await post(`${server.base}/v1/auth/reset-request`, credentials);
    assert.equal(reset.status, 503);
    assert.match((await reset.json()).error.message, /does not send email\. Please write to help@example\.com/);
    assert.equal((await post(`${server.base}/v1/auth/reset`, { token: 'x', password: 'new-password' })).status, 400);

    for (const path of ['/privacy', '/terms']) {
      const page = await fetch(`${server.base}${path}`);
      assert.match(page.headers.get('content-type'), /text\/html/);
      const html = await page.text();
      assert.match(html, /mailto:help@example\.com/);
      assert.doesNotMatch(html, /\{\{/);
    }
  } finally {
    await server.stop();
  }
});
