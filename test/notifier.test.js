import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedWebhookUrl,
  parseIpv4,
  isBlockedIpv4,
  isBlockedIpv6,
  createNotifier,
  createPublicFetch
} from '../src/utils/notifier.js';
import { stubFetch, jsonResponse, rejectingFetch } from './helpers/fakeFetch.js';
import { startUpstream } from './helpers/upstream.js';

test('parseIpv4 accepts canonical dotted quads and rejects everything else', () => {
  assert.deepEqual(parseIpv4('1.2.3.4'), [1, 2, 3, 4]);
  assert.deepEqual(parseIpv4('255.255.255.255'), [255, 255, 255, 255]);
  assert.equal(parseIpv4('256.0.0.1'), null); // octet out of range
  assert.equal(parseIpv4('1.2.3'), null); // too few octets
  assert.equal(parseIpv4('1.2.3.4.5'), null); // too many octets
  assert.equal(parseIpv4('a.b.c.d'), null); // non-numeric
  assert.equal(parseIpv4('1.2.3.04a'), null); // non-digit char
  assert.equal(parseIpv4(42), null); // non-string
});

test('isBlockedIpv4 covers each private/loopback/link-local range and passes public IPs', () => {
  assert.equal(isBlockedIpv4('0.0.0.0'), true);
  assert.equal(isBlockedIpv4('127.0.0.1'), true);
  assert.equal(isBlockedIpv4('10.1.2.3'), true);
  assert.equal(isBlockedIpv4('172.16.0.1'), true);
  assert.equal(isBlockedIpv4('172.31.255.255'), true);
  assert.equal(isBlockedIpv4('192.168.1.1'), true);
  assert.equal(isBlockedIpv4('169.254.169.254'), true); // cloud metadata
  // Boundaries that must NOT be blocked.
  assert.equal(isBlockedIpv4('172.15.0.1'), false);
  assert.equal(isBlockedIpv4('172.32.0.1'), false);
  assert.equal(isBlockedIpv4('8.8.8.8'), false);
  assert.equal(isBlockedIpv4('not-an-ip'), false); // parse fails -> not blocked here
});

test('isBlockedIpv6 covers loopback/unspecified/unique-local/link-local', () => {
  assert.equal(isBlockedIpv6('::1'), true);
  assert.equal(isBlockedIpv6('::'), true);
  assert.equal(isBlockedIpv6('fc00::1'), true);
  assert.equal(isBlockedIpv6('fd12:3456::1'), true);
  assert.equal(isBlockedIpv6('fe80::1'), true);
  assert.equal(isBlockedIpv6('feba::1'), true);
  assert.equal(isBlockedIpv6('2001:4860:4860::8888'), false); // public
  assert.equal(isBlockedIpv6('not-ipv6'), false); // no colon
  assert.equal(isBlockedIpv6(123), false); // non-string
});

test('isAllowedWebhookUrl allows public http/https URLs', () => {
  assert.equal(isAllowedWebhookUrl('http://example.com/hook'), true);
  assert.equal(isAllowedWebhookUrl('https://hooks.slack.com/services/x'), true);
  assert.equal(isAllowedWebhookUrl('http://8.8.8.8/hook'), true); // public IPv4
  assert.equal(isAllowedWebhookUrl('http://[2001:4860:4860::8888]/x'), true); // public IPv6
});

test('isAllowedWebhookUrl blocks obfuscated numeric IP encodings (URL parser canonicalizes them)', () => {
  // The WHATWG URL parser normalizes these to a dotted quad, which isBlockedIpv4
  // then catches. Out-of-range integers make new URL() throw and are rejected.
  assert.equal(isAllowedWebhookUrl('http://2130706433/hook'), false); // -> 127.0.0.1
  assert.equal(isAllowedWebhookUrl('http://2852039166/hook'), false); // -> 169.254.169.254 (metadata)
  assert.equal(isAllowedWebhookUrl('http://0177.0.0.1/hook'), false); // octal -> 127.0.0.1
  assert.equal(isAllowedWebhookUrl('http://127.1/hook'), false); // short form -> 127.0.0.1
  assert.equal(isAllowedWebhookUrl('http://0x7f000001/hook'), false); // hex -> 127.0.0.1
  assert.equal(isAllowedWebhookUrl('http://999999999999/hook'), false); // out of range -> throws
  assert.equal(isAllowedWebhookUrl('http://203.0.113.5/hook'), true); // canonical public
});

test('isAllowedWebhookUrl blocks non-http(s) protocols', () => {
  assert.equal(isAllowedWebhookUrl('ftp://example.com/x'), false);
  assert.equal(isAllowedWebhookUrl('file:///etc/passwd'), false);
  assert.equal(isAllowedWebhookUrl('javascript:alert(1)'), false);
});

