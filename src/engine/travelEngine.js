import { rankOffers } from './ranking.js';
import { comparableAmount } from './normalizers.js';
import { dedupeOffers } from './dedupe.js';
import { stableCacheKey, validateQuery } from './queryValidation.js';
import { ProviderBudget } from './providerBudget.js';
import { ProviderCircuitBreaker } from './providerCircuitBreaker.js';
import { MemoryCache } from '../utils/cache.js';
import { KeyedRateLimiter } from '../utils/rateLimit.js';
import { MetricsRegistry } from '../observability/metrics.js';
import { priceHistoryKey } from '../utils/priceHistory.js';
import { isPushEndpoint } from '../utils/webPush.js';
import { isRunning } from '../utils/alertStore.js';

// Published on every search response: ranking is cheapest-comparable-total
// first and placement can never be bought. See /v1/trust.
const RANKING_POLICY = Object.freeze({ basis: 'comparable all-in total', paidPlacement: false });

// What a watch is priced in when neither the caller nor BASE_CURRENCY says.
const DEFAULT_CURRENCY = 'USD';
const MAX_NOTIFY_URL_LENGTH = 2048;
// A result that misses a source because it failed is kept only this long: enough
// to absorb repeated clicks, and gone soon after the source is back.
const INCOMPLETE_TTL_MS = 5000;

export class TravelEngine {
  constructor({
    providers = [],
    cache = new MemoryCache(),
    limiter = new KeyedRateLimiter(),
    metrics = new MetricsRegistry(),
    circuitBreaker = new ProviderCircuitBreaker(),
    budget = new ProviderBudget(),
    maxQueryLength = 120,
    currencyConverter = null,
    baseCurrency = null,
    priceHistory = null,
    alertStore = null,
    notifier = null,
    pushSender = null,
    logger = null
  } = {}) {
    this.providers = providers;
    this.cache = cache;
    this.limiter = limiter;
    this.metrics = metrics;
    this.circuitBreaker = circuitBreaker;
    this.budget = budget;
    this.maxQueryLength = maxQueryLength;
    this.currencyConverter = currencyConverter;
    this.baseCurrency = baseCurrency ? baseCurrency.toUpperCase() : null;
    this.priceHistory = priceHistory;
    this.alertStore = alertStore;
    this.notifier = notifier;
    this.pushSender = pushSender;
    this.logger = logger;
    this.sweeping = false;
  }

  health() {
    return this.readiness();
  }

  readiness() {
    const providers = this.providers.map((provider) => ({
      ...provider.status(),
      circuit: this.circuitBreaker.status(provider.name)
    }));
    const readyProviders = providers.filter((provider) => provider.ready && !provider.circuit.open);
    return {
      ok: readyProviders.length > 0,
      providers
    };
  }

  metricsSnapshot() {
    return this.metrics.snapshot();
  }

  async search(type, query = {}, context = {}) {
    // Rate limit per client before doing validation/aggregation work so abusive
    // traffic is shed as early and cheaply as possible.
    this.consumeRateLimit(type, context);
    const validatedQuery = validateQuery(type, query, { maxQueryLength: this.maxQueryLength });
    return this.present(await this.runCached(type, validatedQuery, budgetCaller(context)), validatedQuery);
  }

  consumeRateLimit(type, context = {}, tokens = 1) {
    const clientKey = context.clientKey || 'global';
    if (!this.limiter.consume(clientKey, tokens)) {
      this.metrics.increment('search.rate_limited', { type });
      const err = new Error('Rate limit exceeded');
      err.statusCode = 429;
      err.retryAfter = typeof this.limiter.retryAfterSeconds === 'function' ? this.limiter.retryAfterSeconds(tokens) : 60;
      err.publicDetails = { retryAfter: err.retryAfter };
      throw err;
    }
  }

