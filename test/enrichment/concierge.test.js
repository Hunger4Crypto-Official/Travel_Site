import test from 'node:test';
import assert from 'node:assert/strict';
import { createConcierge } from '../../src/enrichment/concierge.js';
import { createGuides } from '../../src/enrichment/guides.js';
import { createWeather } from '../../src/enrichment/weather.js';

// All source modules are small fakes honoring the injected contracts; the
// concierge never imports its siblings and these tests never touch the
// network. Each fake records its calls and its `result` option may be a
// value, or a function (which may throw) for failure scenarios.

const FIXED_NOW = Date.UTC(2026, 6, 4, 12, 0, 0); // 2026-07-04T12:00:00Z

function sampleGeo(overrides = {}) {
  return {
    name: 'Vienna',
    country: 'Austria',
    countryCode: 'AT',
    latitude: 48.21,
    longitude: 16.37,
    timezone: 'Europe/Vienna',
    ...overrides
  };
}

function resolveResult(result) {
  return typeof result === 'function' ? result() : result;
}

function fakeWeather({ enabled = true, geocodeResult = sampleGeo(), forecastResult = null } = {}) {
  const geocodeCalls = [];
  const forecastCalls = [];
  return {
    enabled,
    geocodeCalls,
    forecastCalls,
    async geocode(city) {
      geocodeCalls.push(city);
      return resolveResult(geocodeResult);
    },
    async forecast(latitude, longitude, options) {
      forecastCalls.push({ latitude, longitude, options });
      return resolveResult(forecastResult);
    }
  };
}

function fakePlaces({ enabled = true, result = null } = {}) {
  const calls = [];
  return {
    enabled,
    calls,
    async nearby(latitude, longitude, options) {
      calls.push({ latitude, longitude, options });
      return resolveResult(result);
    }
  };
}

function fakeGuides({ enabled = true, result = null } = {}) {
  const calls = [];
  return {
    enabled,
    calls,
    async guide(destination) {
      calls.push(destination);
      return resolveResult(result);
    }
  };
}

function fakeHolidays({ enabled = true, result = null } = {}) {
  const calls = [];
  return {
    enabled,
    calls,
    async holidays(countryCode, year) {
      calls.push({ countryCode, year });
      return typeof result === 'function' ? result(countryCode, year) : result;
    }
  };
}

test('defaults produce a disabled concierge: lookup() returns null', async () => {
  const concierge = createConcierge();
  assert.equal(concierge.enabled, false);
  assert.equal(await concierge.lookup('Vienna'), null);
});

test('disabled when the weather module itself is disabled', async () => {
  const weather = fakeWeather({ enabled: false });
  const concierge = createConcierge({ weather });
  assert.equal(concierge.enabled, false);
  assert.equal(await concierge.lookup('Vienna'), null);
  // A disabled concierge never even geocodes.
  assert.equal(weather.geocodeCalls.length, 0);
});

test('a geocode error propagates untouched with its statusCode intact', async () => {
  const upstream = new Error('Weather is unavailable right now. Please try again later.');
  upstream.statusCode = 502;
  const weather = fakeWeather({ geocodeResult: () => { throw upstream; } });
  const concierge = createConcierge({ weather });

  await assert.rejects(() => concierge.lookup('Vienna'), (err) => {
    assert.equal(err, upstream); // the very same instance, not a rewrap
    assert.equal(err.statusCode, 502);
    return true;
  });
});

test('a geocode miss becomes a 404 with a friendly message', async () => {
  const weather = fakeWeather({ geocodeResult: null });
  const concierge = createConcierge({ weather });

  await assert.rejects(() => concierge.lookup('Atlantis'), (err) => {
    assert.equal(err.statusCode, 404);
    assert.equal(err.message, 'No destination matched that name. Try a nearby major city.');
    return true;
  });
});

