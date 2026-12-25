const integerSettings = [
  ['PORT', 3000],
  ['CACHE_TTL_MS', 300000],
  ['CACHE_MAX_ENTRIES', 1000],
  ['RATE_LIMIT_CAPACITY', 120],
  ['RATE_LIMIT_REFILL_PER_MINUTE', 120],
  ['PROVIDER_TIMEOUT_MS', 8000],
  ['PROVIDER_FAILURE_THRESHOLD', 3],
  ['PROVIDER_COOLDOWN_MS', 30000],
  ['PROVIDER_DAILY_SEARCH_LIMIT', 1000],
  ['PROVIDER_DAILY_CLIENT_PERCENT', 10],
  ['MAX_QUERY_LENGTH', 120],
  ['CURRENCY_TTL_MS', 3600000],
  ['PRICE_HISTORY_MAX_ENTRIES', 5000],
  ['ALERTS_MAX_ENTRIES', 10000],
  ['ALERTS_MAX_PER_OWNER', 25],
  ['ALERTS_CHECK_INTERVAL_MS', 3600000],
  ['ACCOUNTS_MAX_ENTRIES', 100000],
  ['SESSION_TTL_MS', 604800000],
  ['ORDERS_MAX_ENTRIES', 50000],
  ['LOYALTY_MAX_ENTRIES', 100000],
  ['AUTH_RATE_LIMIT_CAPACITY', 10],
  ['SIGNUPS_PER_ADDRESS_PER_DAY', 20],
  ['LOGIN_FAILURE_LIMIT', 10],
  ['WRITE_RATE_LIMIT_CAPACITY', 60],
  ['ENRICHMENT_RATE_LIMIT_CAPACITY', 30],
  ['TRUST_PROXY_HOPS', 0],
  ['AUDIT_LOG_MAX_ENTRIES', 5000],
  ['ORDER_RETENTION_DAYS', 2557]
];