  // Cache-aware execution shared by search(), the flexible-date calendar, and
  // the alert sweep, so a date one of them fetched is reused by the others.
  // Identical searches that arrive together share one round of provider calls.
  // Assumes the query is already validated. `caller` says whose share of the
  // daily provider limits a new search counts for (see ProviderBudget); answers
  // from the cache are free.
  async runCached(type, validatedQuery, caller = {}) {
    let loaded = false;
    let key = stableCacheKey(type, validatedQuery);
    const refused = this.providers
      .filter((provider) => provider.metered && provider.ready && provider.supports(type) && !this.budget.allows(provider.name, caller))
      .map((provider) => provider.name);
    // Without these sources the result is only good for callers who may not use
    // them either, so it is kept apart from the full one.
    if (refused.length > 0 && !this.cache.get(key)) key += ` without ${refused}`;
    const result = await this.cache.remember(key, async () => {
      loaded = true;
      this.metrics.increment('search.cache_miss', { type });
      const startedAt = Date.now();
      const value = await this.executeSearch(type, validatedQuery, { caller, refused });
      this.metrics.observe('search.duration_ms', Date.now() - startedAt, { type });
      return value;
    }, (value) => (isComplete(value) ? this.cache.ttlMs : Math.min(INCOMPLETE_TTL_MS, this.cache.ttlMs)));
    if (!loaded) this.metrics.increment('search.cache_hit', { type });
    return result;
  }

  // Flexible-date price calendar: fans a flight search across date +/- flexDays
  // (clamped to today onward) and returns the cheapest comparable total per day
  // so a traveler can see whether a nearby date is cheaper. Each day is a search
  // of its own and costs one rate-limit token; per-day results are cache-shared
  // with search().
  async flexibleSearch(type, query = {}, context = {}, { flexDays } = {}) {
    this.consumeRateLimit(type, context);
    const base = validateQuery(type, query, { maxQueryLength: this.maxQueryLength });
    if (!base.date) {
      throw httpError(400, 'A center date is required for a flexible-date calendar', { field: 'date' });
    }
    const flex = clampFlex(flexDays);
    const dates = dateWindow(base.date, flex, Date.now());
    // The first day was paid for above. Never ask for more than a full bucket
    // holds, or a small limit would refuse every calendar for good.
    const rest = Math.min(dates.length, this.limiter.capacity) - 1;
    if (rest > 0) this.consumeRateLimit(type, context, rest);

    const calendar = [];
    for (const date of dates) {
      const result = this.present(await this.runCached(type, { ...base, date }, budgetCaller(context)), base);
      const cheapest = result.cheapest
        ? {
          total: result.cheapest.price.total,
          currency: result.cheapest.price.currency,
          provider: result.cheapest.provider,
          estimated: result.cheapest.price.estimated
        }
        : null;
      calendar.push({ date, count: result.count, currency: result.currency, freshness: result.freshness, priceComparable: result.priceComparable, cheapest });
    }

    const priced = calendar.filter((day) => day.cheapest);
    const cheapestDay = priced.reduce((best, day) => (!best || day.cheapest.total < best.cheapest.total ? day : best), null);
    return {
      type,
      query: base,
      flexDays: flex,
      calendar,
      cheapestDate: cheapestDay ? cheapestDay.date : null,
      ...(priced.length === 0 ? { message: 'No priced offers were found on any date in the window.' } : {})
    };
  }

  // Asks every available provider, except those that refused this caller for
  // today, and returns the merged result that is cached. present() turns it into
  // a response.
  async executeSearch(type, query, { caller, refused }) {
    const activeProviders = [];
    const skippedProviders = [];
    for (const provider of this.providers) {
      if (!provider.ready || !provider.supports(type)) continue;
      if (!this.circuitBreaker.canCall(provider.name)) {
        skippedProviders.push({ provider: provider.name, offers: [], error: 'unavailable' });
      } else if (refused.includes(provider.name)) {
        this.metrics.increment('provider.daily_limit', { provider: provider.name, type });
        skippedProviders.push({ provider: provider.name, offers: [], error: 'daily_limit' });
      } else {
        if (provider.metered) this.budget.take(provider.name, caller);
        activeProviders.push(provider);
      }
    }

    const settled = await Promise.allSettled(activeProviders.map((provider) => this.searchProvider(provider, type, query)));

    const providerResults = settled.map((result) => result.status === 'fulfilled'
      ? result.value
      : { provider: result.reason?.provider || 'unknown', offers: [], error: result.reason?.category || classifyProviderError(result.reason) });

    const allResults = [...providerResults, ...skippedProviders];
    const rawOffers = allResults.flatMap((result) => result.offers);
    const normalizedOffers = await this.applyCurrency(rawOffers);

    // Summaries are computed over every offer (pre-dedup) so each provider's best
    // price is represented even when it was merged into another offer's alternatives.
    const summary = summarizePrices(normalizedOffers);

    return {
      type,
      // Collapse the same product from multiple providers.
      offers: dedupeOffers(normalizedOffers),
      summary,
      priceContext: this.recordAndContextualize(type, query, normalizedOffers, summary),
      providers: allResults.map(({ provider, error }) => (
        error ? { provider, status: 'error', error } : { provider, status: 'success' }
      ))
    };
  }

