const requiredFields = {
  flights: ['from', 'to'],
  hotels: ['city', 'checkin', 'checkout'],
  cars: ['city'],
  airports: ['code'],
  tracking: ['icao24']
};
// Airlines and hotels sell about a year ahead. Later dates can only fail.
const MAX_DAYS_AHEAD = 366;

// Everything a search may ask for, per vertical. Other parameters are dropped:
// they would change nothing except the cache key, and so buy the same provider
// call again.
const searchFields = {
  flights: ['from', 'to', 'date', 'returnDate', 'adults', 'children', 'cabin'],
  hotels: ['city', 'cityCode', 'checkin', 'checkout', 'rooms', 'adults', 'children'],
  cars: ['city', 'date', 'dropoff'],
  airports: ['code'],
  tracking: ['icao24']
};
// These only change how a result is shown.
const viewFields = ['sort', 'limit'];

const upperCaseFields = new Set(['from', 'to', 'code', 'cityCode']);
const lowerCaseFields = new Set(['icao24', 'cabin']);
const cabins = ['economy', 'premium_economy', 'business', 'first'];
// 8 is the most travelers or rooms any provider here accepts.
const integerRanges = { limit: [1, 50], adults: [1, 8], children: [0, 8], rooms: [1, 8] };
// What a search means when these are left out.
export const searchDefaults = Object.freeze({ adults: '1', children: '0', rooms: '1', cabin: 'economy' });

// Everyone a search is for.
export function partySize(query = {}) {
  return Number(query.adults ?? searchDefaults.adults) + Number(query.children ?? searchDefaults.children);
}

const cityCodeFields = new Set(['cityCode']);
const dateFields = new Set(['date', 'returnDate', 'checkin', 'checkout', 'dropoff']);

export function validateQuery(type, query = {}, { maxQueryLength = 120, maxParams = 24, now = Date.now() } = {}) {
  const entries = Object.entries(query);
  if (entries.length > maxParams) {
    throwBadRequest(`Too many query parameters (max ${maxParams})`, { type, maxParams });
  }
  // Every parameter is length-capped, used or not.
  for (const [key, value] of entries) {
    if (String(value).length > maxQueryLength) {
      throwBadRequest(`Query parameter is too long: ${key}`, { type, field: key, maxQueryLength });
    }
  }

  const normalized = normalizeQuery(type, query);
  const todayIso = new Date(now).toISOString().slice(0, 10);
  const latestIso = new Date(now + MAX_DAYS_AHEAD * 86400000).toISOString().slice(0, 10);

  const missing = (requiredFields[type] || []).filter((field) => !normalized[field]);
  if (missing.length > 0) {
    throwBadRequest(`Missing required query parameter${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`, { type, missing });
  }

  for (const [key, value] of Object.entries(normalized)) {
    if (dateFields.has(key)) {
      if (!isIsoDate(value)) {
        throwBadRequest(`Invalid date format for ${key}. Expected YYYY-MM-DD`, { type, field: key });
      }
      // Travel is forward-looking; a past date can only be a mistake, and
      // silently "finding" offers for it would mislead the caller.
      if (value < todayIso) {
        throwBadRequest(`${key} cannot be in the past (today is ${todayIso})`, { type, field: key, today: todayIso });
      }
      if (value > latestIso) {
        throwBadRequest(`${key} is too far ahead. Travel can be searched until ${latestIso}`, { type, field: key, latest: latestIso });
      }
    }
    if (cityCodeFields.has(key) && !/^[A-Z]{3}$/.test(value)) {
      throwBadRequest(`Invalid ${key}. Expected a 3-letter city/location code`, { type, field: key });
    }
    if (integerRanges[key]) {
      if (!/^\d+$/.test(value)) {
        throwBadRequest(`Invalid ${key}. Expected a non-negative integer`, { type, field: key });
      }
      // Refused rather than left to a provider, which would quietly price a
      // smaller party than the one asked for.
      const [min, max] = integerRanges[key];
      if (Number(value) < min || Number(value) > max) {
        throwBadRequest(`Invalid ${key}. Expected an integer from ${min} to ${max}`, { type, field: key, min, max });
      }
    }
  }

  if (normalized.cabin && !cabins.includes(normalized.cabin)) {
    throwBadRequest(`Invalid cabin. Expected one of: ${cabins.join(', ')}`, { type, field: 'cabin', allowed: cabins });
  }

  if (normalized.sort && !['price', 'score'].includes(normalized.sort)) {
    throwBadRequest('Invalid sort. Expected one of: price, score', { type, field: 'sort', allowed: ['price', 'score'] });
  }

  if (type === 'flights') {
    validateAirportCode('from', normalized.from, type);
    validateAirportCode('to', normalized.to, type);
    if (normalized.from === normalized.to) throwBadRequest('Flight origin and destination must be different', { type, fields: ['from', 'to'] });
  }

  if (type === 'airports') validateAirportCode('code', normalized.code, type);
  if (type === 'tracking' && !/^[a-f0-9]{6}$/i.test(normalized.icao24)) {
    throwBadRequest('Invalid icao24. Expected 6 hexadecimal characters', { type, field: 'icao24' });
  }

  if (normalized.checkin && normalized.checkout && normalized.checkout <= normalized.checkin) {
    throwBadRequest('checkout must be after checkin', { type, fields: ['checkin', 'checkout'] });
  }
  for (const end of ['returnDate', 'dropoff']) {
    if (normalized.date && normalized[end] && normalized[end] < normalized.date) {
      throwBadRequest(`${end} must not be before date`, { type, fields: ['date', end] });
    }
  }

  if (partySize(normalized) > integerRanges.adults[1]) {
    throwBadRequest(`Too many travelers. Expected at most ${integerRanges.adults[1]} adults and children together`, { type, fields: ['adults', 'children'] });
  }

  return normalized;
}

// Identifies what providers would be asked. Sorting and limiting happen after
// the cache, and a default counts the same whether it was sent or left out.
export function stableCacheKey(type, query = {}) {
  const asked = Object.entries(normalizeQuery(type, query))
    .filter(([key, value]) => !viewFields.includes(key) && value !== searchDefaults[key])
    .map(([key, value]) => [key, key === 'city' ? value.toLowerCase() : value])
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify({ type, query: Object.fromEntries(asked) });
}

// Keeps the fields this vertical uses, each as a string in one canonical form,
// so that equal searches look equal.
function normalizeQuery(type, query) {
  const normalized = {};
  for (const field of [...(searchFields[type] || []), ...viewFields]) {
    const value = query[field];
    if (value === undefined || value === null) continue;
    if (typeof value === 'object') throwBadRequest(`Invalid ${field}. Expected a single value`, { type, field });
    normalized[field] = canonical(field, String(value).trim().replace(/\s+/g, ' '));
  }
  return normalized;
}

function canonical(field, text) {
  if (upperCaseFields.has(field)) return text.toUpperCase();
  if (lowerCaseFields.has(field)) return text.toLowerCase();
  if (integerRanges[field] && /^\d+$/.test(text)) return String(Number(text));
  return text;
}

function validateAirportCode(field, value, type) {
  if (!/^[A-Z]{3,4}$/.test(value)) {
    throwBadRequest(`Invalid airport code for ${field}. Expected 3-4 letters`, { type, field });
  }
}

export function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function throwBadRequest(message, details) {
  const err = new Error(message);
  err.statusCode = 400;
  err.details = details;
  throw err;
}