test('full briefing: all four sections ok, upstream attribution used verbatim', async () => {
  const forecastData = { source: 'open-meteo', latitude: 48.21, longitude: 16.37, timezone: 'Europe/Vienna', days: [], fetchedAt: 'x' };
  const placesData = { source: 'overpass', attribution: 'Custom places credit', category: 'eat', radiusM: 2000, count: 1, places: [{}], fetchedAt: 'x' };
  const guideData = { source: 'wikivoyage', attribution: 'Custom guide credit', title: 'Vienna', summary: 'Waltz on.', url: 'https://example.test', fetchedAt: 'x' };
  const holidaysData = { source: 'nager', countryCode: 'AT', year: 2026, holidays: [{ date: '2026-10-26', name: 'National Day' }], fetchedAt: 'x' };

  const weather = fakeWeather({ forecastResult: forecastData });
  const places = fakePlaces({ result: placesData });
  const guides = fakeGuides({ result: guideData });
  const holidays = fakeHolidays({ result: (_country, year) => (year === 2026 ? holidaysData : null) });
  const concierge = createConcierge({ weather, places, guides, holidays, now: () => FIXED_NOW });
  assert.equal(concierge.enabled, true);

  const briefing = await concierge.lookup('  vienna  ', { category: 'eat' });

  // Destination echoes the raw query plus the geocoded facts.
  assert.deepEqual(briefing.destination, {
    query: '  vienna  ',
    id: null,
    name: 'Vienna',
    region: null,
    country: 'Austria',
    countryCode: 'AT',
    latitude: 48.21,
    longitude: 16.37,
    timezone: 'Europe/Vienna',
    alternatives: []
  });

  assert.deepEqual(briefing.sections.weather, { status: 'ok', data: forecastData });
  assert.deepEqual(briefing.sections.places, { status: 'ok', data: placesData });
  assert.deepEqual(briefing.sections.guide, { status: 'ok', data: guideData });
  assert.deepEqual(briefing.sections.holidays, { status: 'ok', data: { ...holidaysData, from: '2026-07-04', count: 1 } });

  // Attribution honors upstream strings and keeps the fixed order.
  assert.deepEqual(briefing.attribution, [
    'Weather by Open-Meteo.com',
    'Custom places credit',
    'Custom guide credit',
    'Public holidays from Nager.Date'
  ]);

  assert.equal(briefing.fetchedAt, new Date(FIXED_NOW).toISOString());

  // Each source was called with the values the contract promises.
  assert.equal(weather.geocodeCalls[0], '  vienna  ');
  assert.deepEqual(weather.forecastCalls[0], { latitude: 48.21, longitude: 16.37, options: {} });
  assert.deepEqual(places.calls[0], { latitude: 48.21, longitude: 16.37, options: { category: 'eat' } });
  assert.deepEqual(guides.calls[0], 'Vienna');
  assert.deepEqual(holidays.calls[0], { countryCode: 'AT', year: 2026 });
});

test('attribution falls back to standard credits when sources omit theirs', async () => {
  const weather = fakeWeather({ forecastResult: { days: [] } });
  const places = fakePlaces({ result: { count: 0, places: [] } }); // no attribution field
  const guides = fakeGuides({ result: { title: 'Vienna', attribution: 42 } }); // non-string
  const holidays = fakeHolidays({ result: { holidays: [{ date: '2026-12-25' }] } });
  const concierge = createConcierge({ weather, places, guides, holidays, now: () => FIXED_NOW });

  const briefing = await concierge.lookup('Vienna');

  assert.deepEqual(briefing.attribution, [
    'Weather by Open-Meteo.com',
    'Map data (c) OpenStreetMap contributors (ODbL 1.0)',
    'Guide text from Wikivoyage, CC BY-SA 4.0',
    'Public holidays from Nager.Date'
  ]);
});

test('category defaults to see when no options are passed', async () => {
  const weather = fakeWeather();
  const places = fakePlaces({ result: { count: 0 } });
  const concierge = createConcierge({ weather, places });

  await concierge.lookup('Vienna');

  assert.deepEqual(places.calls[0].options, { category: 'see' });
});

test('fulfilled-null sources become empty sections and earn no attribution', async () => {
  const weather = fakeWeather({ forecastResult: null });
  const places = fakePlaces({ result: null });
  const guides = fakeGuides({ result: null });
  const holidays = fakeHolidays({ result: null });
  const concierge = createConcierge({ weather, places, guides, holidays, now: () => FIXED_NOW });

  const briefing = await concierge.lookup('Vienna');

  assert.deepEqual(briefing.sections.weather, { status: 'empty', data: null });
  assert.deepEqual(briefing.sections.places, { status: 'empty', data: null });
  assert.deepEqual(briefing.sections.guide, { status: 'empty', data: null });
  assert.deepEqual(briefing.sections.holidays, { status: 'empty', data: null });
  assert.deepEqual(briefing.attribution, []);
});

