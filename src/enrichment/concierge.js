// Concierge enrichment composer for one in-trip destination briefing.
//
// Stitches four independent enrichment sources into a single response:
//
//   weather  - geocoding plus a short forecast
//   places   - nearby points of interest
//   guide    - a destination guide teaser
//   holidays - the next public holidays in the destination country
//
// Every source module arrives ALREADY CONSTRUCTED via the factory options and
// this module never imports any of them. Weather is the backbone because it
// provides geocoding; the other three are optional garnish.
//
// ENRICHMENT ONLY. This module provides travel context and MUST NEVER be used
// for pricing, ranking, booking, money movement, or compliance decisions. It
// only composes small, clearly labeled slices of destination facts.
//
// Contract:
//   - When no enabled weather module is injected, `enabled` is false and every
//     lookup returns null (a disabled marker). Callers treat null as "no
//     enrichment available" and carry on without inventing data.
//   - A geocode failure propagates untouched so the router can map its
//     `.statusCode`; a geocode miss throws an Error with `.statusCode = 404`.
//   - The four sections are fetched in parallel and settle independently: a
//     single failed source must never sink the briefing. Each section reports
//     one of the statuses 'ok', 'empty', 'unavailable' or 'disabled'.

const NOT_FOUND_MESSAGE = 'No destination matched that name. Try a nearby major city.';
const NO_COUNTRY_MESSAGE = 'No country code is known for this destination.';
const SOURCE_DOWN_MESSAGE = 'This source is unavailable right now.';

// Enough that a briefing saved for offline use still has some left weeks later.
const MAX_HOLIDAYS = 12;
// With fewer than this left in the year, next year's are fetched as well.
const MIN_HOLIDAYS = 6;

// As far ahead as the weather source looks. Asked for when the trip dates are known.
const STAY_FORECAST_DAYS = 10;

const WEATHER_ATTRIBUTION = 'Weather by Open-Meteo.com';
const PLACES_ATTRIBUTION_FALLBACK = 'Map data (c) OpenStreetMap contributors (ODbL 1.0)';
const GUIDE_ATTRIBUTION_FALLBACK = 'Guide text from Wikivoyage, CC BY-SA 4.0';
const HOLIDAYS_ATTRIBUTION = 'Public holidays from Nager.Date';

function notFound(message) {
  const err = new Error(message);
  err.statusCode = 404;
  return err;
}

// A section the composer never attempted because its module is absent or
// switched off.
function disabledSection() {
  return { status: 'disabled', data: null };
}

// Reduce one Promise.allSettled outcome to a section. A fulfilled non-null
// value is usable data, a fulfilled null is that module's own disabled or
// empty marker, and a rejection becomes 'unavailable' with a safe message.
function sectionFromOutcome(outcome) {
  if (outcome.status === 'fulfilled') {
    if (outcome.value === null) return { status: 'empty', data: null };
    return { status: 'ok', data: outcome.value };
  }
  const reason = outcome.reason;
  const message = reason && typeof reason.message === 'string' && reason.message.length > 0
    ? reason.message
    : SOURCE_DOWN_MESSAGE;
  return { status: 'unavailable', data: null, message };
}

// The calendar date at the destination, as YYYY-MM-DD.
function dateAt(ms, timezone) {
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: timezone || 'UTC' }).format(ms);
  } catch {
    return new Date(ms).toISOString().slice(0, 10); // a zone this runtime does not know
  }
}

// The public holidays within a stay, or null when they could not be looked up:
// that must not read as "none".
async function holidaysDuring(holidays, countryCode, { from, to }) {
  const years = [...new Set([from, to].map((date) => Number(date.slice(0, 4))))];
  const lists = await Promise.all(years.map((year) => holidays.holidays(countryCode, year))).catch(() => null);
  if (!lists || lists.includes(null)) return null;
  return lists.flatMap((list) => list.holidays).filter((holiday) => holiday.date >= from && holiday.date <= to);
}

