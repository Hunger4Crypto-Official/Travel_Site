// Best-effort webhook notifier for price-alert notifications.
//
// The target URL is user-provided, so every delivery is gated by an SSRF guard:
// addresses that are not on the public internet are refused as URL literals and
// again after DNS resolution, the connection goes only to an address that was
// checked, and redirects are never followed. Delivery is best-effort: notify()
// never throws. Webhooks are opt-in and off by default.

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIPv6 } from 'node:net';
import { Readable } from 'node:stream';
import { fetchText } from './httpClient.js';

const RESPONSE_MAX_BYTES = 64 * 1024;

// --- IPv4 helpers -----------------------------------------------------------

// Parse a strict dotted-quad IPv4 literal into an array of four 0-255 octets,
// or return null if the string is not a canonical IPv4 address.
export function parseIpv4(host) {
  if (typeof host !== 'string') return null;
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

// Everything that is not a public unicast address.
const blockedIpv4 = blockList('ipv4', [
  ['0.0.0.0', 8], // unspecified, "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // shared address space (carrier NAT, some cloud metadata)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (covers metadata 169.254.169.254)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // protocol assignments (covers metadata 192.0.0.192)
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 3] // multicast, reserved, broadcast
]);

// The ranges that embed an IPv4 address are blocked whole: a public service has
// no reason to be named that way, and unwrapping each form invites mistakes.
const blockedIpv6 = blockList('ipv6', [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['::ffff:0:0', 96], // IPv4-mapped
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // NAT64, local use
  ['2002::', 16], // 6to4
  ['fc00::', 7], // unique-local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local
  ['ff00::', 8] // multicast
]);

function blockList(family, subnets) {
  const list = new BlockList();
  for (const [net, prefix] of subnets) list.addSubnet(net, prefix, family);
  return list;
}

// True when the dotted-quad literal is not a public address. Non-IPv4 input
// returns false.
export function isBlockedIpv4(host) {
  return parseIpv4(host) !== null && blockedIpv4.check(host, 'ipv4');
}

// --- IPv6 helpers -----------------------------------------------------------

// True when the IPv6 literal (already stripped of brackets) is not a public
// address. Non-IPv6 input returns false.
export function isBlockedIpv6(host) {
  return typeof host === 'string' && isIPv6(host) && blockedIpv6.check(host, 'ipv6');
}

// --- SSRF guard -------------------------------------------------------------

// Note on obfuscated IP encodings (decimal 2130706433, hex 0x7f000001, octal
// 0177.0.0.1, short form 127.1): the WHATWG URL parser canonicalizes all of
// these to a dotted quad in parsed.hostname (e.g. 127.0.0.1, 169.254.169.254)
// before we inspect the host, so isBlockedIpv4 already catches them; an
// out-of-range integer makes new URL() throw, which is rejected below. Verified
// by test.
export function isAllowedWebhookUrl(url, { httpsOnly = false } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && (httpsOnly || parsed.protocol !== 'http:')) return false;

  let host = parsed.hostname.toLowerCase();
  // URL keeps IPv6 hosts wrapped in brackets; strip them for literal checks.
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }

  // "localhost." is the same name with an explicit DNS root.
  if (host.endsWith('.')) host = host.slice(0, -1);

  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (isBlockedIpv4(host)) return false;
  if (isBlockedIpv6(host)) return false;

  return true;
}

// A fetch for user-provided URLs that can only reach the public internet. The
// name is resolved once, every address is checked, and the socket connects to
// what was checked, so DNS cannot answer differently in between. It has no
// redirect handling at all: a 3xx is returned as it is.
export function createPublicFetch({ lookup = dns.lookup, isBlocked = (address) => isBlockedIpv4(address) || isBlockedIpv6(address) } = {}) {
  const guardedLookup = (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      if (addresses.length === 0 || addresses.some(({ address }) => isBlocked(address))) {
        return callback(new Error('Target resolves to an address that is not public'));
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };

  return (url, { method = 'GET', headers = {}, body = null, signal } = {}) => new Promise((resolve, reject) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : http;
    // A fresh connection each time: a pooled one would skip the lookup.
    const req = client.request(target, { method, headers, signal, agent: false, lookup: guardedLookup }, (res) => {
      resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        headers: { get: (name) => res.headers[name.toLowerCase()] ?? null },
        body: Readable.toWeb(res)
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

// --- Notifier ---------------------------------------------------------------

export function createNotifier({
  fetchImpl = createPublicFetch(),
  timeoutMs = 5000,
  enabled = false,
  httpsOnly = false,
  logger = null
} = {}) {
  async function notify(target, payload) {
    if (!enabled) return { delivered: false, reason: 'disabled' };
    if (!target) return { delivered: false, reason: 'no-target' };

    if (!isAllowedWebhookUrl(target, { httpsOnly })) {
      logger?.warn?.('Webhook target rejected by SSRF guard (URL redacted)');
      return { delivered: false, reason: 'blocked' };
    }

    try {
      await fetchText(target, {
        fetchImpl,
        timeoutMs,
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        maxBytes: RESPONSE_MAX_BYTES
      });
      return { delivered: true, status: 200 };
    } catch (err) {
      logger?.warn?.('Webhook delivery failed (URL redacted): ' + err.message);
      return { delivered: false, reason: 'error', error: err.message };
    }
  }

  return { notify };
}