test('rejected sources become unavailable sections without sinking the briefing', async () => {
  // Four distinct rejection reasons exercise every message branch:
  //   - Error with a real message: surfaced verbatim
  //   - falsy reason (null): generic message
  //   - object without a message string: generic message
  //   - Error with an empty message: generic message
  const weather = fakeWeather({ forecastResult: () => { throw new Error('Forecast melted'); } });
  const places = fakePlaces({ result: () => { throw null; } });
  const guides = fakeGuides({ result: () => { throw { code: 'EWEIRD' }; } });
  const holidays = fakeHolidays({ result: () => { throw new Error(''); } });
  const concierge = createConcierge({ weather, places, guides, holidays, now: () => FIXED_NOW });

  const briefing = await concierge.lookup('Vienna');

  assert.deepEqual(briefing.sections.weather, {
    status: 'unavailable',
    data: null,
    message: 'Forecast melted'
  });
  assert.deepEqual(briefing.sections.places, {
    status: 'unavailable',
    data: null,
    message: 'This source is unavailable right now.'
  });
  assert.deepEqual(briefing.sections.guide, {
    status: 'unavailable',
    data: null,
    message: 'This source is unavailable right now.'
  });
  assert.deepEqual(briefing.sections.holidays, {
    status: 'unavailable',
    data: null,
    message: 'This source is unavailable right now.'
  });
  assert.deepEqual(briefing.attribution, []);
  // The briefing itself still stands even though every garnish failed.
  assert.equal(briefing.destination.name, 'Vienna');
});

test('one failed garnish leaves the other sections intact', async () => {
  const weather = fakeWeather({ forecastResult: { days: [] } });
  const places = fakePlaces({ result: () => { throw new Error('Overpass timed out'); } });
  const guides = fakeGuides({ result: { title: 'Vienna', attribution: 'Guide credit' } });
  const concierge = createConcierge({ weather, places, guides });

  const briefing = await concierge.lookup('Vienna');

  assert.equal(briefing.sections.weather.status, 'ok');
  assert.equal(briefing.sections.places.status, 'unavailable');
  assert.equal(briefing.sections.places.message, 'Overpass timed out');
  assert.equal(briefing.sections.guide.status, 'ok');
  assert.equal(briefing.sections.holidays.status, 'disabled');
  // Places contributed nothing, so it earns no attribution slot.
  assert.deepEqual(briefing.attribution, ['Weather by Open-Meteo.com', 'Guide credit']);
});

test('absent garnish modules yield disabled sections', async () => {
  const weather = fakeWeather({ forecastResult: { days: [] } });
  const concierge = createConcierge({ weather });

  const briefing = await concierge.lookup('Vienna');

  assert.deepEqual(briefing.sections.places, { status: 'disabled', data: null });
  assert.deepEqual(briefing.sections.guide, { status: 'disabled', data: null });
  assert.deepEqual(briefing.sections.holidays, { status: 'disabled', data: null });
  assert.deepEqual(briefing.attribution, ['Weather by Open-Meteo.com']);
});

test('switched-off garnish modules yield disabled sections and are never called', async () => {
  const weather = fakeWeather({ forecastResult: { days: [] } });
  const places = fakePlaces({ enabled: false, result: { count: 3 } });
  const guides = fakeGuides({ enabled: false, result: { title: 'x' } });
  const holidays = fakeHolidays({ enabled: false, result: { count: 1 } });
  const concierge = createConcierge({ weather, places, guides, holidays });

  const briefing = await concierge.lookup('Vienna');

  assert.deepEqual(briefing.sections.places, { status: 'disabled', data: null });
  assert.deepEqual(briefing.sections.guide, { status: 'disabled', data: null });
  assert.deepEqual(briefing.sections.holidays, { status: 'disabled', data: null });
  assert.equal(places.calls.length, 0);
  assert.equal(guides.calls.length, 0);
  assert.equal(holidays.calls.length, 0);
});