// The next public holidays from `today` on, across the turn of the year. Null
// when there is none to show.
async function upcomingHolidays(holidays, countryCode, today, stay) {
  const year = Number(today.slice(0, 4));
  const current = await holidays.holidays(countryCode, year);
  if (!current) return null;
  let upcoming = current.holidays.filter((holiday) => holiday.date >= today);
  if (upcoming.length < MIN_HOLIDAYS) {
    // Next year may not be published yet. That must not hide what is left of
    // this one.
    const next = await holidays.holidays(countryCode, year + 1).catch(() => null);
    if (next) upcoming = [...upcoming, ...next.holidays];
  }
  const duringStay = stay ? await holidaysDuring(holidays, countryCode, stay) : null;
  if (upcoming.length === 0 && !duringStay?.length) return null;
  upcoming.sort((a, b) => a.date.localeCompare(b.date));
  upcoming = upcoming.slice(0, MAX_HOLIDAYS);
  return { ...current, from: today, count: upcoming.length, holidays: upcoming, ...(stay ? { duringStay } : {}) };
}

// Factory. The four source modules are injected so tests never touch the
// network; each must honor the contracts documented in its own module.
export function createConcierge({
  weather = null,
  places = null,
  guides = null,
  holidays = null,
  now = () => Date.now()
} = {}) {
  const active = Boolean(weather && weather.enabled === true);

  // Compose the briefing for one destination. Returns null when the composer
  // is disabled, throws a 404-style Error when nothing matches the name, and
  // otherwise always returns a briefing even when garnish sources fail.
  // `place` picks one of several destinations with that name, and `stay`
  // ({ from, to }, both dates) asks about the days of a trip.
  async function lookup(city, { category = 'see', place = null, stay = null } = {}) {
    if (!active) return null;

    // Geocode errors propagate untouched; the router maps their .statusCode.
    const geo = await weather.geocode(city, { place });
    if (geo === null) {
      throw notFound(NOT_FOUND_MESSAGE);
    }

    const sections = {
      weather: null,
      places: disabledSection(),
      guide: disabledSection(),
      holidays: disabledSection()
    };

    // Kick off every attempted source before awaiting anything so the whole
    // fan-out runs in parallel.
    const attempts = [
      { key: 'weather', promise: weather.forecast(geo.latitude, geo.longitude, stay ? { days: STAY_FORECAST_DAYS } : {}) }
    ];
    if (places && places.enabled === true) {
      attempts.push({
        key: 'places',
        promise: places.nearby(geo.latitude, geo.longitude, { category })
      });
    }
    if (guides && guides.enabled === true) {
      attempts.push({ key: 'guide', promise: guides.guide(geo.name, { region: geo.region, country: geo.country, bestMatch: geo.bestMatch }) });
    }
    if (holidays && holidays.enabled === true) {
      if (typeof geo.countryCode === 'string' && geo.countryCode.length > 0) {
        attempts.push({ key: 'holidays', promise: upcomingHolidays(holidays, geo.countryCode, dateAt(now(), geo.timezone), stay) });
      } else {
        // The module is willing but the geocoder gave us no country to ask
        // about, so the section is unavailable rather than disabled.
        sections.holidays = { status: 'unavailable', data: null, message: NO_COUNTRY_MESSAGE };
      }
    }

    // allSettled, never all: a single failed source must not sink the briefing.
    const outcomes = await Promise.allSettled(attempts.map((attempt) => attempt.promise));
    for (let i = 0; i < attempts.length; i += 1) {
      sections[attempts[i].key] = sectionFromOutcome(outcomes[i]);
    }

    // Credit only the sources that actually contributed data, in fixed order.
    const attribution = [];
    if (sections.weather.status === 'ok') {
      attribution.push(WEATHER_ATTRIBUTION);
    }
    if (sections.places.status === 'ok') {
      attribution.push(typeof sections.places.data.attribution === 'string'
        ? sections.places.data.attribution
        : PLACES_ATTRIBUTION_FALLBACK);
    }
    if (sections.guide.status === 'ok') {
      attribution.push(typeof sections.guide.data.attribution === 'string'
        ? sections.guide.data.attribution
        : GUIDE_ATTRIBUTION_FALLBACK);
    }
    if (sections.holidays.status === 'ok') {
      attribution.push(HOLIDAYS_ATTRIBUTION);
    }

    return {
      destination: {
        query: city,
        id: geo.id ?? null,
        name: geo.name,
        region: geo.region ?? null,
        country: geo.country,
        countryCode: geo.countryCode,
        latitude: geo.latitude,
        longitude: geo.longitude,
        timezone: geo.timezone,
        alternatives: (geo.others ?? []).filter((other) => other.id).map(({ id, name, region, country }) => ({ id, name, region, country }))
      },
      stay,
      sections,
      attribution,
      fetchedAt: new Date(now()).toISOString()
    };
  }

  return {
    enabled: active,
    lookup
  };
}
