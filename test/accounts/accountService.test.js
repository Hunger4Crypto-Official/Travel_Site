import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountStore } from '../../src/accounts/accountStore.js';
import { KeyedRateLimiter } from '../../src/utils/rateLimit.js';
import { createDeviceTokens } from '../../src/accounts/sessions.js';
import { AccountService, publicUser } from '../../src/accounts/accountService.js';

// Deterministic fake session manager: the token encodes the user id and the
// token generation, so revocation can be exercised without real crypto.
function fakeSessions() {
  return {
    issue(userId, gen = 0) { return `tok:${userId}:${gen}`; },
    verify(token) {
      if (typeof token !== 'string' || !token.startsWith('tok:')) return null;
      const rest = token.slice(4);
      const idx = rest.lastIndexOf(':');
      return { userId: rest.slice(0, idx), gen: Number(rest.slice(idx + 1)), exp: 999 };
    }
  };
}

function makeService() {
  let n = 0;
  const store = new AccountStore({ now: () => 1000, idFactory: () => `u${++n}` });
  return { service: new AccountService({ store, sessions: fakeSessions() }), store };
}

test('signup normalizes email, hashes password, issues a session', async () => {
  const { service, store } = makeService();
  const { user, token } = await service.signup({ email: '  Ada@Example.COM ', password: 'correct-horse' });
  assert.equal(user.email, 'ada@example.com');
  assert.equal(user.tier, 'free');
  assert.equal(user.role, 'member');
  assert.equal('memberRates' in user, false);
  assert.ok(Array.isArray(user.benefits));
  assert.equal(token, `tok:${user.id}:0`);
  assert.equal(user.passwordHash, undefined, 'public user never leaks the hash');
  assert.notEqual(store.get(user.id).passwordHash, 'correct-horse');
});

test('signup rejects a malformed email and a weak password', async () => {
  const { service } = makeService();
  await assert.rejects(() => service.signup({ email: 'nope', password: 'correct-horse' }), (e) => e.statusCode === 400);
  await assert.rejects(() => service.signup({ email: 123, password: 'correct-horse' }), (e) => e.statusCode === 400);
  await assert.rejects(() => service.signup({ email: 'a@b.com', password: 'short' }), (e) => e.statusCode === 400);
});

test('signup surfaces the duplicate-email conflict', async () => {
  const { service } = makeService();
  await service.signup({ email: 'dup@x.com', password: 'correct-horse' });
  await assert.rejects(() => service.signup({ email: 'dup@x.com', password: 'another-one' }), (e) => e.statusCode === 409);
});

test('login succeeds with the right password and issues a session', async () => {
  const { service } = makeService();
  const created = await service.signup({ email: 'log@x.com', password: 'correct-horse' });
  const { user, token } = await service.login({ email: 'LOG@x.com', password: 'correct-horse' });
  assert.equal(user.id, created.user.id);
  assert.equal(token, `tok:${user.id}:0`);
});

test('login fails for unknown user, wrong password, and missing password', async () => {
  const { service } = makeService();
  await service.signup({ email: 'log2@x.com', password: 'correct-horse' });
  await assert.rejects(() => service.login({ email: 'ghost@x.com', password: 'correct-horse' }), (e) => e.statusCode === 401);
  await assert.rejects(() => service.login({ email: 'log2@x.com', password: 'wrong-password' }), (e) => e.statusCode === 401);
  await assert.rejects(() => service.login({ email: 'log2@x.com' }), (e) => e.statusCode === 401);
  await assert.rejects(() => service.login({ email: 'bad' }), (e) => e.statusCode === 400);
});

test('identify resolves a valid token, and is null for invalid or vanished user', async () => {
  const { service, store } = makeService();
  const { user, token } = await service.signup({ email: 'id@x.com', password: 'correct-horse' });
  const found = await service.identify(token);
  assert.equal(found.user.id, user.id);
  assert.equal(found.session.userId, user.id);
  assert.equal(await service.identify('garbage'), null);
  assert.equal(await service.identify(null), null);
  store.byId.delete(user.id);
  assert.equal(await service.identify(token), null);
});

test('logout invalidates existing tokens (generation bump)', async () => {
  const { service } = makeService();
  const { user, token } = await service.signup({ email: 'out@x.com', password: 'correct-horse' });
  assert.ok(await service.identify(token), 'the token is valid before logout');
  await service.logout(user);
  assert.equal(await service.identify(token), null, 'the old token no longer verifies after logout');
  // A fresh login mints a token at the new generation, which does verify.
  const relogin = await service.login({ email: 'out@x.com', password: 'correct-horse' });
  assert.ok(await service.identify(relogin.token));
});

test('identify and logout tolerate a legacy user without a tokenGeneration field', async () => {
  const { service, store } = makeService();
  store.byId.set('legacy', { id: 'legacy', email: 'l@x.com', passwordHash: 'h', tier: 'free', role: 'member' });
  assert.ok(await service.identify('tok:legacy:0'), 'a generation-less user verifies at generation 0');
  await service.logout(store.get('legacy'));
  assert.equal(store.get('legacy').tokenGeneration, 1);
  assert.equal(await service.identify('tok:legacy:0'), null, 'the old token is now stale');
});

test('me returns the public shape', async () => {
  const { service } = makeService();
  const { user } = await service.signup({ email: 'me@x.com', password: 'correct-horse' });
  const full = service.store.get(user.id);
  assert.deepEqual(service.me(full), publicUser(full));
});