  // Ranks and limits a cached result the way this caller asked for it.
  present({ type, offers: found, summary, priceContext, providers }, query) {
    const ranked = rankOffers(found, { sort: query.sort });
    const offers = query.limit ? ranked.slice(0, Number(query.limit)) : ranked;
    const errored = providers.filter((provider) => provider.error).length;
    return {
      query,
      sort: query.sort || 'price',
      count: offers.length,
      total: ranked.length,
      currency: summary.currency,
      priceComparable: summary.priceComparable,
      freshness: summary.freshness,
      ranking: RANKING_POLICY,
      cheapest: summary.cheapest,
      bestByProvider: summary.bestByProvider,
      ...(priceContext ? { priceContext } : {}),
      offers,
      providers,
      ...(buildMessage(type, ranked.length, summary, { attempted: providers.length, errored }))
    };
  }

  // Records the cheapest REAL price for this search (never demo data, and never
  // one picked from several currencies, where it may not be the cheapest) and, once
  // at least three samples exist for the same key and currency inside the
  // window, returns honest "vs. recent average" context for the response.
  recordAndContextualize(type, query, offers, summary) {
    if (!this.priceHistory || !summary.cheapest || !summary.sameCurrency) return null;
    const key = priceHistoryKey(type, query);
    if (!key) return null;

    // cheapest is derived from this same offers array (priced offers only), so
    // the lookup always hits and price is always present.
    const cheapestOffer = offers.find((offer) => offer.id === summary.cheapest.offerId);
    const total = summary.cheapest.price.total;
    if (cheapestOffer.freshness === 'demo' || !Number.isFinite(total)) return null;

    const currency = summary.cheapest.price.currency;
    this.priceHistory.record({ type, key, currency, total, provider: summary.cheapest.provider });

    const stats = this.priceHistory.stats({ type, key, currency });
    if (!stats || stats.samples < 3) return null;

    const deltaPercent = Math.round(((total - stats.average) / stats.average) * 100);
    return {
      key,
      windowDays: 30,
      samples: stats.samples,
      average: stats.average,
      lowest: stats.lowest,
      current: total,
      currency,
      deltaPercent,
      position: pricePosition(deltaPercent)
    };
  }

  // Read-side of price memory for GET /v1/prices/history.
  priceHistorySnapshot(type, query = {}) {
    if (!this.priceHistory) {
      throw httpError(404, 'Price history is not enabled', { setting: 'PRICE_HISTORY_ENABLED' });
    }
    if (!['flights', 'hotels', 'cars'].includes(type)) {
      throw httpError(400, 'Invalid type. Expected one of: flights, hotels, cars', { field: 'type', allowed: ['flights', 'hotels', 'cars'] });
    }
    const key = priceHistoryKey(type, query);
    if (!key) {
      const needed = type === 'flights' ? 'from and to' : 'city';
      throw httpError(400, `Missing required query parameter(s) for ${type} history: ${needed}`, { type });
    }

    const latest = this.priceHistory.latestFor(type, key);
    if (!latest) {
      return { type, key, samples: 0, message: 'No price history recorded yet for this search. Dates, party, and class must match the searches you want to compare.' };
    }
    const currency = latest.currency;
    const stats = this.priceHistory.stats({ type, key, currency });
    return {
      type,
      key,
      currency,
      windowDays: 30,
      ...stats,
      series: this.priceHistory.series({ type, key, currency })
    };
  }

  // ---- price alerts / saved searches ----------------------------------------
  // A watch is a saved search; with a threshold it is a price alert. Watches are
  // owner-scoped by the authenticated principal (or 'anonymous' in keyless dev).

