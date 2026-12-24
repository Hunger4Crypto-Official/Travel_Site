// One contract, run against both kinds of storage. A store method that behaves
// differently in memory and in Postgres is a bug that only production would see.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorage } from '../../src/data/storage.js';
import { MIGRATIONS } from '../../src/data/migrations.js';
import { AccountService } from '../../src/accounts/accountService.js';
import { BillingService } from '../../src/billing/billingService.js';
import { BookingService } from '../../src/booking/bookingService.js';
import { LoyaltyService } from '../../src/loyalty/loyaltyService.js';
import { createSessionManager } from '../../src/accounts/sessions.js';
import { createStripeGateway } from '../../src/billing/paymentGateway.js';
import { createDuffelAdapter } from '../../src/booking/duffelAdapter.js';
import { fakeStripe } from '../helpers/fakeStripe.js';
import { createScratchDatabase, skipWithoutDatabase } from '../helpers/testDatabase.js';

const watchLimits = { alertsMaxEntries: 5, alertsMaxPerOwner: 2 };
const memoryConfig = { databaseUrl: null, ...watchLimits };
const DAY_MS = 86400000;
let emails = 0;
const email = () => `member${(emails += 1)}@example.com`;
const tick = () => new Promise((resolve) => setTimeout(resolve, 2)); // distinct createdAt values