test('isAllowedWebhookUrl blocks localhost and .localhost', () => {
  assert.equal(isAllowedWebhookUrl('http://localhost/x'), false);
  assert.equal(isAllowedWebhookUrl('http://LOCALHOST:8080/x'), false);
  assert.equal(isAllowedWebhookUrl('http://api.localhost/x'), false);
});

test('isAllowedWebhookUrl blocks private/loopback/link-local IPv4 literals', () => {
  assert.equal(isAllowedWebhookUrl('http://127.0.0.1:9000/x'), false);
  assert.equal(isAllowedWebhookUrl('http://10.0.0.5/x'), false);
  assert.equal(isAllowedWebhookUrl('http://172.16.5.5/x'), false);
  assert.equal(isAllowedWebhookUrl('http://192.168.0.1/x'), false);
  assert.equal(isAllowedWebhookUrl('http://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isAllowedWebhookUrl('http://0.0.0.0/x'), false);
  // 172.16/12 boundary: .32 is public and allowed.
  assert.equal(isAllowedWebhookUrl('http://172.32.0.1/x'), true);
});

test('isAllowedWebhookUrl blocks bracketed IPv6 loopback/private/link-local', () => {
  assert.equal(isAllowedWebhookUrl('http://[::1]:9000/'), false);
  assert.equal(isAllowedWebhookUrl('http://[::]/'), false);
  assert.equal(isAllowedWebhookUrl('http://[fc00::1]/'), false);
  assert.equal(isAllowedWebhookUrl('http://[fd12::1]/'), false);
  assert.equal(isAllowedWebhookUrl('http://[fe80::1]/'), false);
});

test('isAllowedWebhookUrl returns false for malformed URLs', () => {
  assert.equal(isAllowedWebhookUrl('not a url'), false);
  assert.equal(isAllowedWebhookUrl(''), false);
  assert.equal(isAllowedWebhookUrl(null), false);
});

test('notifier disabled returns disabled without any network call', async () => {
  const fetchImpl = stubFetch(jsonResponse({ ok: true }));
  const notifier = createNotifier({ fetchImpl, enabled: false });
  const res = await notifier.notify('https://example.com/x', { a: 1 });
  assert.deepEqual(res, { delivered: false, reason: 'disabled' });
  assert.equal(fetchImpl.calls.length, 0);
});

test('notifier with no target returns no-target without any network call', async () => {
  const fetchImpl = stubFetch(jsonResponse({ ok: true }));
  const notifier = createNotifier({ fetchImpl, enabled: true });
  const res = await notifier.notify('', { a: 1 });
  assert.deepEqual(res, { delivered: false, reason: 'no-target' });
  assert.equal(fetchImpl.calls.length, 0);
});

test('notifier blocks SSRF target without a network call and logs redacted', async () => {
  const fetchImpl = stubFetch(jsonResponse({ ok: true }));
  const warnings = [];
  const logger = { warn: (m) => warnings.push(m) };
  const notifier = createNotifier({ fetchImpl, enabled: true, logger });
  const res = await notifier.notify('http://169.254.169.254/latest/', { a: 1 });
  assert.deepEqual(res, { delivered: false, reason: 'blocked' });
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes('169.254'));
});

test('notifier POSTs JSON to an allowed target on success', async () => {
  const fetchImpl = stubFetch(jsonResponse({ received: true }));
  const notifier = createNotifier({ fetchImpl, enabled: true, timeoutMs: 1234 });
  const payload = { symbol: 'BTC', price: 42 };
  const res = await notifier.notify('https://example.com/hook', payload);
  assert.deepEqual(res, { delivered: true, status: 200 });
  assert.equal(fetchImpl.calls.length, 1);
  const { url, options } = fetchImpl.calls[0];
  assert.equal(url, 'https://example.com/hook');
  assert.equal(options.method, 'POST');
  assert.equal(options.headers['content-type'], 'application/json');
  assert.equal(options.body, JSON.stringify(payload));
});

test('notifier catches a rejecting fetch and returns an error without throwing', async () => {
  const fetchImpl = rejectingFetch(new Error('network down'));
  const warnings = [];
  const logger = { warn: (m) => warnings.push(m) };
  const notifier = createNotifier({ fetchImpl, enabled: true, logger });
  const res = await notifier.notify('https://example.com/hook', { a: 1 });
  assert.equal(res.delivered, false);
  assert.equal(res.reason, 'error');
  assert.ok(typeof res.error === 'string');
  assert.equal(warnings.length, 1);
});

test('notifier works without a logger on block and error paths', async () => {
  const blockNotifier = createNotifier({ enabled: true });
  assert.deepEqual(await blockNotifier.notify('http://localhost/x', {}), {
    delivered: false,
    reason: 'blocked'
  });
  const errNotifier = createNotifier({ fetchImpl: rejectingFetch(), enabled: true });
  const res = await errNotifier.notify('https://example.com/x', {});
  assert.equal(res.reason, 'error');
});

test('isAllowedWebhookUrl blocks shared, reserved, and IPv4-embedding addresses', () => {
  for (const host of [
    '100.64.0.1', '100.127.255.255', '192.0.0.192', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '[::ffff:169.254.169.254]', '[::ffff:127.0.0.1]', '[::127.0.0.1]', '[64:ff9b::a9fe:a9fe]', '[2002:7f00:1::]', '[fec0::1]', '[ff02::1]',
    '127.0.0.1.', 'localhost.'
  ]) {
    assert.equal(isAllowedWebhookUrl(`https://${host}/hook`), false, host);
  }
  assert.equal(isAllowedWebhookUrl('https://100.63.255.255/hook'), true);
  assert.equal(isAllowedWebhookUrl('https://100.128.0.1/hook'), true);
});

test('httpsOnly refuses plain http targets', async () => {
  assert.equal(isAllowedWebhookUrl('http://example.com/hook', { httpsOnly: true }), false);
  assert.equal(isAllowedWebhookUrl('https://example.com/hook', { httpsOnly: true }), true);
  const fetchImpl = stubFetch(jsonResponse({}));
  const notifier = createNotifier({ fetchImpl, enabled: true, httpsOnly: true });
  assert.equal((await notifier.notify('http://example.com/hook', {})).reason, 'blocked');
  assert.equal(fetchImpl.calls.length, 0);
});

// Resolves every name to the given addresses, in the shape dns.lookup uses.
const resolvesTo = (...addresses) => (hostname, options, callback) => callback(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));

