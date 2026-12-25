import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { brand } from '../src/config/brand.js';
import { handleRequest } from '../src/routes/router.js';
import { createWeather } from '../src/enrichment/weather.js';
import { createPlaces } from '../src/enrichment/places.js';
import { createGuides } from '../src/enrichment/guides.js';
import { createPublicHolidays } from '../src/enrichment/publicHolidays.js';
import { createConcierge } from '../src/enrichment/concierge.js';
import { KeyedRateLimiter } from '../src/utils/rateLimit.js';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const engine = {
  search: async () => ({}), flexibleSearch: async () => ({}), readiness: () => ({ ok: true }),
  metricsSnapshot: () => ({}), priceHistorySnapshot: () => ({}), createAlert: () => ({}), listAlerts: () => ({}), deleteAlert: () => ({})
};

// One fake upstream that answers all four keyless sources by URL, the same way
// server.js wires the real fetchJson into every module.
function upstream(overrides = {}) {
  return async (url) => {
    if (url.includes('geocoding-api.open-meteo.com')) {
      if (overrides.geocode) return overrides.geocode(url);
      return { results: [{ name: 'Lisbon', country: 'Portugal', country_code: 'pt', latitude: 38.72, longitude: -9.14, timezone: 'Europe/Lisbon' }] };
    }
    if (url.includes('api.open-meteo.com')) {
      if (overrides.forecast) return overrides.forecast(url);
      return { timezone: 'Europe/Lisbon', daily: { time: ['2026-07-12'], weather_code: [0], temperature_2m_max: [28], temperature_2m_min: [19], precipitation_probability_max: [5], wind_speed_10m_max: [14] } };
    }
    if (url.includes('overpass-api.de')) {
      if (overrides.places) return overrides.places(url);
      return { elements: [{ type: 'node', id: 42, lat: 38.71, lon: -9.13, tags: { name: 'Castelo de S. Jorge', tourism: 'attraction' } }] };
    }
    if (url.includes('wikivoyage.org')) {
      if (overrides.guide) return overrides.guide(url);
      return { query: { pages: [{ title: 'Lisbon', extract: 'Lisbon is the capital of Portugal.' }] } };
    }
    if (url.includes('date.nager.at')) {
      if (overrides.holidays) return overrides.holidays(url);
      return [{ date: '2026-06-10', localName: 'Dia de Portugal', name: 'Portugal Day', countryCode: 'PT', global: true, types: ['Public'] }];
    }
    throw new Error(`Unexpected upstream URL: ${url}`);
  };
}

function makeConcierge({ enabled = true, holidaysEnabled = true, overrides = {} } = {}) {
  const fetchJson = upstream(overrides);
  const weather = createWeather({ fetchJson, enabled });
  const places = createPlaces({ fetchJson, enabled });
  const guides = createGuides({ fetchJson, enabled });
  const holidays = createPublicHolidays({ fetchJson, enabled: holidaysEnabled });
  return createConcierge({ weather, places, guides, holidays, now: () => Date.parse('2026-07-11T12:00:00Z') });
}

async function withServer(concierge, fn, deps = {}) {
  const config = { allowedOrigins: ['*'], requireApiKey: false, apiKeys: [], trustProxyHops: 0 };
  const server = createServer((req, res) => handleRequest(req, res, { engine, brand, logger, config, concierge, ...deps }));
  server.listen(0);
  await once(server, 'listening');
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); await once(server, 'close'); }
}

test('a full concierge briefing composes all four sources', async () => {
  await withServer(makeConcierge(), async (base) => {
    const res = await fetch(`${base}/v1/concierge?city=Lisbon`);
    assert.equal(res.status, 200);
    const { data } = await res.json();
    assert.equal(data.destination.name, 'Lisbon');
    assert.equal(data.destination.countryCode, 'PT');
    assert.equal(data.sections.weather.status, 'ok');
    assert.equal(data.sections.weather.data.days[0].description, 'clear sky');
    assert.equal(data.sections.places.status, 'ok');
    assert.equal(data.sections.places.data.places[0].name, 'Castelo de S. Jorge');
    assert.equal(data.sections.guide.status, 'ok');
    assert.match(data.sections.guide.data.url, /wikivoyage\.org/);
    assert.equal(data.sections.holidays.status, 'ok');
    assert.equal(data.sections.holidays.data.year, 2026);
    assert.equal(data.attribution.length, 4);
  });
});