function contract(name, open, options = {}) {
  describe(`${name} storage`, options, () => {
    let storage;
    let release;
    before(async () => { ({ storage, release } = await open()); });
    after(() => release());

    test('accounts: create, look up, update, and refuse a duplicate email', async () => {
      const address = email();
      const user = await storage.accounts.create({ email: address, passwordHash: 'h' });
      assert.deepEqual(user, {
        id: user.id, email: address, passwordHash: 'h', tier: 'free', role: 'member',
        loyaltyPoints: 0, tokenGeneration: 0, stripeCustomerId: null, subscriptionId: null,
        subscriptionStatus: null, subscriptionTier: null, subscriptionPeriodEnd: null,
        createdAt: user.createdAt, updatedAt: user.createdAt
      });
      assert.equal(typeof user.createdAt, 'number');
      assert.deepEqual(await storage.accounts.get(user.id), user);
      assert.deepEqual(await storage.accounts.findByEmail(address), user);
      assert.equal(await storage.accounts.get('missing'), null);
      assert.equal(await storage.accounts.findByEmail('missing@example.com'), null);
      await assert.rejects(async () => storage.accounts.create({ email: address, passwordHash: 'h' }), (err) => err.statusCode === 409);

      const updated = await storage.accounts.update(user.id, { tier: 'gold', email: 'other@example.com', id: 'x' });
      assert.equal(updated.tier, 'gold');
      assert.equal(updated.email, address, 'email and id never change');
      assert.equal(updated.id, user.id);
      assert.equal(await storage.accounts.update('missing', { tier: 'gold' }), null);
      assert.ok(await storage.accounts.count() >= 1);
    });

    test('accounts: a member is found by subscription id, with a numeric period end', async () => {
      const user = await storage.accounts.create({ email: email(), passwordHash: 'h' });
      await storage.accounts.update(user.id, { subscriptionId: `sub_${user.id}`, subscriptionPeriodEnd: 1893456000000 });
      const found = await storage.accounts.findBySubscription(`sub_${user.id}`);
      assert.equal(found.id, user.id);
      assert.equal(found.subscriptionPeriodEnd, 1893456000000);
      assert.equal(await storage.accounts.findBySubscription('sub_missing'), null);
    });

    test('accounts: points are never spent twice, and a claw-back can leave a debt', async () => {
      const user = await storage.accounts.create({ email: email(), passwordHash: 'h' });
      await Promise.all(Array.from({ length: 10 }, async () => storage.accounts.addPoints(user.id, 10)));
      assert.equal((await storage.accounts.get(user.id)).loyaltyPoints, 100);

      const spends = await Promise.all(Array.from({ length: 5 }, async () => storage.accounts.spendPoints(user.id, 60)));
      assert.equal(spends.filter(Boolean).length, 1, 'only one of five overlapping spends is covered');
      assert.equal((await storage.accounts.get(user.id)).loyaltyPoints, 40);
      assert.equal((await storage.accounts.addPoints(user.id, -999)).loyaltyPoints, 40 - 999);
      assert.equal(await storage.accounts.addPoints('missing', 1), null);
      assert.equal(await storage.accounts.spendPoints('missing', 1), null);
    });

    test('orders: create, list newest first by owner, and update conditionally', async () => {
      const owner = `user:${email()}`;
      const first = await storage.orders.create({ owner, type: 'flights', status: 'pending', price: { total: 12.5 }, note: null });
      assert.deepEqual(first, { id: first.id, owner, type: 'flights', status: 'pending', price: { total: 12.5 }, note: null, createdAt: first.createdAt, updatedAt: first.createdAt });
      assert.equal(typeof first.createdAt, 'number');
      await tick();
      const second = await storage.orders.create({ owner, type: 'hotels', status: 'confirmed' });
      assert.deepEqual((await storage.orders.list(owner)).map((order) => order.id), [second.id, first.id]);
      assert.deepEqual(await storage.orders.list('user:nobody'), []);
      assert.deepEqual(await storage.orders.get(first.id), first);
      assert.equal(await storage.orders.get('missing'), null);

      const updated = await storage.orders.update(first.id, { status: 'confirmed', confirmation: 'ABC' }, { ifStatus: 'pending' });
      assert.equal(updated.status, 'confirmed');
      assert.equal(updated.confirmation, 'ABC');
      assert.equal(updated.createdAt, first.createdAt);
      assert.equal(await storage.orders.update(first.id, { status: 'failed' }, { ifStatus: 'pending' }), null);
      assert.equal((await storage.orders.update(first.id, { note: 'kept status' })).status, 'confirmed');
      assert.equal(await storage.orders.update('missing', { note: 1 }), null);
      assert.ok(await storage.orders.count() >= 2);
    });

    test('ledger: record and list newest first by owner', async () => {
      const owner = email();
      const earn = await storage.ledger.record({ owner, type: 'earn', points: 5, reason: 'Booking o1', orderId: 'o1', balanceAfter: 5 });
      assert.deepEqual(earn, { id: earn.id, owner, type: 'earn', points: 5, reason: 'Booking o1', orderId: 'o1', balanceAfter: 5, createdAt: earn.createdAt });
      assert.equal(typeof earn.createdAt, 'number');
      await tick();
      const redeem = await storage.ledger.record({ owner, type: 'redeem', points: 5, balanceAfter: 0 });
      assert.equal(redeem.reason, null);
      assert.equal(redeem.orderId, null);
      assert.deepEqual((await storage.ledger.list(owner)).map((entry) => entry.id), [redeem.id, earn.id]);
      assert.ok(await storage.ledger.count() >= 2);
    });

    test('idempotency: one of many simultaneous requests wins, and the rest see its state', async () => {
      const { idempotency } = storage;
      const key = email();
      const claims = await Promise.all(Array.from({ length: 5 }, async () => idempotency.begin(key, 'f1')));
      assert.equal(claims.filter((claim) => claim.state === 'new').length, 1);
      const waiting = claims.find((claim) => claim.state === 'in_progress');
      assert.equal(waiting.fingerprint, 'f1');
      assert.equal(typeof waiting.createdAt, 'number');

      await idempotency.complete(key, 201, { data: { id: 'o1' } });
      await idempotency.release(key); // a finished request is never forgotten
      const { createdAt, ...replay } = await idempotency.begin(key, 'f2');
      assert.deepEqual(replay, { state: 'done', fingerprint: 'f1', statusCode: 201, body: { data: { id: 'o1' } } });
      assert.equal(createdAt, waiting.createdAt);

      const refused = email();
      await idempotency.begin(refused, 'f1');
      await idempotency.release(refused);
      assert.deepEqual(await idempotency.begin(refused, 'f1'), { state: 'new' });
    });

    test('watches: create, list newest first by owner, update, limit, and remove', async () => {
      const { watches } = storage;
      const owner = `user:${email()}`;
      const search = { type: 'hotels', query: { city: 'Lisbon' }, key: 'k', threshold: 90.5, currency: 'EUR', notifyUrl: 'https://a.example/x', pushEndpoint: 'https://b.example/y' };
      const first = await watches.create({ owner, ...search });
      assert.deepEqual(first, {
        id: first.id, owner, ...search, createdAt: first.createdAt, endsAt: first.createdAt + 90 * DAY_MS, active: true, lastPrice: null,
        lastPriceAt: null, triggered: false, lastTriggeredAt: null, lastCheckedAt: null
      });
      assert.equal(typeof first.createdAt, 'number');
      assert.deepEqual(await watches.get(first.id), first);
      assert.equal(await watches.get('missing'), null);
      await assert.rejects(async () => watches.create({ owner, type: 'cruises' }), (err) => err.statusCode === 400);
      await tick();
      const second = await watches.create({ owner, type: 'cars' });
      assert.deepEqual((await watches.list(owner)).map((watch) => watch.id), [second.id, first.id]);
      await assert.rejects(async () => watches.create({ owner, type: 'cars' }), (err) => err.statusCode === 409 && /up to 2 watches/.test(err.message));

      assert.deepEqual(await watches.update(first.id, { lastPrice: 80, triggered: true }), { ...first, lastPrice: 80, triggered: true });
      assert.equal(await watches.update('missing', { active: false }), null);
      await watches.update(second.id, { active: false });
      const active = (await watches.activeWatches()).map((watch) => watch.id);
      assert.ok(active.includes(first.id) && !active.includes(second.id));

      // The ended watch no longer counts, so four more fill the store.
      const others = [1, 2, 3, 4].map(() => `user:${email()}`);
      for (const other of others) await watches.create({ owner: other, type: 'cars' });
      await assert.rejects(async () => watches.create({ owner: 'user:late', type: 'cars' }), (err) => err.statusCode === 503 && err.expose);

      assert.equal(await watches.remove(first.id, others[0]), false, 'only the owner can remove a watch');
      assert.equal(await watches.remove(first.id, owner), true);
      assert.equal(await watches.removeOwner(owner), 1);
      assert.equal(await watches.removeOwner(owner), 0);
      assert.equal((await watches.list(others[0])).length, 1);
      for (const other of others) await watches.removeOwner(other);
    });

    test('watches: ended ones do not count towards the limits and are deleted after four weeks', async () => {
      const { watches } = storage;
      const owners = Array.from({ length: 3 }, () => `user:${email()}`);
      const create = async (owner, query) => watches.create({ owner, type: 'cars', query });
      const dated = await create(owners[0], { city: 'Rome', date: new Date(Date.now() + 30 * DAY_MS).toISOString().slice(0, 10) });
      assert.equal(dated.endsAt, Date.parse(dated.query.date) + DAY_MS);
      const all = [dated];
      for (const owner of [owners[0], owners[1], owners[1], owners[2]]) all.push(await create(owner));
      await assert.rejects(async () => create(owners[0]), (err) => err.statusCode === 409);
      await assert.rejects(async () => create(`user:${email()}`), (err) => err.statusCode === 503);

      // One way to end is that its time is up, the other that its search is refused.
      await watches.update(all[0].id, { endsAt: Date.now() - 1 });
      await watches.update(all[1].id, { active: false });
      assert.ok(!(await watches.activeWatches()).some((watch) => watch.owner === owners[0]));
      const next = [await create(owners[0]), await create(owners[0])];
      assert.equal((await watches.list(owners[0])).length, 4);
      await assert.rejects(async () => create(owners[0]), (err) => err.statusCode === 409);
      await assert.rejects(async () => create(`user:${email()}`), (err) => err.statusCode === 503);

      assert.equal(await watches.removeEnded(), 0);
      await watches.update(all[0].id, { endsAt: Date.now() - 28 * DAY_MS - 1 });
      assert.equal(await watches.removeEnded(), 1);
      assert.equal(await watches.get(all[0].id), null);
      // Saving a watch cleans up as well, where no sweep runs.
      await watches.update(all[1].id, { endsAt: Date.now() - 28 * DAY_MS - 1 });
      await watches.remove(next[0].id, owners[0]);
      await create(owners[0]);
      assert.equal(await watches.get(all[1].id), null);
      for (const owner of owners) await watches.removeOwner(owner);
    });

    test('one member can be removed from every store without touching another', async () => {
      const { accounts, orders, ledger, idempotency } = storage;
      const address = email();
      const user = await accounts.create({ email: address, passwordHash: 'h' });
      assert.equal(await accounts.remove(user.id), true);
      assert.equal(await accounts.remove(user.id), false);
      assert.equal(await accounts.findByEmail(address), null);
      assert.notEqual((await accounts.create({ email: address, passwordHash: 'h' })).id, user.id, 'the address is free again');

      const owner = `user:${email()}`;
      const keep = `kept-${email()}`;
      const first = await orders.create({ owner, type: 'flights', status: 'confirmed', live: true, passengers: [{ givenName: 'Ada' }], contact: { email: address } });
      const second = await orders.create({ owner, type: 'hotels', status: 'confirmed' });
      const detached = await orders.detach(first.id, keep);
      assert.deepEqual([detached.owner, detached.passengers, detached.contact, detached.live], [keep, [], null, true]);
      assert.deepEqual((await orders.list(owner)).map((order) => order.id), [second.id]);
      assert.equal(await orders.remove(second.id), true);
      assert.equal(await orders.remove(second.id), false);
      assert.equal(await orders.removeOlderThan(keep, first.createdAt), 0);
      assert.equal(await orders.removeOlderThan(keep, first.createdAt + 1), 1);
      assert.equal(await orders.get(first.id), null);

      await ledger.record({ owner, type: 'earn', points: 5, balanceAfter: 5 });
      const other = await ledger.record({ owner: keep, type: 'earn', points: 5, balanceAfter: 5 });
      assert.equal(await ledger.removeOwner(owner), 1);
      assert.equal(await ledger.removeOwner(owner), 0);
      assert.equal((await ledger.list(keep))[0].id, other.id);

      const [mine, theirs] = [email(), email()];
      await idempotency.begin(mine, 'f', owner);
      await idempotency.begin(theirs, 'f', keep);
      assert.equal(await idempotency.removeOwner(owner), 1);
      assert.equal(await idempotency.removeOwner(owner), 0);
      assert.equal((await idempotency.begin(theirs, 'f', keep)).state, 'in_progress');
      assert.equal((await idempotency.begin(mine, 'f', owner)).state, 'new');
    });

    test('the services work end to end: book, earn, subscribe, webhook, cancel', async () => {
      const { accounts, orders, ledger, transaction } = storage;
      const accountService = new AccountService({ store: accounts, sessions: createSessionManager({ secret: 'contract-secret' }) });
      const loyalty = new LoyaltyService({ ledger, accountStore: accounts, transaction });
      const booking = new BookingService({ store: orders, transaction, loyalty, adapters: [createDuffelAdapter()] });
      const billing = new BillingService({ store: accounts, gateway: createStripeGateway() });

      const { token } = await accountService.signup({ email: email(), password: 'correct-horse' });
      const { user } = await accountService.identify(token);
      const context = { principal: `user:${user.id}`, tier: 'free' };
      const request = {
        type: 'flights', offer: { id: 'off_1', price: { total: 200, currency: 'USD' } },
        passengers: [{ givenName: 'Ada', familyName: 'Lovelace' }], contact: { email: 'ada@example.com' }
      };
      const order = await booking.createOrder(request, context);
      assert.equal(order.status, 'confirmed');
      assert.equal(order.loyaltyEarned, 200);
      assert.deepEqual(order.history.map((entry) => entry.status), ['pending', 'confirmed']);
      assert.deepEqual(await booking.getOrder(order.id, context), order);

      await billing.subscribe(user, 'gold');
      const { subscriptionId } = await accounts.get(user.id);
      const event = await billing.applyEvent({ type: 'customer.subscription.deleted', data: { object: { id: subscriptionId } } });
      assert.equal(event.action, 'downgraded');
      assert.equal((await accounts.get(user.id)).tier, 'free');

      await booking.createOrder(request, context); // +200, total 400
      const { quote } = await booking.quoteCancellation(order.id, context);
      const cancels = await Promise.allSettled([1, 2].map(() => booking.cancelOrder(order.id, context, { quote })));
      assert.ok(cancels.some((o) => o.value?.status === 'cancelled'));
      assert.ok(cancels.every((o) => o.value?.status === 'cancelled' || o.reason.statusCode === 409));
      assert.equal((await booking.getOrder(order.id, context)).status, 'cancelled');
      assert.equal((await accounts.get(user.id)).loyaltyPoints, 200, 'overlapping cancels claw the points back once');

      assert.equal((await loyalty.summary(user)).transactions.length, 3);
    });

    test('a paid membership: payment page, webhook, plan change, failed payment, cancel', async () => {
      const { accounts } = storage;
      const stripe = fakeStripe();
      const billing = new BillingService({
        store: accounts, gateway: createStripeGateway({ secretKey: 'sk_test_x', fetchJson: stripe.fetchJson }),
        priceIds: { silver: 'price_s', gold: 'price_g' }, webhookSecret: 'whsec_x', appUrl: 'http://localhost:3000'
      });
      const { id } = await accounts.create({ email: email(), passwordHash: 'h' });
      const me = () => accounts.get(id);
      // This storage is shared between tests, so the ids must not repeat.
      await accounts.update(id, { stripeCustomerId: `cus_${id}` });
      await billing.subscribe(await me(), 'silver');
      stripe.pay();
      stripe.subscriptions[0].id = `sub_${id}`;
      const notify = () => billing.applyEvent({ type: 'customer.subscription.updated', data: { object: { id: `sub_${id}` } } });
      assert.equal((await me()).tier, 'free');
      await notify();
      assert.equal((await me()).tier, 'silver');
      assert.equal((await me()).subscriptionPeriodEnd, 1_900_000_000_000);
      await billing.subscribe(await me(), 'gold');
      await notify();
      assert.equal((await me()).tier, 'gold');
      stripe.subscriptions[0].status = 'past_due';
      await notify();
      assert.equal((await me()).tier, 'free');
      await billing.cancel(await me());
      assert.equal(stripe.subscriptions[0].status, 'canceled');
      assert.equal((await me()).subscriptionId, null);
    });

    test('check reports healthy storage', async () => {
      assert.deepEqual(await storage.check(), { ok: true });
    });
  });
}

