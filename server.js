import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { brand } from './src/config/brand.js';
import { loadDotEnv } from './src/config/dotenv.js';
import { loadConfig } from './src/config/env.js';
import { TravelEngine } from './src/engine/travelEngine.js';
import { createProviders } from './src/providers/index.js';
import { handleRequest } from './src/routes/router.js';
import { MemoryCache } from './src/utils/cache.js';
import { KeyedRateLimiter } from './src/utils/rateLimit.js';
import { createLogger } from './src/observability/logger.js';
import { MetricsRegistry } from './src/observability/metrics.js';
import { ProviderBudget } from './src/engine/providerBudget.js';
import { ProviderCircuitBreaker } from './src/engine/providerCircuitBreaker.js';
import { CurrencyConverter } from './src/utils/currency.js';
import { PriceHistoryStore } from './src/utils/priceHistory.js';
import { createNotifier } from './src/utils/notifier.js';
import { createMailer } from './src/utils/mailer.js';
import { createPushSender } from './src/utils/webPush.js';
import { AccountService } from './src/accounts/accountService.js';
import { MemberData } from './src/accounts/memberData.js';
import { createDeviceTokens, createResetTokens, createSessionManager } from './src/accounts/sessions.js';
import { createBookingService } from './src/booking/index.js';
import { createBillingService } from './src/billing/index.js';
import { createLoyaltyService } from './src/loyalty/index.js';
import { createAssistantService } from './src/assistant/index.js';
import { createStorage } from './src/data/storage.js';
import { assertProductionReady } from './src/config/validate.js';
import { AuditLog } from './src/observability/auditLog.js';
import { createPublicHolidays } from './src/enrichment/publicHolidays.js';
import { createWeather } from './src/enrichment/weather.js';
import { createPlaces } from './src/enrichment/places.js';
import { createGuides } from './src/enrichment/guides.js';
import { createConcierge } from './src/enrichment/concierge.js';
import { fetchJson } from './src/utils/httpClient.js';

loadDotEnv({ path: new URL('./.env', import.meta.url).pathname });
const config = loadConfig();
const logger = createLogger({ level: config.requestLogLevel });

// Refuse to boot with an unsafe production configuration (missing secrets,
// wildcard CORS with cookie sessions, live Stripe without a webhook secret).
try {
  assertProductionReady(config);
} catch (err) {
  logger.error('Startup blocked', { error: err.message });
  process.exit(1);
}
const currencyConverter = config.currencyConversionEnabled
  ? new CurrencyConverter({ base: config.baseCurrency, ttlMs: config.currencyTtlMs })
  : null;
const priceHistory = config.priceHistoryEnabled
  ? new PriceHistoryStore({ filePath: config.priceHistoryFile, maxEntries: config.priceHistoryMaxEntries })
  : null;
const notifier = createNotifier({ enabled: config.alertsWebhooksEnabled, httpsOnly: config.nodeEnv === 'production', logger });

// Push notifications for price watches; null without a VAPID key pair.
let pushSender;
try {
  pushSender = createPushSender({ publicKey: config.vapidPublicKey, privateKey: config.vapidPrivateKey, subject: config.vapidSubject, logger });
} catch (err) {
  logger.error('Startup blocked', { error: err.message });
  process.exit(1);
}

// Members, orders, points, and price watches: Postgres when DATABASE_URL is set. A database
// that cannot be reached or migrated stops the start, for the same reason.
let storage;
try {
  storage = await createStorage(config, { logger });
} catch (err) {
  logger.error('Startup blocked', { error: err.message });
  process.exit(1);
}
logger.info('Storage ready', { storage: storage.kind });
if (storage.kind === 'memory') {
  logger.warn('Members, orders, and points are in memory only and are lost on restart; set DATABASE_URL to keep them');
}

