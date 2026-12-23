import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchJson, fetchText } from '../src/utils/httpClient.js';
import { startUpstream } from './helpers/upstream.js';

test('the timeout also covers a body that stalls after its headers', async (t) => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"partial":');
  });
  t.after(() => upstream.stop());

  const startedAt = Date.now();
  await assert.rejects(
    () => fetchJson(upstream.url, { timeoutMs: 150 }),
    (err) => err.statusCode === 504 && /timed out after 150ms/.test(err.message)
  );
  assert.ok(Date.now() - startedAt < 2000);
});

test('a body cut off by the upstream is a failed request, not a timeout', async (t) => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-length': '100' });
    res.write('short');
    setTimeout(() => res.destroy(), 20);
  });
  t.after(() => upstream.stop());
  await assert.rejects(() => fetchText(upstream.url, { timeoutMs: 2000 }), (err) => err.statusCode === 502);
});

test('every request names the product and a contact, and OUTBOUND_USER_AGENT replaces it', async (t) => {
  const upstream = await startUpstream((req, res) => res.end('ok'));
  t.after(() => { delete process.env.OUTBOUND_USER_AGENT; return upstream.stop(); });
  delete process.env.OUTBOUND_USER_AGENT;

  await fetchText(upstream.url, { headers: { accept: 'text/plain' } });
  assert.match(upstream.requests[0].headers['user-agent'], /^TheTravelClub\/\d+\.\d+\.\d+ \(\+https:\/\/\S+\)$/);
  assert.equal(upstream.requests[0].headers.accept, 'text/plain');

  process.env.OUTBOUND_USER_AGENT = 'ExampleClub/2.0 (ops@example.com)';
  await fetchText(upstream.url);
  assert.equal(upstream.requests[1].headers['user-agent'], 'ExampleClub/2.0 (ops@example.com)');
});

test('redirects are followed by default and refused when the caller asks', async (t) => {
  const upstream = await startUpstream((req, res) => {
    if (req.url === '/moved') return res.end('arrived');
    res.writeHead(307, { location: '/moved' });
    return res.end();
  });
  t.after(() => upstream.stop());

  assert.equal(await fetchText(`${upstream.url}/start`), 'arrived');
  await assert.rejects(() => fetchText(`${upstream.url}/start`, { redirect: 'manual' }), (err) => err.statusCode === 307);
  assert.deepEqual(upstream.requests.map((request) => request.url), ['/start', '/moved', '/start']);
});