  async createAlert(type, input = {}, context = {}) {
    if (!this.alertStore) throw httpError(404, 'Alerts are not enabled', { setting: 'ALERTS_ENABLED' });
    if (!['flights', 'hotels', 'cars'].includes(type)) {
      throw httpError(400, 'Invalid type. Expected one of: flights, hotels, cars', { field: 'type', allowed: ['flights', 'hotels', 'cars'] });
    }
    const { threshold: target, currency, notifyUrl, pushEndpoint, ...search } = input;
    const validated = validateQuery(type, search, { maxQueryLength: this.maxQueryLength });
    // validateQuery guarantees the fields priceHistoryKey needs for these types,
    // so the key is always resolvable here.
    const key = priceHistoryKey(type, validated);
    const threshold = parseThreshold(target);
    const watch = await this.alertStore.create({
      owner: ownerOf(context),
      type,
      query: validated,
      key,
      threshold,
      currency: parseCurrency(currency) || this.baseCurrency || DEFAULT_CURRENCY,
      notifyUrl: parseNotifyUrl(notifyUrl),
      pushEndpoint: this.parsePushEndpoint(pushEndpoint)
    });
    // Usually created right after the search it repeats: start from that price
    // instead of an empty watch, without asking any provider.
    const found = this.cache.get(stableCacheKey(type, validated));
    if (!found) return publicAlert(watch);
    return publicAlert(await this.alertStore.update(watch.id, this.assessWatch(watch, found).patch) ?? watch);
  }

  parsePushEndpoint(endpoint) {
    if (endpoint === undefined || endpoint === null || endpoint === '') return null;
    if (!this.pushSender) throw httpError(400, 'Push notifications are not enabled on this deployment', { field: 'pushEndpoint' });
    if (!isPushEndpoint(endpoint)) throw httpError(400, 'Invalid pushEndpoint. Expected the endpoint of a browser push subscription', { field: 'pushEndpoint' });
    return endpoint;
  }

  async listAlerts(context = {}) {
    if (!this.alertStore) throw httpError(404, 'Alerts are not enabled', { setting: 'ALERTS_ENABLED' });
    const alerts = (await this.alertStore.list(ownerOf(context))).map(publicAlert);
    return { alerts, count: alerts.length, pushPublicKey: this.pushSender?.publicKey ?? null };
  }

  async deleteAlert(id, context = {}) {
    if (!this.alertStore) throw httpError(404, 'Alerts are not enabled', { setting: 'ALERTS_ENABLED' });
    if (!id) throw httpError(400, 'An alert id is required', { field: 'id' });
    if (!await this.alertStore.remove(id, ownerOf(context))) throw httpError(404, 'Alert not found', { id });
    return { deleted: true, id };
  }

  // Background sweep: re-run each active watch's search (cache-shared, no rate
  // limit), record the price, and notify the first time it reaches the target. A
  // watch whose query is no longer valid (e.g. its date has passed) is
  // deactivated instead of crashing the sweep. The longest-unchecked watches go
  // first, so all get a turn when the daily search limit cuts a sweep short.
  async checkAlerts() {
    if (!this.alertStore) return { checked: 0, triggered: 0 };
    // A sweep works from the watches as they were when it began, so a second one
    // beside it would send the same notifications again.
    if (this.sweeping) {
      this.logger?.warn('Alert sweep skipped because the last one is still running');
      return { checked: 0, triggered: 0 };
    }
    this.sweeping = true;
    try {
      return await this.sweepWatches();
    } finally {
      this.sweeping = false;
    }
  }

  async sweepWatches() {
    await this.alertStore.removeEnded();
    const watches = (await this.alertStore.activeWatches()).sort((a, b) => (a.lastCheckedAt || 0) - (b.lastCheckedAt || 0));
    let checked = 0;
    let triggered = 0;
    for (const watch of watches) {
      if (!this.allowsBackground(watch.type)) continue;
      checked += 1;
      try {
        const validated = validateQuery(watch.type, watch.query, { maxQueryLength: this.maxQueryLength });
        const found = await this.runCached(watch.type, validated);
        const { patch, best } = this.assessWatch(watch, found);
        // Null when its owner removed the watch meanwhile: then nobody waits for it.
        const saved = await this.alertStore.update(watch.id, patch);
        if (saved && patch.triggered) {
          triggered += 1;
          this.notifyWatch(watch, best);
        }
      } catch (err) {
        // Only a search that can no longer be made ends a watch.
        const over = err.statusCode === 400 ? { active: false, endsAt: Date.now() } : {};
        await this.alertStore.update(watch.id, { ...over, lastCheckedAt: Date.now(), lastError: err.message });
      }
    }
    if (checked < watches.length) {
      this.logger?.warn('Alert sweep left watches for later to keep daily searches for members', { checked, left: watches.length - checked });
    }
    return { checked, triggered };
  }