test('enabled holidays with no countryCode: unavailable, module never called', async () => {
  const weather = fakeWeather({ geocodeResult: sampleGeo({ countryCode: null }) });
  const holidays = fakeHolidays({ result: { count: 1 } });
  const concierge = createConcierge({ weather, holidays });

  const briefing = await concierge.lookup('Vienna');

  assert.deepEqual(briefing.sections.holidays, {
    status: 'unavailable',
    data: null,
    message: 'No country code is known for this destination.'
  });
  assert.equal(holidays.calls.length, 0);
});

test('enabled holidays with an empty countryCode string: unavailable, module never called', async () => {
  const weather = fakeWeather({ geocodeResult: sampleGeo({ countryCode: '' }) });
  const holidays = fakeHolidays({ result: { count: 1 } });
  const concierge = createConcierge({ weather, holidays });

  const briefing = await concierge.lookup('Vienna');

  assert.deepEqual(briefing.sections.holidays, {
    status: 'unavailable',
    data: null,
    message: 'No country code is known for this destination.'
  });
  assert.equal(holidays.calls.length, 0);
});

test('the holidays year comes from the injected clock, not the wall clock', async () => {
  const future = Date.UTC(2031, 11, 31, 23, 59, 59);
  const weather = fakeWeather();
  const holidays = fakeHolidays({ result: { holidays: [] } });
  const concierge = createConcierge({ weather, holidays, now: () => future });

  const briefing = await concierge.lookup('Vienna');

  // One second to midnight UTC is already New Year's Day in Vienna.
  assert.deepEqual(holidays.calls[0], { countryCode: 'AT', year: 2032 });
  assert.equal(briefing.fetchedAt, new Date(future).toISOString());
});

test('uses the default clock for fetchedAt when now is not injected', async () => {
  const before = Date.now();
  const concierge = createConcierge({ weather: fakeWeather() });
  const briefing = await concierge.lookup('Vienna');
  const stamp = Date.parse(briefing.fetchedAt);
  assert.ok(stamp >= before && stamp <= Date.now());
});

// Dates as the holidays module returns them, for whichever year is asked for.
const portugal = (year) => ['01-01', '04-03', '04-05', '04-25', '05-01', '06-04', '06-10', '08-15', '10-05', '11-01', '12-01', '12-08', '12-25']
  .map((day) => ({ date: `${year}-${day}`, name: day }));

async function holidaysOn(isoTime, { timezone = 'Europe/Lisbon', result = (_country, year) => ({ year, holidays: portugal(year) }) } = {}) {
  const holidays = fakeHolidays({ result });
  const weather = fakeWeather({ geocodeResult: sampleGeo({ countryCode: 'PT', timezone }) });
  const concierge = createConcierge({ weather, holidays, now: () => Date.parse(isoTime) });
  const { sections } = await concierge.lookup('Lisbon');
  return { section: sections.holidays, dates: (sections.holidays.data?.holidays || []).map((holiday) => holiday.date), years: holidays.calls.map((call) => call.year) };
}

test('in December the next holidays are Christmas and then next year, never past ones', async () => {
  const { dates, years, section } = await holidaysOn('2026-12-23T10:00:00Z');
  assert.deepEqual(dates.slice(0, 3), ['2026-12-25', '2027-01-01', '2027-04-03']);
  assert.deepEqual(years, [2026, 2027]);
  assert.equal(section.data.from, '2026-12-23');
});

test('in January only that year is needed, and a holiday counts on the day itself', async () => {
  const { dates, years } = await holidaysOn('2027-01-01T10:00:00Z');
  assert.equal(dates[0], '2027-01-01');
  assert.deepEqual(years, [2027]);
});

test('today is the date at the destination, not in UTC', async () => {
  // Already New Year's Day in Auckland, still December 31 in UTC and Honolulu.
  assert.equal((await holidaysOn('2026-12-31T20:00:00Z', { timezone: 'Pacific/Auckland' })).section.data.from, '2027-01-01');
  assert.equal((await holidaysOn('2027-01-01T05:00:00Z', { timezone: 'Pacific/Honolulu' })).section.data.from, '2026-12-31');
  assert.equal((await holidaysOn('2026-12-31T20:00:00Z', { timezone: 'Not/AZone' })).section.data.from, '2026-12-31');
  assert.equal((await holidaysOn('2026-12-31T20:00:00Z', { timezone: null })).section.data.from, '2026-12-31');
});