const alertStore = config.alertsEnabled ? storage.watches : null;
let accountService = null;
const accountStore = config.accountsEnabled ? storage.accounts : null;
if (accountStore) {
  const sessionSecret = config.sessionSecret || randomBytes(32).toString('hex');
  if (!config.sessionSecret) {
    logger.warn('SESSION_SECRET is not set; using an ephemeral secret (sessions reset on restart)');
  }
  const sessions = createSessionManager({ secret: sessionSecret, ttlMs: config.sessionTtlMs });
  // One more attempt per minute once an account has used up its wrong guesses.
  const loginLimiter = new KeyedRateLimiter({ capacity: config.loginFailureLimit, refillPerMinute: 1, maxKeys: 50000 });
  const mailer = createMailer({ apiKey: config.resendApiKey, from: config.emailFrom, timeoutMs: config.providerTimeoutMs });
  if (!mailer) logger.warn('Members cannot reset a forgotten password: set RESEND_API_KEY and EMAIL_FROM to send email');
  accountService = new AccountService({
    store: accountStore,
    sessions,
    loginLimiter,
    deviceTokens: createDeviceTokens({ secret: sessionSecret }),
    resetTokens: createResetTokens({ secret: sessionSecret }),
    // Each address gets a few reset emails, however many are asked for.
    resetLimiter: new KeyedRateLimiter({ capacity: 3, refillPerMinute: 1 / 20, maxKeys: 50000 }),
    mailer,
    appUrl: config.appUrl,
    contactEmail: config.contactEmail,
    logger
  });
}

// Membership billing shares the account store so a subscription change updates
// the member's tier directly.
const billingService = createBillingService(config, accountStore, { logger });
if (config.stripeSecretKey && billingService && !billingService.mode()) {
  logger.warn('Stripe keys are set, but paid memberships stay off on this deployment; see docs/going-live.md');
}
// Loyalty shares the account store for member balances; booking awards points.
const loyaltyService = createLoyaltyService(config, accountStore, storage);
// Natural-language search assistant (local Ollama). Opt-in, off by default.
const assistantService = createAssistantService(config);

const engine = new TravelEngine({
  providers: createProviders(config),
  cache: new MemoryCache({ ttlMs: config.cacheTtlMs, maxEntries: config.cacheMaxEntries }),
  limiter: new KeyedRateLimiter({ capacity: config.rateLimitCapacity, refillPerMinute: config.rateLimitRefillPerMinute }),
  metrics: new MetricsRegistry(),
  circuitBreaker: new ProviderCircuitBreaker({ failureThreshold: config.providerFailureThreshold, cooldownMs: config.providerCooldownMs }),
  budget: new ProviderBudget({ limitPerDay: config.providerDailySearchLimit, clientPercent: config.providerDailyClientPercent }),
  maxQueryLength: config.maxQueryLength,
  currencyConverter,
  baseCurrency: config.currencyConversionEnabled ? config.baseCurrency : null,
  priceHistory,
  alertStore,
  notifier,
  pushSender,
  logger
});

const openapiSpec = loadOpenapiSpec(logger);
const pages = {
  app: loadPage('./public/app.html', logger),
  admin: loadPage('./public/admin.html', logger),
  privacy: loadLegalPage('./public/privacy.html'),
  terms: loadLegalPage('./public/terms.html')
};
const assets = {
  '/manifest.webmanifest': loadPage('./public/manifest.webmanifest', logger),
  '/sw.js': loadPage('./public/sw.js', logger),
  '/icon.svg': loadPage('./public/icon.svg', logger)
};

// Secret that signs search offers so a client cannot tamper with a price or
// fabricate an offer at booking time. A stable value across restarts keeps
// in-flight offers bookable; falls back to an ephemeral secret in dev.
const offerSecret = config.offerSigningSecret || randomBytes(32).toString('hex');
const bookingService = createBookingService(config, { loyalty: loyaltyService, offerSecret, store: storage.orders, transaction: storage.transaction });

// Per-client rate limiting for the sensitive routes the engine limiter does not
// cover: auth (per IP, strict), new accounts (per IP and day), the write/AI routes (per principal or IP), and
// the enrichment routes, which spend free allowances every visitor shares.
const authLimiter = new KeyedRateLimiter({ capacity: config.authRateLimitCapacity, refillPerMinute: config.authRateLimitCapacity });
const signupLimiter = new KeyedRateLimiter({ capacity: config.signupsPerAddressPerDay, refillPerMinute: config.signupsPerAddressPerDay / 1440, maxKeys: 50000 });
const writeLimiter = new KeyedRateLimiter({ capacity: config.writeRateLimitCapacity, refillPerMinute: config.writeRateLimitCapacity });
const enrichmentLimiter = new KeyedRateLimiter({ capacity: config.enrichmentRateLimitCapacity, refillPerMinute: config.enrichmentRateLimitCapacity });