contract('in-memory', async () => {
  const storage = await createStorage(memoryConfig);
  return { storage, release: () => storage.close() };
});

contract('Postgres', async () => {
  const database = await createScratchDatabase();
  const storage = await createStorage({ databaseUrl: database.url, ...watchLimits });
  return { storage, release: async () => { await storage.close(); await database.drop(); } };
}, { skip: skipWithoutDatabase });

describe('Postgres only', { skip: skipWithoutDatabase }, () => {
  test('instances that start together migrate once, and later starts change nothing', async () => {
    const database = await createScratchDatabase();
    const messages = [];
    const logger = { info: (message) => messages.push(message), warn() {} };
    const storages = await Promise.all([1, 2, 3].map(() => createStorage({ databaseUrl: database.url }, { logger })));
    assert.deepEqual(messages, ['Database migrations applied'], 'exactly one instance applied them');
    const { rows } = await database.query('SELECT id FROM $schema.schema_migrations ORDER BY id');
    assert.deepEqual(rows.map((row) => row.id), MIGRATIONS.map((migration) => migration.id));
    await Promise.all(storages.map((storage) => storage.close()));
    await database.drop();
  });

  test('a database created before the migration table existed is adopted with its data', async () => {
    const database = await createScratchDatabase();
    await database.query(`SET search_path = $schema; ${MIGRATIONS[0].sql}`);
    await database.query("INSERT INTO $schema.accounts (id, email, created_at) VALUES ('old', 'old@example.com', 5)");
    const storage = await createStorage({ databaseUrl: database.url });
    assert.equal((await storage.accounts.get('old')).createdAt, 5);
    await storage.close();
    await database.drop();
  });

  test('a transaction that fails leaves nothing behind', async () => {
    const database = await createScratchDatabase();
    const storage = await createStorage({ databaseUrl: database.url });
    await assert.rejects(() => storage.transaction(async (tx) => {
      await tx.orders.create({ owner: 'user:1', type: 'flights', status: 'confirmed' });
      throw new Error('later step failed');
    }), /later step failed/);
    assert.equal(await storage.orders.count(), 0);
    await storage.close();
    assert.equal((await storage.check()).ok, false, 'a closed or unreachable database is reported');
    await database.drop();
  });

  test('an idempotency key is free again after a day', async () => {
    const database = await createScratchDatabase();
    const storage = await createStorage({ databaseUrl: database.url });
    await storage.idempotency.begin('k', 'f1');
    await database.query('UPDATE $schema.idempotency_keys SET created_at = created_at - 86400001');
    assert.deepEqual(await storage.idempotency.begin('k', 'f2'), { state: 'new' });
    await storage.close();
    await database.drop();
  });

  test('text Postgres cannot store is a 400, not a server error', async () => {
    const database = await createScratchDatabase();
    const storage = await createStorage({ databaseUrl: database.url });
    await assert.rejects(() => storage.orders.get('a\u0000b'), (err) => err.statusCode === 400);
    await assert.rejects(() => storage.orders.create({ owner: 'user:1', note: 'a\u0000b' }), (err) => err.statusCode === 400);
    await storage.close();
    await database.drop();
  });

  test('a dropped connection is logged and the next query reconnects', async () => {
    const database = await createScratchDatabase();
    const warnings = [];
    const storage = await createStorage({ databaseUrl: database.url }, { logger: { info() {}, warn: (message) => warnings.push(message) } });
    await storage.check();
    await database.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '$schema'");
    for (let i = 0; i < 100 && warnings.length === 0; i += 1) await tick();
    assert.ok(warnings.includes('Database connection lost'));
    assert.deepEqual(await storage.check(), { ok: true });
    await storage.close();
    await database.drop();
  });
});