export function loadConfig(env = process.env) {
  const values = Object.fromEntries(integerSettings.map(([key, fallback]) => [key, readInteger(env, key, fallback)]));
  const apiKeys = splitList(env.API_KEYS);
  const nodeEnv = env.NODE_ENV || 'development';
  // Sources that are free for non-commercial use only. A club that sells
  // memberships is commercial, so production leaves them off until the operator
  // turns them on, which says that a license or written permission exists.
  const nonCommercialDefault = nodeEnv !== 'production';
  return {
    nodeEnv,
    port: values.PORT,
    cacheTtlMs: values.CACHE_TTL_MS,
    cacheMaxEntries: values.CACHE_MAX_ENTRIES,
    rateLimitCapacity: values.RATE_LIMIT_CAPACITY,
    rateLimitRefillPerMinute: values.RATE_LIMIT_REFILL_PER_MINUTE,
    providerTimeoutMs: values.PROVIDER_TIMEOUT_MS,
    providerFailureThreshold: values.PROVIDER_FAILURE_THRESHOLD,
    providerCooldownMs: values.PROVIDER_COOLDOWN_MS,
    providerDailySearchLimit: values.PROVIDER_DAILY_SEARCH_LIMIT,
    providerDailyClientPercent: values.PROVIDER_DAILY_CLIENT_PERCENT,
    maxQueryLength: values.MAX_QUERY_LENGTH,
    requestLogLevel: env.REQUEST_LOG_LEVEL || 'info',
    allowedOrigins: splitList(env.ALLOWED_ORIGINS, ['http://localhost:3000']),
    apiKeys,
    requireApiKey: readFlag(env, 'REQUIRE_API_KEY', false) || (nodeEnv === 'production' && apiKeys.length > 0),

    // Demo + no-key real providers
    demoProviderEnabled: readFlag(env, 'DEMO_PROVIDER_ENABLED', true),
    demoAffiliateId: env.DEMO_AFFILIATE_ID || null,
    airportProviderEnabled: readFlag(env, 'AIRPORT_PROVIDER_ENABLED', true),
    openSkyEnabled: readFlag(env, 'OPENSKY_ENABLED', nonCommercialDefault),
    openSkyUsername: env.OPENSKY_USERNAME || null,
    openSkyPassword: env.OPENSKY_PASSWORD || null,
    adsbEnabled: readFlag(env, 'ADSB_ENABLED', true),
    airplanesLiveEnabled: readFlag(env, 'AIRPLANES_LIVE_ENABLED', nonCommercialDefault),

    // Key-based providers (registered only when configured)
    hotelbedsApiKey: env.HOTELBEDS_API_KEY || null,
    hotelbedsSecret: env.HOTELBEDS_SECRET || null,
    hotelbedsEnv: env.HOTELBEDS_ENV === 'production' ? 'production' : 'test',
    // RAPIDAPI_KEY is a shared fallback: one RapidAPI key works for every
    // RapidAPI-hosted API the account is subscribed to.
    aeroDataBoxKey: env.AERODATABOX_RAPIDAPI_KEY || env.RAPIDAPI_KEY || null,
    skyScrapperKey: env.SKYSCRAPPER_RAPIDAPI_KEY || env.RAPIDAPI_KEY || null,
    bookingComKey: env.BOOKINGCOM_RAPIDAPI_KEY || env.RAPIDAPI_KEY || null,
    carRentalKey: env.CARRENTAL_RAPIDAPI_KEY || env.RAPIDAPI_KEY || null,
    travelpayoutsToken: env.TRAVELPAYOUTS_TOKEN || null,
    travelpayoutsMarker: env.TRAVELPAYOUTS_MARKER || null,

    // Currency normalization
    currencyConversionEnabled: readFlag(env, 'CURRENCY_CONVERSION_ENABLED', false),
    baseCurrency: (env.BASE_CURRENCY || 'USD').toUpperCase(),
    currencyTtlMs: values.CURRENCY_TTL_MS,

    // Price memory ("vs. recent average" context + /v1/prices/history)
    priceHistoryEnabled: readFlag(env, 'PRICE_HISTORY_ENABLED', true),
    priceHistoryFile: env.PRICE_HISTORY_FILE || null,
    priceHistoryMaxEntries: values.PRICE_HISTORY_MAX_ENTRIES,

    // Price alerts / saved searches (/v1/alerts + background sweep)
    alertsEnabled: readFlag(env, 'ALERTS_ENABLED', true),
    alertsFile: env.ALERTS_FILE || null,
    alertsMaxEntries: values.ALERTS_MAX_ENTRIES,
    alertsMaxPerOwner: values.ALERTS_MAX_PER_OWNER,
    alertsCheckIntervalMs: values.ALERTS_CHECK_INTERVAL_MS,
    alertsWebhooksEnabled: readFlag(env, 'ALERTS_WEBHOOKS_ENABLED', false),
    // Browser push for price watches. Off until a key pair is set.
    vapidPublicKey: env.VAPID_PUBLIC_KEY || null,
    vapidPrivateKey: env.VAPID_PRIVATE_KEY || null,
    vapidSubject: env.VAPID_SUBJECT || null,

    // Accounts, sessions, and membership (/v1/auth/* + /v1/me)
    accountsEnabled: readFlag(env, 'ACCOUNTS_ENABLED', true),
    accountsFile: env.ACCOUNTS_FILE || null,
    accountsMaxEntries: values.ACCOUNTS_MAX_ENTRIES,
    sessionSecret: env.SESSION_SECRET || null,
    sessionTtlMs: values.SESSION_TTL_MS,
    cookieSecure: readFlag(env, 'COOKIE_SECURE', false) || nodeEnv === 'production',

    // Email, only used for password resets. Off until both are set.
    resendApiKey: env.RESEND_API_KEY || null,
    emailFrom: env.EMAIL_FROM || null,
    // Where members reach a person. Shown on the privacy and terms pages.
    contactEmail: env.CONTACT_EMAIL || null,
    // How long the record of a real booking is kept after its member deleted
    // their account. The default is 7 years.
    orderRetentionDays: values.ORDER_RETENTION_DAYS,

    // Managed booking (/v1/orders) through the suppliers below.
    bookingEnabled: readFlag(env, 'BOOKING_ENABLED', true),
    ordersFile: env.ORDERS_FILE || null,
    // Remembers keyed requests, so a retry after a restart is still recognized.
    idempotencyFile: env.IDEMPOTENCY_FILE || null,
    ordersMaxEntries: values.ORDERS_MAX_ENTRIES,
    duffelToken: env.DUFFEL_TOKEN || null,
    duffelEnv: env.DUFFEL_ENV === 'production' ? 'production' : 'test',

    // Membership billing (/v1/billing): Stripe takes the recurring payment.
    billingEnabled: readFlag(env, 'BILLING_ENABLED', true),
    stripeSecretKey: env.STRIPE_SECRET_KEY || null,
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET || null,
    stripePriceSilver: env.STRIPE_PRICE_SILVER || null,
    stripePriceGold: env.STRIPE_PRICE_GOLD || null,
    // Where members reach the web app. Stripe sends them back here after paying.
    appUrl: (env.APP_URL || (nodeEnv === 'production' ? '' : `http://localhost:${values.PORT}`)).replace(/\/+$/, '') || null,

    // Loyalty program (/v1/loyalty): points earned on bookings.
    loyaltyEnabled: readFlag(env, 'LOYALTY_ENABLED', true),
    loyaltyFile: env.LOYALTY_FILE || null,
    loyaltyMaxEntries: values.LOYALTY_MAX_ENTRIES,

    // Natural-language search assistant (local Ollama). Opt-in, OFF by default.
    // Assistive only: never wired to pricing, booking, money, or compliance.
    assistantEnabled: readFlag(env, 'ASSISTANT_ENABLED', false),
    ollamaUrl: env.OLLAMA_URL || 'http://localhost:11434',
    ollamaModel: env.OLLAMA_MODEL || 'llama3.2',

    // Security hardening: signs bookable offers, and per-client limits for the
    // sensitive routes the engine limiter does not cover.
    offerSigningSecret: env.OFFER_SIGNING_SECRET || null,
    authRateLimitCapacity: values.AUTH_RATE_LIMIT_CAPACITY,
    signupsPerAddressPerDay: values.SIGNUPS_PER_ADDRESS_PER_DAY,
    loginFailureLimit: values.LOGIN_FAILURE_LIMIT,
    writeRateLimitCapacity: values.WRITE_RATE_LIMIT_CAPACITY,
    enrichmentRateLimitCapacity: values.ENRICHMENT_RATE_LIMIT_CAPACITY,
    // Number of trusted reverse-proxy hops. 0 (default) ignores X-Forwarded-For
    // entirely and uses the socket address, which a client cannot spoof.
    trustProxyHops: values.TRUST_PROXY_HOPS,
    // Only the elected leader instance should run the background alert sweep, so
    // horizontally-scaled deployments do not send duplicate notifications.
    alertsSweepLeader: readFlag(env, 'ALERTS_SWEEP_LEADER', true),
    // Postgres connection string. When set, durable transactional storage backs
    // accounts/orders/loyalty instead of the in-memory + JSONL dev stores
    // (src/data/storage.js).
    databaseUrl: env.DATABASE_URL || null,

    // Immutable audit trail + free public-holidays enrichment.
    auditLogFile: env.AUDIT_LOG_FILE || null,
    auditLogMaxEntries: values.AUDIT_LOG_MAX_ENTRIES,
    holidaysEnabled: readFlag(env, 'HOLIDAYS_ENABLED', true),

    // In-trip concierge (weather, nearby places, destination guides). Keyless
    // sources, enrichment only: never pricing, ranking, booking, or compliance.
    conciergeEnabled: readFlag(env, 'CONCIERGE_ENABLED', true),
    // Open-Meteo provides the concierge's weather and its destination lookup.
    // Production needs a paid key, or both URLs pointing at your own server.
    openMeteoEnabled: nonCommercialDefault || Boolean(env.OPEN_METEO_API_KEY)
      || Boolean(env.OPEN_METEO_FORECAST_URL && env.OPEN_METEO_GEOCODING_URL),
    openMeteoApiKey: env.OPEN_METEO_API_KEY || null,
    openMeteoForecastUrl: env.OPEN_METEO_FORECAST_URL || null,
    openMeteoGeocodingUrl: env.OPEN_METEO_GEOCODING_URL || null
  };
}

function readInteger(env, key, fallback) {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${key} must be a non-negative integer`);
  }
  return value;
}

// An on/off setting: unset means the fallback. Anything but the two words stops
// the start, because a guess would leave on what somebody meant to turn off.
function readFlag(env, key, fallback) {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  if (raw !== 'true' && raw !== 'false') throw new Error(`${key} must be true or false`);
  return raw === 'true';
}

function splitList(value, fallback = []) {
  if (!value) return fallback;
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}