test('a next year that is not published yet does not hide what is left of this one', async () => {
  const result = (_country, year) => { if (year === 2027) throw new Error('404'); return { year, holidays: portugal(year) }; };
  assert.deepEqual((await holidaysOn('2026-12-23T10:00:00Z', { result })).dates, ['2026-12-25']);
  // Nothing ahead at all is an empty section, not an empty card.
  assert.deepEqual((await holidaysOn('2026-12-26T10:00:00Z', { result })).section, { status: 'empty', data: null });
});

test('with the dates of a trip, the briefing looks further ahead and flags holidays during the stay', async () => {
  const stay = { from: '2027-12-24', to: '2028-01-02' };
  const lookup = async (result) => {
    const weather = fakeWeather({ geocodeResult: sampleGeo({ countryCode: 'PT', region: 'Lisboa', others: [{ id: '7', name: 'Lisbon', region: 'Ohio', country: 'United States', latitude: 1 }, { id: null, name: 'x' }] }) });
    const concierge = createConcierge({ weather, holidays: fakeHolidays({ result }), now: () => Date.parse('2026-12-23T10:00:00Z') });
    return { weather, briefing: await concierge.lookup('Lisbon', { stay }) };
  };
  const { weather, briefing } = await lookup((_country, year) => ({ year, holidays: portugal(year) }));
  assert.deepEqual(weather.forecastCalls[0].options, { days: 10 });
  assert.deepEqual(briefing.stay, stay);
  assert.deepEqual(briefing.sections.holidays.data.duringStay.map((holiday) => holiday.date), ['2027-12-25', '2028-01-01']);
  assert.equal(briefing.destination.region, 'Lisboa');
  assert.deepEqual(briefing.destination.alternatives, [{ id: '7', name: 'Lisbon', region: 'Ohio', country: 'United States' }]);

  // A year that cannot be looked up is unknown, which is not the same as none.
  const unknown = await lookup((_country, year) => { if (year === 2028) throw new Error('404'); return { year, holidays: portugal(year) }; });
  assert.equal(unknown.briefing.sections.holidays.data.duringStay, null);
});

test('the guide is about the town that was picked, or there is none', async () => {
  const town = (id, name, admin1, country) => ({ id, name, admin1, country, country_code: 'XX', latitude: id, longitude: 1 });
  const towns = {
    Paris: [town(1, 'Paris', 'Ile-de-France', 'France'), town(2, 'Paris', 'Texas', 'United States'), town(3, 'Paris', 'Maine', 'United States')],
    Springfield: [town(4, 'Springfield', 'Missouri', 'United States')]
  };
  const pages = {
    Paris: { title: 'Paris', extract: 'The capital of France.' },
    'Paris (Texas)': { title: 'Paris (Texas)', extract: 'A town in Texas.' },
    Springfield: { title: 'Springfield', extract: 'There is more than one place called Springfield.', pageprops: { disambiguation: '' } },
    'Springfield (Missouri)': { title: 'Springfield (Missouri)', extract: 'A city in Missouri.' }
  };
  const asked = [];
  const fetchJson = async (url) => {
    const params = new URL(url).searchParams;
    if (url.includes('geocoding')) return { results: towns[params.get('name')] };
    if (!url.includes('wikivoyage')) return { daily: { time: [] } };
    asked.push(params.get('titles'));
    return { query: { pages: [pages[params.get('titles')] ?? { missing: true }] } };
  };
  const concierge = createConcierge({ weather: createWeather({ fetchJson, enabled: true }), guides: createGuides({ fetchJson, enabled: true }) });
  const guideFor = async (city, place) => (await concierge.lookup(city, { place })).sections.guide;

  assert.equal((await guideFor('Paris', '2')).data.summary, 'A town in Texas.');
  assert.deepEqual(asked, ['Paris (Texas)'], 'the text about the capital of France is not even asked for');
  assert.deepEqual(await guideFor('Paris', '3'), { status: 'empty', data: null });
  assert.equal((await guideFor('Paris', null)).data.summary, 'The capital of France.');
  assert.equal((await guideFor('Paris', '1')).data.summary, 'The capital of France.');
  // The plain title only lists places of that name.
  assert.equal((await guideFor('Springfield', null)).data.summary, 'A city in Missouri.');
});