// An immutable audit trail and a free public-holidays enrichment (keyless, enrichment only, never pricing/booking).
const auditLog = new AuditLog({ filePath: config.auditLogFile, maxEntries: config.auditLogMaxEntries });
const holidays = createPublicHolidays({ fetchJson, enabled: config.holidaysEnabled });

// What a member can download and delete.
const memberData = accountService
  ? new MemberData({ accountService, storage, billingService, auditLog, retentionDays: config.orderRetentionDays })
  : null;

// In-trip concierge: weather (Open-Meteo), nearby places (OpenStreetMap
// Overpass), and destination guides (Wikivoyage), composed with the public
// holidays above. Enrichment only; never pricing or booking. Without weather,
// which also looks up the destination, the whole concierge is off.
const weather = createWeather({
  fetchJson,
  enabled: config.conciergeEnabled && config.openMeteoEnabled,
  timeoutMs: config.providerTimeoutMs,
  apiKey: config.openMeteoApiKey,
  geocodingUrl: config.openMeteoGeocodingUrl,
  forecastUrl: config.openMeteoForecastUrl
});
if (config.conciergeEnabled && !config.openMeteoEnabled) {
  logger.warn('The concierge is off: Open-Meteo needs a commercial plan in production. Set OPEN_METEO_API_KEY; see docs/compliance.md');
}
const places = createPlaces({ fetchJson, enabled: config.conciergeEnabled, timeoutMs: config.providerTimeoutMs });
const guides = createGuides({ fetchJson, enabled: config.conciergeEnabled, timeoutMs: config.providerTimeoutMs });
const concierge = createConcierge({ weather, places, guides, holidays });

const server = createServer((req, res) => handleRequest(req, res, { engine, brand, logger, config, openapiSpec, pages, assets, accountService, bookingService, billingService, loyaltyService, assistantService, authLimiter, signupLimiter, writeLimiter, enrichmentLimiter, offerSecret, idempotencyStore: storage.idempotency, auditLog, holidays, concierge, storage, memberData }));

server.listen(config.port, () => {
  logger.info('Server started', { service: brand.name, acronym: brand.acronym, port: config.port, nodeEnv: config.nodeEnv });
});

// Background price-alert sweep. Unref'd so it never keeps the process alive on
// its own, and cleared on shutdown.
let alertTimer = null;
if (alertStore && config.alertsCheckIntervalMs > 0 && config.alertsSweepLeader) {
  alertTimer = setInterval(() => {
    engine.checkAlerts()
      .then((summary) => { if (summary.triggered > 0) logger.info('Alerts triggered', summary); })
      .catch((err) => logger.warn('Alert sweep failed', { error: err.message }));
  }, config.alertsCheckIntervalMs);
  alertTimer.unref?.();
}

// Kept records of deleted members have an end date. Safe to run on every instance.
async function purgeKeptBookings() {
  try {
    const removed = await memberData.purge();
    if (removed > 0) logger.info('Kept bookings of deleted members removed', { removed });
  } catch (err) {
    logger.warn('Kept bookings could not be removed', { error: err.message });
  }
}
if (!config.contactEmail && config.nodeEnv === 'production') {
  logger.warn('CONTACT_EMAIL is not set, so the privacy and terms pages name nobody to write to');
}
if (memberData) {
  purgeKeptBookings();
  setInterval(purgeKeptBookings, 86400000).unref();
}

function loadOpenapiSpec(log) {
  try {
    return readFileSync(new URL('./docs/openapi.yaml', import.meta.url), 'utf8');
  } catch (err) {
    log.warn('OpenAPI spec could not be loaded', { error: err.message });
    return null;
  }
}

function loadPage(path, log) {
  try {
    return readFileSync(new URL(path, import.meta.url), 'utf8');
  } catch (err) {
    log.warn('Page could not be loaded', { path, error: err.message });
    return null;
  }
}

// The privacy and terms pages name whom to write to.
function loadLegalPage(path) {
  const html = loadPage(path, logger);
  const address = (config.contactEmail ?? '').replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
  return html && html.replaceAll('{{contact}}', address
    ? `<a href="mailto:${address}">${address}</a>`
    : 'a contact address that is not published yet');
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    logger.info('Shutdown signal received', { signal });
    if (alertTimer) clearInterval(alertTimer);
    server.close(async () => {
      await storage.close().catch((err) => logger.warn('Storage did not close cleanly', { error: err.message }));
      logger.info('Server stopped');
      process.exit(0);
    });
  });
}