  // False once a metered provider this search needs has spent the share of its
  // daily limit that background work may use.
  allowsBackground(type) {
    return this.providers.every((provider) => (
      !provider.metered || !provider.ready || !provider.supports(type) || this.budget.allowsBackground(provider.name)
    ));
  }

  // What a search result means for a watch: the changes to store, and the offer
  // behind them. Without a real price in the watch's currency nothing is known,
  // so its last price and state stay as they were.
  assessWatch(watch, { offers }) {
    const checkedAt = Date.now();
    const best = this.cheapestIn(watch.currency || DEFAULT_CURRENCY, offers);
    if (!best) return { patch: { lastCheckedAt: checkedAt }, best };
    const patch = { lastCheckedAt: checkedAt, lastPrice: best.total, lastPriceAt: checkedAt };
    const reached = watch.threshold !== null && best.total <= watch.threshold;
    if (reached !== Boolean(watch.triggered)) {
      patch.triggered = reached; // back to false so that it can fire on the next drop
      if (reached) patch.lastTriggeredAt = checkedAt;
    }
    return { patch, best };
  }

  // The cheapest real (never demo) total among the offers, in one currency. An
  // offer that cannot be converted is left out: its number means nothing here.
  cheapestIn(currency, offers) {
    let best = null;
    for (const offer of offers) {
      const amount = comparableAmount(offer);
      if (offer.freshness === 'demo' || !Number.isFinite(amount) || !offer.price.currency) continue;
      const total = offer.price.currency === currency
        ? amount
        : this.currencyConverter?.convert(amount, offer.price.currency, currency) ?? null;
      if (total !== null && (!best || total < best.total)) best = { total: roundMoney(total), currency, offer };
    }
    return best;
  }

  notifyWatch(watch, best) {
    this.notifier?.notify(watch.notifyUrl, alertPayload(watch, best)).catch(() => {});
    if (this.pushSender && watch.pushEndpoint) {
      this.pushSender.send(watch.pushEndpoint)
        .then(({ gone }) => (gone ? this.alertStore.update(watch.id, { pushEndpoint: null }) : null))
        .catch(() => {});
    }
  }

  // Counts and logs that somebody followed an offer to the site that sells it.
  // Both values come from a fixed list, so a caller cannot invent counters, and
  // nothing says who it was.
  recordClick({ type, provider } = {}) {
    const known = this.providers.find((candidate) => candidate.name === provider);
    if (!known || !['flights', 'hotels', 'cars'].includes(type) || !known.supports(type)) {
      throw httpError(400, 'Expected the type and provider of a search offer', { fields: ['type', 'provider'] });
    }
    this.metrics.increment('offer.click', { provider, type });
    this.logger?.info('Provider link opened', { provider, type });
    return { recorded: true };
  }

  // Convert every offer's price into the configured base currency so that
  // ranking-by-price compares like for like across providers. On any failure
  // the original prices are kept unchanged.
  async applyCurrency(offers) {
    if (!this.currencyConverter || !this.baseCurrency || offers.length === 0) return offers;
    try {
      await this.currencyConverter.ensureRates();
    } catch (err) {
      this.logger?.warn('Currency rate refresh failed', { error: err.message });
      return offers;
    }

    return offers.map((offer) => {
      const original = offer.price;
      if (!original || original.currency === this.baseCurrency || original.amount === null) return offer;
      const convert = (v) => this.currencyConverter.convert(v, original.currency, this.baseCurrency);
      const amount = convert(original.amount);
      if (amount === null) return offer; // can't convert -> keep original untouched
      // amount converted, so total/base (same currency pair) convert too; only
      // their presence needs guarding, not the conversion result.
      const total = original.total !== undefined && original.total !== null ? convert(original.total) : amount;
      return {
        ...offer,
        price: {
          amount: roundMoney(amount),
          total: roundMoney(total),
          currency: this.baseCurrency,
          base: original.base !== null && original.base !== undefined ? roundMoney(convert(original.base)) : null,
          estimated: Boolean(original.estimated),
          original
        }
      };
    });
  }

