import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { brand } from '../src/config/brand.js';
import { handleRequest } from '../src/routes/router.js';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const config = { allowedOrigins: ['*'], requireApiKey: false, apiKeys: [] };
const engine = { readiness: () => ({ ok: true, providers: [] }) };

async function withServer(deps, fn) {
  const server = createServer((req, res) => handleRequest(req, res, { engine, brand, logger, config, ...deps }));
  server.listen(0);
  await once(server, 'listening');
  try {
    await fn(server.address().port);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

// Writes bytes straight to the socket: fetch() and http.request() both refuse to
// send the malformed targets and Host values these tests need.
function raw(port, target, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('error', reject);
    socket.on('close', () => resolve(Number(text.split(' ')[1])));
  });
}

test('a malformed request target or Host header gets a 400 and the server keeps serving', async () => {
  await withServer({}, async (port) => {
    assert.equal(await raw(port, '//'), 400);
    assert.equal(await raw(port, '/health', 'a b'), 400);
    assert.equal(await raw(port, 'http://['), 400);
    assert.equal(await raw(port, '/health'), 200);
  });
});

test('a target is never read as a host, so a path prefix cannot disguise a route', async () => {
  await withServer({}, async (port) => {
    assert.equal(await raw(port, '//name/health'), 400);
    assert.equal(await raw(port, '/\\name/health'), 404);
    assert.equal(await raw(port, `http://127.0.0.1:${port}/health`), 200, 'absolute-form targets are valid HTTP');
  });
});

test('an unexpected failure outside a route handler is answered with a masked 500', async () => {
  const accountService = { identify: async () => { throw new Error('database host 10.0.0.5 is down'); } };
  await withServer({ accountService }, async (port) => {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 500);
    assert.equal((await res.json()).error.message, 'Unexpected error');
  });
});

test('a failure after the response has started closes the connection without rejecting', async () => {
  let calls = 0;
  const failing = { ...logger, info: (message) => { if (message === 'Request completed') { calls += 1; throw new Error('log sink failed'); } } };
  await withServer({ logger: failing }, async (port) => {
    await raw(port, '/health').catch(() => {});
    assert.equal(calls, 1);
    await raw(port, '/health').catch(() => {});
    assert.equal(calls, 2, 'the server still accepts requests');
  });
});
