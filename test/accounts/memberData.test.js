import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createStorage } from '../../src/data/storage.js';
import { AccountService } from '../../src/accounts/accountService.js';
import { DELETED_OWNER, MemberData } from '../../src/accounts/memberData.js';
import { createSessionManager } from '../../src/accounts/sessions.js';
import { AuditLog } from '../../src/observability/auditLog.js';
import { TravelEngine } from '../../src/engine/travelEngine.js';
import { createScratchDatabase, databaseUrl, skipWithoutDatabase } from '../helpers/testDatabase.js';

const PASSWORD = 'correct-horse';
const isoIn = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const stay = { checkin: isoIn(30), checkout: isoIn(33) };

async function setup({ databaseUrl: url = null, ...over } = {}) {
  const storage = await createStorage({ databaseUrl: url });
  const engine = new TravelEngine({ alertStore: storage.watches });
  const auditLog = new AuditLog();
  const accountService = new AccountService({ store: storage.accounts, sessions: createSessionManager({ secret: 'member-data-secret' }) });
  const memberData = new MemberData({ accountService, storage, auditLog, retentionDays: 10, ...over });
  const join = async (email) => {
    const { token } = await accountService.signup({ email, password: PASSWORD });
    const { user } = await accountService.identify(token);
    const owner = `user:${user.id}`;
    const order = (fields) => storage.orders.create({ owner, type: 'hotels', status: 'confirmed', providerRef: 'r', live: false, passengers: [{ givenName: 'Ada', familyName: 'Lovelace' }], contact: { email }, price: { total: 100, currency: 'USD' }, ...fields });
    await storage.ledger.record({ owner: user.id, type: 'earn', points: 100, balanceAfter: 100 });
    await storage.idempotency.begin(`key-${user.id}`, 'f', owner);
    await engine.createAlert('hotels', { city: 'Lisbon', ...stay, threshold: 90 }, { principal: owner });
    auditLog.record({ actor: user.id, action: 'account.signup' });
    auditLog.record({ actor: owner, action: 'order.create' });
    return { user, token, owner, order };
  };
  return { storage, engine, accountService, memberData, join };
}

test('the export holds everything about the member, nothing about others, and no password hash', async () => {
  const { memberData, join } = await setup();
  const ada = await join('ada@example.com');
  await ada.order();
  const bob = await join('bob@example.com');
  await bob.order();
  const copy = await memberData.export(ada.user);
  assert.equal(copy.profile.email, 'ada@example.com');
  assert.deepEqual(copy.orders.map((order) => order.contact.email), ['ada@example.com']);
  assert.equal(copy.loyalty.transactions.length, 1);
  assert.equal(copy.priceWatches[0].query.city, 'Lisbon');
  assert.equal(copy.activity.length, 2);
  assert.doesNotMatch(JSON.stringify(copy), /bob@|scrypt|passwordHash/);
});

const kinds = [['memory', async () => ({ url: null, async drop() {} })]];
if (databaseUrl) kinds.push(['postgres', createScratchDatabase]);
for (const [kind, open] of kinds) {
  test(`deleting an account removes the member and keeps only the bare record of a real booking (${kind})`, async () => {
    const database = await open();
    const { storage, engine, accountService, memberData, join } = await setup({ databaseUrl: database.url });
    const ada = await join('ada@example.com');
    await ada.order();
    const real = await ada.order({ live: true, total: 102 });
    const bob = await join('bob@example.com');
    await bob.order();

    await assert.rejects(() => memberData.delete(ada.user, 'wrong-password'), (err) => err.statusCode === 403);
    assert.deepEqual(await memberData.delete(ada.user, PASSWORD), { deleted: true, bookingsKept: 1 });

    assert.equal(await accountService.identify(ada.token), null, 'the session ends with the account');
    assert.deepEqual(await storage.orders.list(ada.owner), []);
    assert.deepEqual(await storage.ledger.list(ada.user.id), []);
    assert.equal((await storage.idempotency.begin(`key-${ada.user.id}`, 'f')).state, 'new');
    assert.equal((await engine.listAlerts({ principal: ada.owner })).count, 0);
    assert.equal((await storage.watches.activeWatches()).length, 1, "only the other member's watch is left");
    const kept = await storage.orders.get(real.id);
    assert.equal(kept.owner, DELETED_OWNER);
    assert.equal(kept.total, 102);
    assert.equal(kept.providerRef, 'r');
    assert.doesNotMatch(JSON.stringify(kept), /Ada|Lovelace|example\.com/);

    assert.equal((await storage.orders.list(bob.owner)).length, 1);
    assert.equal((await engine.listAlerts({ principal: bob.owner })).count, 1);
    await storage.close();
    await database.drop();
  });
}