test('setTier updates a known tier, rejects unknown, and is null for a missing user', async () => {
  const { service } = makeService();
  const { user } = await service.signup({ email: 'tier@x.com', password: 'correct-horse' });
  const upgraded = await service.setTier(user.id, 'gold');
  assert.equal(upgraded.tier, 'gold');
  await assert.rejects(() => service.setTier(user.id, 'platinum-plus'), (e) => e.statusCode === 400);
  assert.equal(await service.setTier('missing-user', 'gold'), null);
});

test('publicUser falls back to the default tier and default loyalty when unknown', () => {
  const shaped = publicUser({ id: 'z', email: 'z@x.com', role: 'member', tier: 'bogus', createdAt: 1 });
  assert.equal(shaped.tier, 'free', 'unknown tier falls back to the default');
  assert.equal(shaped.loyaltyPoints, 0, 'missing loyaltyPoints defaults to 0');
  assert.equal(shaped.subscriptionStatus, null, 'no subscription defaults to null');
  assert.equal(shaped.subscriptionTier, null);
});

test('wrong passwords are limited per account, including parallel guesses', async () => {
  const loginLimiter = new KeyedRateLimiter({ capacity: 3, refillPerMinute: 1 });
  const service = new AccountService({ store: new AccountStore(), sessions: fakeSessions(), loginLimiter });
  for (const email of ['target@x.com', 'other@x.com']) await service.signup({ email, password: 'correct-horse' });
  const guess = (email) => service.login({ email, password: 'wrong-password' }).catch((err) => err);

  const parallel = await Promise.all(Array.from({ length: 5 }, () => guess('Target@x.com')));
  assert.deepEqual(parallel.map((err) => err.statusCode).sort(), [401, 401, 401, 429, 429]);
  assert.equal((await guess('target@x.com')).retryAfter, 60);
  assert.equal((await service.login({ email: 'other@x.com', password: 'correct-horse' })).user.email, 'other@x.com', 'other accounts are unaffected');

  // An unregistered address behaves the same, so the limit reveals nothing.
  const unknown = [];
  for (let i = 0; i < 4; i += 1) unknown.push((await guess('nobody@x.com')).statusCode);
  assert.deepEqual(unknown, [401, 401, 401, 429]);
});

test('a successful sign-in gives the account its attempts back', async () => {
  const loginLimiter = new KeyedRateLimiter({ capacity: 2, refillPerMinute: 0 });
  const service = new AccountService({ store: new AccountStore(), sessions: fakeSessions(), loginLimiter });
  await service.signup({ email: 'a@x.com', password: 'correct-horse' });
  for (let i = 0; i < 4; i += 1) {
    await assert.rejects(() => service.login({ email: 'a@x.com', password: 'typo-password' }), (e) => e.statusCode === 401);
    await service.login({ email: 'a@x.com', password: 'correct-horse' });
  }
});

test('guesses at the sign-in page do not keep a signed-in member from confirming', async () => {
  const loginLimiter = new KeyedRateLimiter({ capacity: 2, refillPerMinute: 0 });
  const store = new AccountStore();
  const service = new AccountService({ store, sessions: fakeSessions(), loginLimiter });
  await service.signup({ email: 'a@x.com', password: 'correct-horse' });
  const status = (attempt) => attempt.then(() => 200, (err) => err.statusCode);
  const signIn = (password) => status(service.login({ email: 'a@x.com', password }));
  assert.deepEqual([await signIn('wrong-one'), await signIn('wrong-two'), await signIn('correct-horse')], [401, 401, 429]);

  const user = await store.findByEmail('a@x.com');
  const confirm = (password) => status(service.confirmPassword(user, password));
  assert.equal(await confirm('correct-horse'), 200);
  assert.equal(await signIn('correct-horse'), 429, 'confirming gives the sign-in page nothing back');
  // Guessing with a stolen session is limited just the same.
  assert.deepEqual([await confirm('wrong-one'), await confirm('wrong-two'), await confirm('wrong-three')], [403, 403, 429]);
});

test('a browser that signed in before can still sign in while others use up the attempts', async () => {
  const loginLimiter = new KeyedRateLimiter({ capacity: 2, refillPerMinute: 0 });
  const service = new AccountService({ store: new AccountStore(), sessions: fakeSessions(), loginLimiter, deviceTokens: createDeviceTokens({ secret: 'device-test-secret' }) });
  const { deviceToken } = await service.signup({ email: 'a@x.com', password: 'correct-horse' });
  const { deviceToken: elsewhere } = await service.signup({ email: 'b@x.com', password: 'correct-horse' });
  const signIn = (password, device, email = 'a@x.com') => service.login({ email, password }, { device }).then(() => 200, (err) => err.statusCode);

  assert.deepEqual([await signIn('wrong-one'), await signIn('wrong-two'), await signIn('correct-horse')], [401, 401, 429]);
  assert.equal(await signIn('correct-horse', deviceToken), 200);
  // Only a genuine token for this very account helps.
  for (const device of [elsewhere, `${deviceToken}x`, 'device', 'tok:u1:0', null]) assert.equal(await signIn('correct-horse', device), 429, String(device));
  // Guessing with it is limited too, and leaves the other limit as it is.
  assert.deepEqual([await signIn('wrong-one', deviceToken), await signIn('wrong-two', deviceToken), await signIn('correct-horse', deviceToken)], [401, 401, 429]);
  assert.equal(await signIn('correct-horse'), 429);
  assert.equal(await signIn('correct-horse', elsewhere, 'b@x.com'), 200);
});
