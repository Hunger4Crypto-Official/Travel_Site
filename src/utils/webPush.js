// Web Push for price watches: a member's browser hands us an endpoint at its
// push service, and we post to it when a watched price reaches its target.
//
// The message carries no content. The service worker shows a fixed text, so the
// push service learns nothing about the trip and no payload encryption is
// needed. The sender proves who it is with a VAPID token (RFC 8292).
//
// The endpoint comes from the client, so only the known browser push services
// are accepted, and requests go through the same guarded fetch as webhooks.

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { fetchText } from './httpClient.js';
import { createPublicFetch } from './notifier.js';

const PUSH_HOSTS = /^(fcm\.googleapis\.com|([a-z0-9-]+\.)+(push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com))$/;
const MAX_ENDPOINT_LENGTH = 2048;
const TOKEN_LIFETIME_S = 12 * 3600; // push services accept at most 24 hours
const MESSAGE_LIFETIME_S = 86400; // how long to hold it for a device that is offline

export function isPushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT_LENGTH) return false;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && url.port === '' && PUSH_HOSTS.test(url.hostname);
}

// A new key pair in the form the settings take.
export function generateVapidKeys() {
  const { x, y, d } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
  return { publicKey: point.toString('base64url'), privateKey: d };
}

// Returns null when push is not configured and throws on a configuration that
// could never deliver.
export function createPushSender({
  publicKey = null,
  privateKey = null,
  subject = null,
  fetchImpl = createPublicFetch(),
  timeoutMs = 5000,
  logger = null,
  now = () => Date.now()
} = {}) {
  if (!publicKey && !privateKey) return null;
  const key = readKeyPair(publicKey, privateKey);
  if (!/^(mailto:|https:\/\/)\S+$/.test(subject || '')) {
    throw new Error('VAPID_SUBJECT must be a mailto: or https: address where push services can reach you');
  }

  function token(endpoint) {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now() / 1000) + TOKEN_LIFETIME_S, sub: subject };
    const unsigned = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode(claims)}`;
    return `${unsigned}.${sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  }

  // Never throws. `gone` means the browser dropped the subscription, so the
  // endpoint should be forgotten.
  async function send(endpoint) {
    if (!isPushEndpoint(endpoint)) return { delivered: false, gone: true };
    try {
      await fetchText(endpoint, {
        fetchImpl,
        timeoutMs,
        method: 'POST',
        redirect: 'manual',
        headers: { ttl: String(MESSAGE_LIFETIME_S), urgency: 'normal', authorization: `vapid t=${token(endpoint)}, k=${publicKey}` }
      });
      return { delivered: true, gone: false };
    } catch (err) {
      logger?.warn?.('Push delivery failed (endpoint redacted)', { error: err.message });
      return { delivered: false, gone: err.statusCode === 404 || err.statusCode === 410 };
    }
  }

  return { publicKey, send };
}

function readKeyPair(publicKey, privateKey) {
  try {
    const point = Buffer.from(publicKey, 'base64url');
    if (point.length !== 65 || point[0] !== 4) throw new Error('not an uncompressed P-256 point');
    const jwk = { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') };
    const key = createPrivateKey({ key: { ...jwk, d: privateKey }, format: 'jwk' });
    const probe = Buffer.from('probe');
    if (!verify('sha256', probe, createPublicKey({ key: jwk, format: 'jwk' }), sign('sha256', probe, key))) throw new Error('the keys do not match');
    return key;
  } catch (err) {
    throw new Error('VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be a matching pair; create one with `npm run vapid:keys`', { cause: err });
  }
}