// For members who come back with a restored backup.
test('scripts/deleteMember.sql leaves what a deletion in the app leaves', { skip: skipWithoutDatabase }, async () => {
  const sql = readFileSync(new URL('../../scripts/deleteMember.sql', import.meta.url), 'utf8');
  const leftAfter = async (remove) => {
    const database = await createScratchDatabase();
    const { storage, memberData, join } = await setup({ databaseUrl: database.url });
    const ada = await join('ada@example.com');
    await ada.order();
    await ada.order({ live: true, total: 102 });
    const bob = await join('bob@example.com');
    await bob.order({ live: true });
    await remove({ ada, memberData, database });
    const names = [[ada.user.id, 'ADA'], [bob.user.id, 'BOB']];
    const left = {};
    const { rows: tables } = await database.query("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = '$schema' AND table_name <> 'schema_migrations' ORDER BY 1");
    for (const { name } of tables) {
      const { rows } = await database.query(`SELECT * FROM $schema.${name}`);
      left[name] = rows.map((row) => {
        let text = JSON.stringify(row).replace(/"\w*(At|_at|_hash|Hash)":("[^"]*"|\d+|null)/g, '"-":0');
        for (const [id, label] of names) text = text.replaceAll(id, label);
        return text.replace(/^\{"id":"[^"]*"/, '{"id":"-"').replace(/"id":"[0-9a-f-]{36}"/g, '"id":"-"');
      }).sort();
    }
    await storage.close();
    await database.drop();
    return left;
  };
  const byApp = await leftAfter(({ ada, memberData }) => memberData.delete(ada.user, PASSWORD));
  const byScript = await leftAfter(async ({ ada, database }) => {
    // psql puts the quoted id in place of :'member'.
    const run = () => database.query(`SET search_path TO $schema; ${sql.replaceAll(":'member'", `'${ada.user.id}'`)}`);
    await run();
    await run(); // twice does no harm
  });
  assert.deepEqual(byScript, byApp);
  assert.deepEqual(Object.fromEntries(Object.entries(byApp).map(([table, rows]) => [table, rows.length])), { accounts: 1, idempotency_keys: 1, loyalty_ledger: 1, orders: 2, price_watches: 1 });
  assert.doesNotMatch(JSON.stringify(byScript), /ADA|ada@/);
});

test('kept bookings go once their time is up', async () => {
  let now = Date.now();
  const { storage, memberData, join } = await setup({ now: () => now });
  const { user, order } = await join('ada@example.com');
  await order({ live: true });
  await memberData.delete(user, PASSWORD);
  assert.equal(await memberData.purge(), 0);
  now += 11 * 86400000;
  assert.equal(await memberData.purge(), 1);
  assert.equal((await storage.orders.list(DELETED_OWNER)).length, 0);
});

test('an account is not deleted while a real booking is unsettled or payments could go on', async () => {
  for (const status of ['pending', 'cancel_pending']) {
    const { storage, memberData, join } = await setup();
    const { user, order } = await join('ada@example.com');
    await order({ live: true, status });
    await assert.rejects(() => memberData.delete(user, PASSWORD), (err) => err.statusCode === 409);
    assert.ok(await storage.accounts.get(user.id));
  }

  const paying = async (billingService) => {
    const { storage, memberData, join } = await setup({ billingService });
    const { user } = await join('ada@example.com');
    const member = await storage.accounts.update(user.id, { subscriptionId: 'sub_1', stripeCustomerId: 'cus_1' });
    const outcome = await memberData.delete(member, PASSWORD).catch((err) => err);
    return { outcome, exists: Boolean(await storage.accounts.get(user.id)) };
  };
  const down = await paying({ cancel: async () => { throw new Error('stripe is down'); } });
  assert.match(down.outcome.message, /nothing was deleted/);
  assert.equal(down.outcome.expose, true);
  assert.equal(down.exists, true);
  const off = await paying(null);
  assert.equal(off.outcome.statusCode, 503);
  assert.equal(off.exists, true);

  const cancelled = [];
  assert.equal((await paying({ cancel: async (user) => { cancelled.push(user.id); } })).exists, false);
  assert.equal(cancelled.length, 1);
  assert.equal((await paying({ cancel: async () => { throw Object.assign(new Error('none'), { statusCode: 400 }); } })).exists, false);
});