test('a name that resolves to an internal address is never connected to', async (t) => {
  const upstream = await startUpstream((req, res) => res.end('internal'));
  t.after(() => upstream.stop());

  for (const addresses of [['127.0.0.1'], ['8.8.8.8', '127.0.0.1'], ['::ffff:127.0.0.1'], []]) {
    const notifier = createNotifier({ enabled: true, fetchImpl: createPublicFetch({ lookup: resolvesTo(...addresses) }) });
    const result = await notifier.notify(`http://hooks.example.com:${upstream.port}/hook`, { a: 1 });
    assert.equal(result.delivered, false, addresses.join());
    assert.equal(result.reason, 'error');
  }
  assert.equal(upstream.requests.length, 0);
});

test('delivery connects to the checked address and does not follow a redirect', async (t) => {
  const upstream = await startUpstream((req, res) => {
    if (req.url === '/hook') return res.end('ok');
    res.writeHead(307, { location: '/hook' });
    return res.end();
  });
  t.after(() => upstream.stop());

  // Loopback is allowed here only so the test server can play the public host.
  const fetchImpl = createPublicFetch({ lookup: resolvesTo('127.0.0.1'), isBlocked: () => false });
  const notifier = createNotifier({ enabled: true, fetchImpl });
  assert.deepEqual(await notifier.notify(`http://hooks.example.com:${upstream.port}/hook`, { price: 42 }), { delivered: true, status: 200 });
  assert.equal(upstream.requests[0].method, 'POST');
  assert.equal(upstream.requests[0].headers.host, `hooks.example.com:${upstream.port}`);
  assert.equal(upstream.requests[0].body, '{"price":42}');

  const redirected = await notifier.notify(`http://hooks.example.com:${upstream.port}/moved`, {});
  assert.equal(redirected.delivered, false);
  assert.match(redirected.error, /status 307/);
  assert.deepEqual(upstream.requests.map((request) => request.url), ['/hook', '/moved']);
});

test('the webhook timeout covers a stalled body, and a lookup failure is reported', async (t) => {
  const upstream = await startUpstream((req, res) => { res.writeHead(200); res.write('partial'); });
  t.after(() => upstream.stop());

  const stalled = createNotifier({ enabled: true, timeoutMs: 100, fetchImpl: createPublicFetch({ lookup: resolvesTo('127.0.0.1'), isBlocked: () => false }) });
  assert.match((await stalled.notify(`http://hooks.example.com:${upstream.port}/hook`, {})).error, /timed out/);

  const unresolved = createNotifier({ enabled: true, fetchImpl: createPublicFetch({ lookup: (hostname, options, callback) => callback(new Error('ENOTFOUND')) }) });
  assert.equal((await unresolved.notify('https://hooks.example.com/hook', {})).delivered, false);
});
