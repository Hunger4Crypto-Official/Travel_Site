import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { createPushSender, generateVapidKeys, isPushEndpoint } from '../src/utils/webPush.js';
import { errorResponse, jsonResponse, stubFetch } from './helpers/fakeFetch.js';

const keys = generateVapidKeys();
const subject = 'mailto:ops@example.com';
const endpoint = 'https://fcm.googleapis.com/fcm/send/abc:def';

test('only browser push services are accepted as endpoints', () => {
  for (const ok of [endpoint, 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) {
    assert.equal(isPushEndpoint(ok), true, ok);
  }
  for (const bad of [
    'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://example.com/x', 'https://push.apple.com.example.com/x',
    'https://evilpush.apple.com/x', 'https://fcm.googleapis.com@example.com/x', 'https://127.0.0.1/x', 'nope', '', null, 42, `${endpoint}${'x'.repeat(2048)}`
  ]) {
    assert.equal(isPushEndpoint(bad), false, String(bad).slice(0, 60));
  }
});

test('a push is an empty message signed for that push service', async () => {
  const fetchImpl = stubFetch(jsonResponse('', { status: 201 }));
  const sender = createPushSender({ ...keys, subject, fetchImpl, now: () => 1_000_000_000_000 });
  assert.equal(sender.publicKey, keys.publicKey);
  assert.deepEqual(await sender.send(endpoint), { delivered: true, gone: false });

  const [{ url, options }] = fetchImpl.calls;
  assert.equal(url, endpoint);
  assert.deepEqual([options.method, options.body, options.redirect, options.headers.ttl], ['POST', null, 'manual', '86400']);

  const [, token, key] = /^vapid t=(\S+), k=(\S+)$/.exec(options.headers.authorization);
  assert.equal(key, keys.publicKey);
  const [header, claims, signature] = token.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(JSON.parse(Buffer.from(claims, 'base64url')), { aud: 'https://fcm.googleapis.com', exp: 1_000_043_200, sub: subject });
  const point = Buffer.from(keys.publicKey, 'base64url');
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  assert.equal(verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')), true);
});

test('an expired subscription is reported as gone, an outage is not', async () => {
  const warnings = [];
  const logger = { warn: (message, fields) => warnings.push(JSON.stringify([message, fields])) };
  const send = (status) => createPushSender({ ...keys, subject, logger, fetchImpl: stubFetch(errorResponse(status)) }).send(endpoint);
  assert.deepEqual(await send(410), { delivered: false, gone: true });
  assert.deepEqual(await send(404), { delivered: false, gone: true });
  assert.deepEqual(await send(503), { delivered: false, gone: false });
  assert.ok(warnings.every((warning) => !warning.includes('googleapis')));

  const fetchImpl = stubFetch(jsonResponse(''));
  assert.deepEqual(await createPushSender({ ...keys, subject, fetchImpl }).send('https://example.com/x'), { delivered: false, gone: true });
  assert.equal(fetchImpl.calls.length, 0);
});

test('push is off without keys and refuses keys that could never work', () => {
  assert.equal(createPushSender(), null);
  const other = generateVapidKeys();
  for (const bad of [
    { publicKey: keys.publicKey }, { privateKey: keys.privateKey }, { publicKey: 'short', privateKey: keys.privateKey },
    { publicKey: keys.publicKey, privateKey: other.privateKey }
  ]) {
    assert.throws(() => createPushSender({ ...bad, subject }), /matching pair/);
  }
  assert.throws(() => createPushSender({ ...keys }), /VAPID_SUBJECT/);
  assert.throws(() => createPushSender({ ...keys, subject: 'ops@example.com' }), /VAPID_SUBJECT/);
});
