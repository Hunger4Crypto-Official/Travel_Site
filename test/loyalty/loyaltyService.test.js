import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountStore } from '../../src/accounts/accountStore.js';
import { LoyaltyLedger } from '../../src/loyalty/loyaltyLedger.js';
import { CurrencyConverter } from '../../src/utils/currency.js';
import { LoyaltyService } from '../../src/loyalty/loyaltyService.js';

function make() {
  let u = 0;
  let t = 0;
  const accountStore = new AccountStore({ idFactory: () => `u${++u}` });
  const ledger = new LoyaltyLedger({ idFactory: () => `t${++t}` });
  return { accountStore, ledger, service: new LoyaltyService({ ledger, accountStore }) };
}

test('earnForBooking awards points to a member and records a transaction', async () => {
  const { accountStore, ledger, service } = make();
  const user = accountStore.create({ email: 'a@b.com', passwordHash: 'h' });
  const earned = await service.earnForBooking(`user:${user.id}`, { id: 'o1', usdTotal: 200 });
  assert.equal(earned.points, 200); // free tier, 1x
  assert.equal(earned.balance, 200);
  assert.equal(accountStore.get(user.id).loyaltyPoints, 200);
  assert.equal(ledger.list(user.id).length, 1);
  assert.equal(ledger.list(user.id)[0].type, 'earn');
});

test('earnForBooking applies the tier multiplier', async () => {
  const { accountStore, service } = make();
  const user = accountStore.create({ email: 'g@b.com', passwordHash: 'h' });
  accountStore.update(user.id, { tier: 'gold' }); // 3x
  const earned = await service.earnForBooking(`user:${user.id}`, { id: 'o2', usdTotal: 150 });
  assert.equal(earned.points, 450);
});

test('earnForBooking returns null for non-members, vanished users, and zero-value trips', async () => {
  const { accountStore, service } = make();
  const user = accountStore.create({ email: 'z@b.com', passwordHash: 'h' });
  assert.equal(await service.earnForBooking('anonymous', { id: 'o', usdTotal: 100 }), null);
  assert.equal(await service.earnForBooking('api-key:abc', { id: 'o', usdTotal: 100 }), null);
  assert.equal(await service.earnForBooking('user:ghost', { id: 'o', usdTotal: 100 }), null);
  assert.equal(await service.earnForBooking(`user:${user.id}`, { id: 'o', usdTotal: 0 }), null);
});

test('earnForBooking covers defensive fallbacks', async () => {
  const { accountStore, service } = make();
  // A non-string owner is not a member.
  assert.equal(await service.earnForBooking(null, { id: 'o', usdTotal: 100 }), null);

  // An unknown tier falls back to a 1x multiplier.
  const u1 = accountStore.create({ email: 'u1@b.com', passwordHash: 'h' });
  accountStore.update(u1.id, { tier: 'bogus' });
  assert.equal((await service.earnForBooking(`user:${u1.id}`, { id: 'o', usdTotal: 50 })).points, 50);

  // A member record missing loyaltyPoints still earns (?? 0 fallback).
  const u2 = accountStore.create({ email: 'u2@b.com', passwordHash: 'h' });
  delete accountStore.get(u2.id).loyaltyPoints;
  assert.equal((await service.earnForBooking(`user:${u2.id}`, { id: 'o', usdTotal: 70 })).balance, 70);

  // Orders with no priced total (or a null order) earn nothing.
  assert.equal(await service.earnForBooking(`user:${u2.id}`, { id: 'o' }), null);
  assert.equal(await service.earnForBooking(`user:${u2.id}`, null), null);
});

test('reverseForBooking claws back every awarded point, below zero when they were used', async () => {
  const { accountStore, ledger, service } = make();
  const user = accountStore.create({ email: 'c@b.com', passwordHash: 'h' });
  await service.earnForBooking(`user:${user.id}`, { id: 'o1', usdTotal: 200 }); // +200
  const reversed = await service.reverseForBooking(`user:${user.id}`, { id: 'o1', loyaltyEarned: 200 });
  assert.equal(reversed.balance, 0);
  assert.equal(accountStore.get(user.id).loyaltyPoints, 0);
  assert.ok(ledger.list(user.id).some((t) => t.type === 'reverse'));

  // Points that were already spent are still owed.
  await service.earnForBooking(`user:${user.id}`, { id: 'o2', usdTotal: 50 }); // +50
  const owed = await service.reverseForBooking(`user:${user.id}`, { id: 'o2', loyaltyEarned: 999 });
  assert.equal(owed.balance, 50 - 999);

  // A record with no loyaltyPoints field still reverses (?? 0 fallback).
  const fresh = accountStore.create({ email: 'nf@b.com', passwordHash: 'h' });
  delete accountStore.get(fresh.id).loyaltyPoints;
  assert.equal((await service.reverseForBooking(`user:${fresh.id}`, { id: 'o3', loyaltyEarned: 5 })).balance, -5);
});

test('reverseForBooking is a no-op for non-members, missing users, and zero earn', async () => {
  const { accountStore, service } = make();
  const user = accountStore.create({ email: 'd@b.com', passwordHash: 'h' });
  assert.equal(await service.reverseForBooking('anonymous', { id: 'o', loyaltyEarned: 10 }), null);
  assert.equal(await service.reverseForBooking('user:ghost', { id: 'o', loyaltyEarned: 10 }), null);
  assert.equal(await service.reverseForBooking(`user:${user.id}`, { id: 'o' }), null); // no loyaltyEarned
});

test('summary defaults a missing balance to zero', async () => {
  const { service } = make();
  assert.equal((await service.summary({ id: 'x', tier: 'free' })).balance, 0);
});

test('a trip is valued in US dollars, whatever currency it was priced in', async () => {
  const converter = new CurrencyConverter({ rates: { JPY: 150, EUR: 0.9 } });
  const service = new LoyaltyService({ converter });
  assert.equal(await service.usdTotal({ total: 150000, currency: 'JPY' }), 1000);
  assert.equal(await service.usdTotal({ total: 90, currency: 'eur' }), 100);
  assert.equal(await service.usdTotal({ total: 80, currency: 'USD' }), 80);
  assert.equal(await service.usdTotal({ total: 80, currency: 'XXX' }), null);
  assert.equal(await service.usdTotal({ total: 80 }), null);
  assert.equal(await service.usdTotal(undefined), null);
});

test('without exchange rates only USD trips have a value', async () => {
  const converter = new CurrencyConverter({ fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(await new LoyaltyService({ converter }).usdTotal({ total: 5, currency: 'EUR' }), null);
  assert.equal(await new LoyaltyService({}).usdTotal({ total: 5, currency: 'EUR' }), null);
  assert.equal(await new LoyaltyService({ converter }).usdTotal({ total: 5, currency: 'USD' }), 5);
});

test('summary reports balance, multiplier, and history', async () => {
  const { accountStore, service } = make();
  const user = accountStore.create({ email: 's@b.com', passwordHash: 'h' });
  await service.earnForBooking(`user:${user.id}`, { id: 'o', usdTotal: 120 });
  const summary = await service.summary(accountStore.get(user.id));
  assert.equal(summary.balance, 120);
  assert.equal(summary.multiplier, 1);
  assert.equal(summary.redemptionOpen, false);
  assert.equal(summary.transactions.length, 1);
});
