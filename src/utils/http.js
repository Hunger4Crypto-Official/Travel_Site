import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { isIPv6 } from 'node:net';

export function createRequestContext(req) {
  return {
    requestId: req.headers['x-request-id'] || randomUUID(),
    startedAt: Date.now()
  };
}

export function responseHeaders({ requestId, origin, allowedOrigins = [] }) {
  const headers = {
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'content-type, x-request-id, x-api-key, authorization, idempotency-key',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'vary': 'Origin',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'x-request-id': requestId
  };

  if (allowedOrigins.includes('*')) {
    // Header-based auth (no cookies), so a literal wildcard is safe and avoids
    // reflecting an arbitrary Origin back to the caller.
    headers['access-control-allow-origin'] = '*';
  } else if (isOriginAllowed(origin, allowedOrigins)) {
    headers['access-control-allow-origin'] = origin;
  }

  return headers;
}

export function isOriginAllowed(origin, allowedOrigins = []) {
  if (!origin) return false;
  return allowedOrigins.includes('*') || allowedOrigins.includes(origin);
}

export function authenticate(req, { requireApiKey = false, apiKeys = [] } = {}) {
  if (!requireApiKey) return { ok: true, principal: 'anonymous' };
  const headerKey = req.headers['x-api-key'];
  const authorization = req.headers.authorization || '';
  const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7) : null;
  const presented = headerKey || bearer;
  if (!presented) return { ok: false, statusCode: 401, message: 'Authentication required' };

  const matched = apiKeys.some((key) => safeEqual(key, presented));
  return matched
    ? { ok: true, principal: `api-key:${fingerprint(presented)}` }
    : { ok: false, statusCode: 403, message: 'Forbidden' };
}

// What an address counts as in a per-address limit. One IPv6 connection usually
// controls all addresses that share its first 64 bits, so those count as one. An
// IPv4 address that a dual-stack socket reports as ::ffff:a.b.c.d is that IPv4
// address. Some proxies add the port, which changes with every connection.
export function addressKey(address) {
  const bare = address.replace(/^\[(.*)\](?::\d+)?$/, '$1').replace(/^(\d+(?:\.\d+){3}):\d+$/, '$1');
  if (!isIPv6(bare)) return bare;
  const groups = ipv6Groups(bare);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return groups.slice(6).flatMap((group) => [group >> 8, group & 255]).join('.');
  }
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(':')}::/64`;
}

// The eight numbers of a valid IPv6 address, however it is written.
function ipv6Groups(address) {
  const [head, tail] = address
    .replace(/%.*$/, '')
    .replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) => `${(a * 256 + Number(b)).toString(16)}:${(c * 256 + Number(d)).toString(16)}`)
    .split('::')
    .map((part) => part.split(':').filter(Boolean).map((group) => Number.parseInt(group, 16)));
  return tail ? [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail] : head;
}

function safeEqual(expected, actual) {
  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(actual);
  if (expectedBuffer.length !== actualBuffer.length) return false;
  return timingSafeEqual(expectedBuffer, actualBuffer);
}

// Non-reversible short fingerprint so a principal can be correlated in logs
// without exposing any characters of the real API key.
function fingerprint(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}