test('the category query parameter reaches the places source', async () => {
  const seen = [];
  const overrides = { places: (url) => { seen.push(decodeURIComponent(url)); return { elements: [] }; } };
  await withServer(makeConcierge({ overrides }), async (base) => {
    const res = await fetch(`${base}/v1/concierge?city=Lisbon&category=eat`);
    assert.equal(res.status, 200);
    assert.match(seen[0], /amenity"="restaurant/);
    const { data } = await res.json();
    assert.equal(data.sections.places.status, 'ok');
    assert.equal(data.sections.places.data.count, 0);
  });
});

test('one failed source never sinks the briefing (honest per-section status)', async () => {
  const overrides = { places: () => { throw new Error('overpass down'); }, guide: () => ({ query: { pages: [{ missing: true }] } }) };
  await withServer(makeConcierge({ overrides }), async (base) => {
    const res = await fetch(`${base}/v1/concierge?city=Lisbon`);
    assert.equal(res.status, 200);
    const { data } = await res.json();
    assert.equal(data.sections.weather.status, 'ok');
    assert.equal(data.sections.places.status, 'unavailable');
    assert.equal(data.sections.guide.status, 'empty');
    assert.equal(data.sections.holidays.status, 'ok');
    // Attribution only lists sources that actually delivered.
    assert.equal(data.attribution.length, 2);
  });
});

test('an unknown destination is a 404, a missing city a 400, disabled a 404', async () => {
  const overrides = { geocode: () => ({ results: [] }) };
  await withServer(makeConcierge({ overrides }), async (base) => {
    const res = await fetch(`${base}/v1/concierge?city=Nowhereville`);
    assert.equal(res.status, 404);
    assert.match((await res.json()).error.message, /No destination matched/);
  });
  await withServer(makeConcierge(), async (base) => {
    assert.equal((await fetch(`${base}/v1/concierge`)).status, 400);
  });
  await withServer(makeConcierge({ enabled: false }), async (base) => {
    assert.equal((await fetch(`${base}/v1/concierge?city=Lisbon`)).status, 404);
  });
  await withServer(null, async (base) => {
    assert.equal((await fetch(`${base}/v1/concierge?city=Lisbon`)).status, 404);
  });
});

test('a geocoding outage surfaces as an honest 502 and bad input as 400', async () => {
  const overrides = { geocode: () => { throw new Error('meteo down'); } };
  await withServer(makeConcierge({ overrides }), async (base) => {
    const res = await fetch(`${base}/v1/concierge?city=Lisbon`);
    assert.equal(res.status, 502);
    assert.match((await res.json()).error.message, /Destination lookup is unavailable/);
  });
  await withServer(makeConcierge(), async (base) => {
    const res = await fetch(`${base}/v1/concierge?city=nope&category=bogus`);
    assert.equal(res.status, 400);
  });
});

test('the service index and 404 route list advertise the concierge', async () => {
  await withServer(makeConcierge(), async (base) => {
    const index = await (await fetch(`${base}/`, { headers: { accept: 'application/json' } })).json();
    assert.equal(index.data.endpoints.concierge, '/v1/concierge?city=Lisbon');
    const missing = await (await fetch(`${base}/v1/definitely-not-a-route`)).json();
    assert.ok(missing.error.details.availableRoutes.includes('/v1/concierge'));
  });
});

test('repeated and simultaneous briefings share one upstream call per source', async () => {
  const urls = [];
  const fake = upstream();
  const fetchJson = async (url) => { urls.push(url); await new Promise((resolve) => setImmediate(resolve)); return fake(url); };
  let clock = Date.parse('2026-07-11T12:00:00Z');
  const options = { fetchJson, enabled: true, now: () => clock };
  const concierge = createConcierge({
    weather: createWeather(options), places: createPlaces(options), guides: createGuides(options), holidays: createPublicHolidays(options), now: () => clock
  });
  await withServer(concierge, async (base) => {
    const get = (city) => fetch(`${base}/v1/concierge?city=${city}`).then((res) => res.json());
    const [first] = await Promise.all([get('Lisbon'), get('Lisbon'), get('lisbon')]);
    await get('LISBON');
    assert.equal(new Set(urls).size, urls.length, urls.join('\n'));
    const before = urls.length;

    // Weather goes stale within hours; the destination and the rest do not.
    clock += 2 * 3600000;
    const later = await get('Lisbon');
    assert.deepEqual(urls.slice(before).map((url) => new URL(url).host), ['api.open-meteo.com']);
    assert.ok(later.data.sections.weather.data.fetchedAt > first.data.sections.weather.data.fetchedAt);
    assert.equal(later.data.sections.guide.data.fetchedAt, first.data.sections.guide.data.fetchedAt);
  });
});