  async searchProvider(provider, type, query) {
    let timeout;
    const timeoutPromise = new Promise((_, reject) => {
      timeout = setTimeout(() => {
        const err = new Error(`Provider timed out after ${provider.timeoutMs}ms`);
        err.provider = provider.name;
        err.category = 'timeout';
        reject(err);
      }, provider.timeoutMs);
    });

    const searchPromise = provider.search(type, query);
    // If the timeout wins the race, the provider promise may still settle later.
    // Attach a no-op handler so a late rejection is never an unhandled rejection.
    searchPromise.catch(() => {});

    // The race settles as soon as the search resolves/rejects or the timer
    // fires; clear the timer on both outcomes so a late timer can never reject
    // an already-settled race (which would be an unhandled rejection).
    try {
      const startedAt = Date.now();
      const offers = await Promise.race([searchPromise, timeoutPromise]);
      clearTimeout(timeout);
      this.circuitBreaker.recordSuccess(provider.name);
      this.metrics.increment('provider.success', { provider: provider.name, type });
      this.metrics.observe('provider.duration_ms', Date.now() - startedAt, { provider: provider.name, type });
      return { provider: provider.name, offers };
    } catch (err) {
      clearTimeout(timeout);
      if (!isRefusedRequest(err)) this.circuitBreaker.recordFailure(provider.name);
      this.metrics.increment('provider.failure', { provider: provider.name, type });
      this.logger?.warn('Provider search failed', { provider: provider.name, type, error: err.message });
      err.provider = provider.name;
      throw err;
    }
  }
}

// True when every source answered. One that is over its daily limit does not
// count: the cache key already says that it is missing.
function isComplete({ providers }) {
  return providers.every((provider) => !provider.error || provider.error === 'daily_limit');
}

// True when a provider is up but turned this one request down. That must not
// close the provider for everybody. A bad key (401, 403), a timeout (408), and a
// used-up quota (429) affect all requests, so those are failures.
function isRefusedRequest({ statusCode }) {
  return statusCode >= 400 && statusCode < 500 && ![401, 403, 408, 429].includes(statusCode);
}

// Whom a search counts for. A member counts as such and by network address.
function budgetCaller({ clientKey, address, visitor }) {
  return { clients: [...new Set([clientKey, address])].filter(Boolean), visitor };
}

function roundMoney(amount) {
  return Math.round(amount * 100) / 100;
}

// A 5% band around the recent average keeps the label honest: tiny wobbles are
// "near average", not breathless "below average!" claims.
function pricePosition(deltaPercent) {
  if (deltaPercent <= -5) return 'below average';
  if (deltaPercent >= 5) return 'above average';
  return 'near average';
}

function httpError(statusCode, message, details) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.details = details;
  return err;
}

function ownerOf(context) {
  return context.principal || 'anonymous';
}

function parseCurrency(value) {
  if (value === undefined || value === null || value === '') return null;
  const code = String(value).trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) {
    throw httpError(400, 'Invalid currency. Expected a 3-letter code, for example USD', { field: 'currency' });
  }
  return code;
}

function parseNotifyUrl(value) {
  if (!value) return null;
  const url = String(value);
  if (url.length > MAX_NOTIFY_URL_LENGTH) {
    throw httpError(400, `Invalid notifyUrl. Expected at most ${MAX_NOTIFY_URL_LENGTH} characters`, { field: 'notifyUrl' });
  }
  return url;
}

function parseThreshold(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw httpError(400, 'Invalid threshold. Expected a non-negative number', { field: 'threshold' });
  }
  return n;
}

// Public projection of a watch: the notify URL and the push endpoint are never
// echoed back (only whether one is configured), so neither can leak via list/get.
export function publicAlert(watch) {
  return {
    id: watch.id,
    type: watch.type,
    query: watch.query,
    key: watch.key,
    threshold: watch.threshold,
    currency: watch.currency,
    active: isRunning(watch, Date.now()),
    createdAt: watch.createdAt,
    endsAt: watch.endsAt,
    lastPrice: watch.lastPrice,
    lastPriceAt: watch.lastPriceAt ?? null,
    triggered: watch.triggered,
    lastTriggeredAt: watch.lastTriggeredAt,
    lastCheckedAt: watch.lastCheckedAt,
    notifyConfigured: Boolean(watch.notifyUrl),
    pushConfigured: Boolean(watch.pushEndpoint)
  };
}

