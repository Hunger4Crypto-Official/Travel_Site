import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountStore } from '../../src/accounts/accountStore.js';
import { AccountService } from '../../src/accounts/accountService.js';
import { createResetTokens, createSessionManager } from '../../src/accounts/sessions.js';
import { createMailer } from '../../src/utils/mailer.js';
import { KeyedRateLimiter } from '../../src/utils/rateLimit.js';

const secret = 'password-reset-test-secret';
const email = 'ada@example.com';
const isStatus = (code) => (err) => err.statusCode === code;

async function setup(over = {}) {
  const sent = [];
  const time = { now: Date.now() };
  const service = new AccountService({
    store: new AccountStore(),
    sessions: createSessionManager({ secret }),
    resetTokens: createResetTokens({ secret, now: () => time.now }),
    mailer: { send: async (message) => { sent.push(message); } },
    appUrl: 'https://club.example',
    ...over
  });
  const { token: session } = await service.signup({ email, password: 'old-password' });
  const ask = async () => { await service.requestReset({ email }); return new URLSearchParams(sent.at(-1).text.match(/https:\S+/)[0].split('?')[1]).get('token'); };
  return { service, sent, session, ask, time };
}

test('the emailed link sets a new password once, and ends every other session', async () => {
  const { service, sent, session, ask } = await setup();
  const token = await ask();
  assert.equal(sent[0].to, email);
  assert.match(sent[0].text, /https:\/\/club\.example\/app#account\?mode=reset&token=/);
  await assert.rejects(() => service.resetPassword({ token, password: 'short' }), isStatus(400));
  const result = await service.resetPassword({ token, password: 'new-password' });
  assert.equal(result.user.email, email);
  assert.ok(await service.identify(result.token));
  assert.equal(await service.identify(session), null);
  await assert.rejects(() => service.login({ email, password: 'old-password' }), isStatus(401));
  assert.ok(await service.login({ email, password: 'new-password' }));
  await assert.rejects(() => service.resetPassword({ token, password: 'another-password' }), /expired or was already used/);
});

test('a link expires, and neither token can be used as the other', async () => {
  const { service, ask, session, time } = await setup();
  const token = await ask();
  assert.equal(await service.identify(token), null, 'a reset link does not sign in');
  for (const bad of [session, `${token}x`, '', undefined]) await assert.rejects(() => service.resetPassword({ token: bad, password: 'new-password' }), isStatus(400));
  time.now += 31 * 60000;
  await assert.rejects(() => service.resetPassword({ token, password: 'new-password' }), isStatus(400));
});

test('the answer never tells whether an address has an account, and one address gets few emails', async () => {
  const warnings = [];
  const { service, sent } = await setup({ resetLimiter: new KeyedRateLimiter({ capacity: 2, refillPerMinute: 0.01 }), logger: { warn: (...args) => warnings.push(args) } });
  const known = [];
  for (let i = 0; i < 4; i += 1) known.push(await service.requestReset({ email }));
  assert.equal(sent.length, 2);
  assert.deepEqual(await service.requestReset({ email: 'nobody@example.com' }), known[3]);
  assert.deepEqual(known[0], known[3]);
  assert.equal(sent.length, 2);

  const failing = await setup({ mailer: { send: async () => { throw new Error('mail is down'); } }, logger: { warn: (...args) => warnings.push(args) } });
  assert.deepEqual(await failing.service.requestReset({ email }), known[0]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(warnings), /ada@/);
});

test('without email, a reset is refused with the reason and a person to write to', async () => {
  const { service } = await setup({ mailer: null, contactEmail: 'help@example.com' });
  await assert.rejects(() => service.requestReset({ email }), (err) => err.statusCode === 503 && err.expose && /does not send email\. Please write to help@example\.com\./.test(err.message));
  const bare = await setup({ appUrl: null });
  await assert.rejects(() => bare.service.requestReset({ email }), isStatus(503));
  const none = new AccountService({ store: new AccountStore(), sessions: createSessionManager({ secret }) });
  await assert.rejects(() => none.resetPassword({ token: 'x', password: 'new-password' }), isStatus(400));
});

test('the mailer needs a key and a sender, and sends plain text', async () => {
  assert.equal(createMailer({ apiKey: 'k' }), null);
  assert.equal(createMailer({ from: 'Club <club@example.com>' }), null);
  const calls = [];
  const mailer = createMailer({ apiKey: 'k', from: 'Club <club@example.com>', timeoutMs: 5, fetchJson: async (url, options) => { calls.push([url, options]); return { id: '1' }; } });
  await mailer.send({ to: email, subject: 's', text: 't' });
  const [[url, options]] = calls;
  assert.equal(url, 'https://api.resend.com/emails');
  assert.equal(options.headers.authorization, 'Bearer k');
  assert.deepEqual(JSON.parse(options.body), { from: 'Club <club@example.com>', to: [email], subject: 's', text: 't' });
});