test('a failed source is tried again on the next request', async () => {
  let calls = 0;
  const overrides = { guide: () => { calls += 1; if (calls === 1) throw new Error('down'); return { query: { pages: [{ title: 'Lisbon', extract: 'Back.' }] } }; } };
  await withServer(makeConcierge({ overrides }), async (base) => {
    const status = async () => (await (await fetch(`${base}/v1/concierge?city=Lisbon`)).json()).data.sections.guide.status;
    assert.equal(await status(), 'unavailable');
    assert.equal(await status(), 'ok');
  });
});

test('concierge and holidays share a per-IP limit; invalid requests do not use it up', async () => {
  const holidays = createPublicHolidays({ fetchJson: upstream(), enabled: true });
  const enrichmentLimiter = new KeyedRateLimiter({ capacity: 2, refillPerMinute: 2 });
  await withServer(makeConcierge(), async (base) => {
    assert.equal((await fetch(`${base}/v1/concierge`)).status, 400);
    assert.equal((await fetch(`${base}/v1/concierge?city=Lisbon`)).status, 200);
    assert.equal((await fetch(`${base}/v1/holidays?country=PT&year=2026`)).status, 200);
    const limited = await fetch(`${base}/v1/concierge?city=Lisbon`);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '30');
    assert.equal((await fetch(`${base}/v1/holidays?country=PT&year=2026`)).status, 429);
  }, { holidays, enrichmentLimiter });
});

test('the service worker may fetch from this origin, or it could never install', async () => {
  const assets = { '/sw.js': '// worker', '/icon.svg': '<svg/>' };
  await withServer(null, async (base) => {
    assert.match((await fetch(`${base}/sw.js`)).headers.get('content-security-policy'), /connect-src 'self'/);
    assert.doesNotMatch((await fetch(`${base}/icon.svg`)).headers.get('content-security-policy'), /connect-src/);
  }, { assets });
});

test('trip dates and a chosen place reach the briefing, and nonsense in them is a 400', async () => {
  const town = (id, admin1) => ({ id, name: 'Springfield', admin1, country: 'United States', country_code: 'US', latitude: id, longitude: 1 });
  await withServer(makeConcierge({ overrides: { geocode: () => ({ results: [town(1, 'Missouri'), town(2, 'Illinois')] }) } }), async (base) => {
    const ask = (rest) => fetch(`${base}/v1/concierge?city=Springfield${rest}`);
    const { data } = await (await ask('&place=2&from=2027-01-02&to=2027-01-05')).json();
    assert.equal(data.destination.region, 'Illinois');
    assert.equal(data.destination.alternatives[0].region, 'Missouri');
    assert.deepEqual(data.stay, { from: '2027-01-02', to: '2027-01-05' });
    assert.ok(Array.isArray(data.sections.holidays.data.duringStay));
    assert.deepEqual((await (await ask('&from=2027-01-02')).json()).data.stay, { from: '2027-01-02', to: '2027-01-02' });
    for (const bad of ['&place=../x', '&from=soon', '&from=2027-01-05&to=2027-01-02', '&from=2027-01-01&to=2029-01-01']) assert.equal((await ask(bad)).status, 400, bad);
    assert.equal((await ask('&place=99')).status, 404);
  });
});

test('a followed provider link is reported to the engine, within the write limit', async () => {
  const clicks = [];
  const engine = { recordClick: (body) => { clicks.push(body); return { recorded: true }; } };
  let left = 1;
  const writeLimiter = { consume: (key) => { assert.match(key, /^click:/); left -= 1; return left >= 0; }, retryAfterSeconds: () => 1 };
  const server = createServer((req, res) => handleRequest(req, res, { engine, brand, logger, writeLimiter, config: { allowedOrigins: ['*'], requireApiKey: false, apiKeys: [], trustProxyHops: 0 } }));
  server.listen(0);
  await once(server, 'listening');
  try {
    const click = () => fetch(`http://127.0.0.1:${server.address().port}/v1/clicks`, { method: 'POST', body: '{"type":"flights","provider":"p"}' });
    assert.equal((await click()).status, 200);
    assert.equal((await click()).status, 429);
    assert.deepEqual(clicks, [{ type: 'flights', provider: 'p' }]);
  } finally { server.close(); await once(server, 'close'); }
});