function alertPayload(watch, { total, currency, offer }) {
  return {
    event: 'price_alert',
    alertId: watch.id,
    type: watch.type,
    query: watch.query,
    threshold: watch.threshold,
    price: total,
    currency,
    cheapest: { offerId: offer.id, provider: offer.provider, price: offer.price }
  };
}

// Flex window is a convenience, so an out-of-range value is clamped (1-7 days
// each side) rather than rejected; a missing/garbage value defaults to 3.
function clampFlex(value) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return 3;
  return Math.min(7, Math.max(1, n));
}

// Dates from centerIso-flex to centerIso+flex, dropping any day before today so
// the calendar never offers a past date (which search would reject anyway).
function dateWindow(centerIso, flex, now) {
  const todayIso = new Date(now).toISOString().slice(0, 10);
  const center = Date.parse(`${centerIso}T00:00:00.000Z`);
  const days = [];
  for (let offset = -flex; offset <= flex; offset += 1) {
    const iso = new Date(center + offset * 86400000).toISOString().slice(0, 10);
    if (iso >= todayIso) days.push(iso);
  }
  return days;
}

// Maps a provider failure to a coarse, non-sensitive category so integrators can
// react (retry a timeout, fix a key on auth) without any internal detail leaking.
function classifyProviderError(err) {
  const status = err?.statusCode ?? err?.status;
  if (err?.name === 'AbortError' || /timed out/i.test(err?.message || '')) return 'timeout';
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  return 'unavailable';
}

// Builds the cheapest-price summary independently of the display sort, and
// reports whether the lowest price is genuinely trustworthy: a single currency
// AND every priced offer exposes a verified all-in total (not an estimate).
function summarizePrices(offers) {
  const priced = offers.filter((offer) => comparableAmount(offer) !== null);
  const currencies = new Set(priced.map((offer) => offer.price.currency));
  const sameCurrency = currencies.size <= 1;
  const anyEstimated = priced.some((offer) => offer.price?.estimated === true);
  const anyDemo = offers.some((offer) => offer.freshness === 'demo');
  const priceComparable = priced.length > 0 && sameCurrency && !anyEstimated;
  const byPrice = [...priced].sort((a, b) => comparableAmount(a) - comparableAmount(b));

  const bestByProvider = [];
  const seen = new Set();
  for (const offer of byPrice) {
    if (seen.has(offer.provider)) continue;
    seen.add(offer.provider);
    bestByProvider.push({ provider: offer.provider, offerId: offer.id, price: offer.price });
  }

  const cheapest = byPrice[0]
    ? { offerId: byPrice[0].id, provider: byPrice[0].provider, price: byPrice[0].price }
    : null;

  return {
    currency: currencies.size === 1 ? [...currencies][0] : null,
    priceComparable,
    sameCurrency,
    anyEstimated,
    anyDemo,
    freshness: summarizeFreshness(offers),
    cheapest,
    bestByProvider
  };
}

// One freshness label for the whole result: a single shared value when every
// offer agrees (live/cached/demo), otherwise `mixed`. Never claims `live` unless
// every offer really is live.
function summarizeFreshness(offers) {
  const values = new Set(offers.map((offer) => offer.freshness || 'unknown'));
  if (values.size === 0) return null;
  if (values.size === 1) return [...values][0];
  return 'mixed';
}

function buildMessage(type, rankedCount, summary, { attempted, errored }) {
  if (rankedCount === 0) {
    if (attempted === 0) {
      return { message: 'No providers are currently available for this search.' };
    }
    if (errored === attempted) {
      return { message: 'Travel data sources are temporarily unavailable. Please try again shortly.' };
    }
    if (type === 'airports') {
      return { message: 'No matching airport was found for that code.' };
    }
    if (errored > 0) {
      return { message: 'No offers matched your query. Some sources were unavailable, so more results may exist.' };
    }
    return { message: 'No offers matched your query.' };
  }

  if (!summary.sameCurrency) {
    return { message: 'These offers are in multiple currencies, so the lowest price cannot be compared directly.' };
  }

  const notes = [];
  if (summary.anyDemo) {
    notes.push('Results include demo placeholder data because no live provider is configured for this search; these are not real quotes.');
  } else if (summary.anyEstimated) {
    notes.push('Some prices are estimates or cached fares without full taxes and fees, so the final totals may rank differently.');
  }
  if (errored > 0) {
    notes.push('Some sources were unavailable, so more options may exist.');
  }
  return notes.length ? { message: notes.join(' ') } : {};
}