describe('store files next to DATABASE_URL', { skip: skipWithoutDatabase }, () => {
  test('stop the start while the database has no members, and are named as ignored after that', async () => {
    const database = await createScratchDatabase();
    const dir = mkdtempSync(join(tmpdir(), 'storage-'));
    const path = (name) => join(dir, name);
    const member = { email: 'ada@example.com', passwordHash: 'h' };
    const files = await createStorage({ accountsFile: path('a'), alertsFile: path('w') });
    files.accounts.create(member);
    files.watches.create({ owner: 'user:1', type: 'cars' });
    const before = readFileSync(path('a'), 'utf8');

    const warnings = [];
    const logger = { info() {}, warn: (...args) => warnings.push(args) };
    const open = (config) => createStorage({ databaseUrl: database.url, ...config }, { logger });
    const moved = { accountsFile: path('a'), alertsFile: path('w'), ordersFile: path('missing'), idempotencyFile: path('i') };
    await assert.rejects(() => open(moved), /without members, but there are records in ACCOUNTS_FILE, ALERTS_FILE\. .*docs\/deployment\.md/);
    assert.equal(readFileSync(path('a'), 'utf8'), before, 'the files are left alone');
    assert.deepEqual(warnings, []);

    // Settings whose files hold nothing are only named.
    await (await open({ ordersFile: path('missing') })).close();
    assert.deepEqual(warnings.pop(), ['These settings are ignored because DATABASE_URL is set', { settings: ['ORDERS_FILE'] }]);
    const fresh = await open({});
    assert.deepEqual(warnings, []);
    await fresh.accounts.create(member);
    await fresh.close();

    await (await open(moved)).close();
    assert.deepEqual(warnings.pop()[1].settings, ['ACCOUNTS_FILE', 'ORDERS_FILE', 'ALERTS_FILE', 'IDEMPOTENCY_FILE']);
    rmSync(dir, { recursive: true, force: true });
    await database.drop();
  });
});

test('a database that cannot be reached stops the start', async () => {
  await assert.rejects(() => createStorage({ databaseUrl: 'postgres://nobody@127.0.0.1:1/none' }), /The database could not be prepared/);
});

test('a storage file that cannot be written stops the start', async () => {
  await assert.rejects(() => createStorage({ accountsFile: '/nonexistent-dir/accounts.jsonl' }), /A storage file could not be used: ENOENT/);
});
