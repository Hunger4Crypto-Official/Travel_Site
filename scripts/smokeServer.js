// Checks a running server from the outside: the pages and routes that need no
// credentials answer, and requests no client library would send get a 400 and
// leave it running. CI runs it against the built image, and test/server.test.js
// against server.js in production mode.
//
//   node scripts/smokeServer.js http://127.0.0.1:3000
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { pathToFileURL } from 'node:url';

const ROUTES = [
  ['/health', 200, /"ok": true/],
  ['/ready', 200, /"storage"/],
  ['/', 200, /"documentation": "\/openapi\.yaml"/],
  ['/app', 200, /<html/],
  ['/admin', 200, /<html/],
  ['/privacy', 200, /<html/],
  ['/terms', 200, /<html/],
  ['/sw.js', 200, /addEventListener/],
  ['/manifest.webmanifest', 200, /"start_url"/],
  ['/icon.svg', 200, /<svg/],
  ['/openapi.yaml', 200, /^openapi:/],
  ['/v1/trust', 200, /"commitments"/],
  ['/v1/airport/info?code=LAX', 200, /Los Angeles/],
  ['/v1/orders', 401, /Sign in/],
  ['/v1/flights/search?from=LAX&to=JFK&date=2020-01-01', 400, /date/],
  ['/no-such-route', 404, /Route not found/]
];

// Written to the socket as they are: fetch would tidy them up or refuse them.
const MALFORMED = [
  ['an empty authority', 'GET // HTTP/1.1\r\nHost: localhost\r\n\r\n'],
  ['a path that reads as a host', 'GET //name/health HTTP/1.1\r\nHost: localhost\r\n\r\n'],
  ['a Host header that is not a host', 'GET /health HTTP/1.1\r\nHost: a b\r\n\r\n'],
  ['an absolute target without a host', 'GET http:// HTTP/1.1\r\nHost: localhost\r\n\r\n'],
  ['a body that is not JSON', 'POST /v1/auth/login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 1\r\n\r\n{'],
  ['something that is not HTTP', 'hello\r\n\r\n']
];

export async function smokeServer(base) {
  for (const [path, status, body] of ROUTES) {
    const res = await fetch(base + path);
    assert.equal(res.status, status, path);
    assert.match(await res.text(), body, path);
  }
  for (const [name, request] of MALFORMED) {
    assert.match(await send(base, request), /^HTTP\/1\.1 400 /, name);
    assert.equal((await fetch(`${base}/health`)).status, 200, `alive after ${name}`);
  }
  return ROUTES.length + MALFORMED.length;
}

function send(base, request) {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(base);
    let answer = '';
    const socket = connect(Number(port), hostname, () => socket.write(request));
    socket.setEncoding('utf8').setTimeout(5000, () => socket.destroy(new Error('no answer')));
    socket.on('data', (chunk) => {
      answer += chunk;
      if (answer.includes('\r\n\r\n')) socket.end();
    });
    socket.on('error', reject).on('close', () => resolve(answer));
  });
}

if (process.argv[2] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(`${await smokeServer(process.argv[2])} checks passed against ${process.argv[2]}`);
}
