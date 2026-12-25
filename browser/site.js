// The whole site in this process, with the real pages, services, and in-memory
// stores, and stand-ins only for the outside: travel sources, the concierge's
// upstreams, and email. Nothing here reaches the network.
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { brand } from '../src/config/brand.js';
import { loadConfig } from '../src/config/env.js';
import { createStorage } from '../src/data/storage.js';
import { AccountService } from '../src/accounts/accountService.js';
import { MemberData } from '../src/accounts/memberData.js';
import { createDeviceTokens, createResetTokens, createSessionManager } from '../src/accounts/sessions.js';
import { createBillingService } from '../src/billing/index.js';
import { createBookingService } from '../src/booking/index.js';
import { TravelEngine } from '../src/engine/travelEngine.js';
import { normalizeOffer } from '../src/engine/normalizers.js';
import { createConcierge } from '../src/enrichment/concierge.js';
import { createGuides } from '../src/enrichment/guides.js';
import { createPlaces } from '../src/enrichment/places.js';
import { createPublicHolidays } from '../src/enrichment/publicHolidays.js';
import { createWeather } from '../src/enrichment/weather.js';
import { createLoyaltyService } from '../src/loyalty/index.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { handleRequest } from '../src/routes/router.js';

const page = (name) => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
export const isoAhead = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

// A source that sells through its own site. It answers for flights only.
export function partnerProvider({ fail = false, ...over } = {}) {
  return {
    name: 'travelpayouts', ready: true, timeoutMs: 1000, supports: (type) => type === 'flights', status: () => ({ provider: 'travelpayouts', ready: true, supports: ['flights'] }),
    async search(type) {
      if (fail) throw new Error('down');
      return [normalizeOffer({ type, provider: 'travelpayouts', id: 'tp-1', title: 'LAX → JFK', price: { total: 212, currency: 'USD', estimated: true }, freshness: 'cached', deepLink: 'https://www.aviasales.com/search/X1?t=1&marker=7', affiliateId: '7', ...over })];
    }
  };
}

const town = (id, name, admin1, country, code) => ({ id, name, admin1, country, country_code: code, latitude: id, longitude: 1, timezone: 'UTC' });

async function upstream(url) {
  if (url.includes('geocoding')) {
    return /Springfield/i.test(url)
      ? { results: [town(1, 'Springfield', 'Missouri', 'United States', 'US'), town(2, 'Springfield', 'Illinois', 'United States', 'US')] }
      : { results: [town(3, decodeURIComponent(url.match(/name=([^&]*)/)[1]), 'Lisboa', 'Portugal', 'PT')] };
  }
  if (url.includes('open-meteo')) {
    const time = Array.from({ length: Number(url.match(/forecast_days=(\d+)/)[1]) }, (_, i) => isoAhead(i));
    return { timezone: 'UTC', daily: { time, weather_code: time.map(() => 61), temperature_2m_max: time.map(() => 18), temperature_2m_min: time.map(() => 11), precipitation_probability_max: time.map(() => 70), wind_speed_10m_max: time.map(() => 22) } };
  }
  if (url.includes('overpass')) return { elements: [{ type: 'node', id: 42, lat: 1, lon: 1, tags: { name: 'City Museum', tourism: 'museum', website: 'https://museum.example', opening_hours: 'Tu-Su 10:00-18:00' } }] };
  if (url.includes('wikivoyage')) return { query: { pages: [{ title: 'Lisbon', extract: 'A city on seven hills.' }] } };
  return [{ date: isoAhead(6), localName: 'Town Day', name: 'Town Day', global: true, types: ['Public'] }, { date: isoAhead(60), localName: 'Spring Day', name: 'Spring Day', global: false, types: ['Public'] }]
    .filter((holiday) => url.includes(`/${holiday.date.slice(0, 4)}/`));
}

export async function openSite({ providers = [new MockProvider({ name: 'the-travel-club-demo' })], email = true, concierge: conciergeOn = true } = {}) {
  const config = { ...loadConfig({}), sessionTtlMs: 3600000 };
  const storage = await createStorage({});
  const sent = [];
  const errors = [];
  const logger = { debug() {}, info() {}, warn() {}, error: (...args) => errors.push(args) };
  const engine = new TravelEngine({ providers, alertStore: storage.watches, logger });
  const sessionSecret = 'browser-test-session-secret';
  const server = createServer((req, res) => handleRequest(req, res, deps));
  let port = 0;
  const base = () => `http://localhost:${port}`;
  const accountService = new AccountService({
    store: storage.accounts,
    sessions: createSessionManager({ secret: sessionSecret }),
    deviceTokens: createDeviceTokens({ secret: sessionSecret }),
    resetTokens: createResetTokens({ secret: sessionSecret }),
    mailer: email ? { send: async (message) => { sent.push(message); } } : null
  });
  const loyaltyService = createLoyaltyService(config, storage.accounts, storage);
  const billingService = createBillingService(config, storage.accounts, { logger });
  const offerSecret = 'browser-test-offer-secret';
  const enabled = conciergeOn;
  const holidays = createPublicHolidays({ fetchJson: upstream, enabled });
  const deps = {
    engine, brand, logger, config, storage, accountService, loyaltyService, billingService, offerSecret, holidays,
    bookingService: createBookingService(config, { loyalty: loyaltyService, offerSecret, store: storage.orders, transaction: storage.transaction }),
    memberData: new MemberData({ accountService, storage, billingService, retentionDays: 1 }),
    idempotencyStore: storage.idempotency,
    concierge: createConcierge({ weather: createWeather({ fetchJson: upstream, enabled }), places: createPlaces({ fetchJson: upstream, enabled }), guides: createGuides({ fetchJson: upstream, enabled }), holidays }),
    pages: { app: page('app.html'), admin: page('admin.html'), privacy: page('privacy.html'), terms: page('terms.html') },
    assets: { '/manifest.webmanifest': page('manifest.webmanifest'), '/sw.js': page('sw.js'), '/icon.svg': page('icon.svg') }
  };
  const start = async () => { server.listen(port, '127.0.0.1'); await once(server, 'listening'); port = server.address().port; };
  // Really stops answering, which also cuts off the service worker.
  const stop = async () => { server.close(); server.closeAllConnections(); if (server.listening) await once(server, 'close'); };
  await start();
  accountService.appUrl = base();
  return { base: base(), engine, storage, sent, errors, start, stop };
}
