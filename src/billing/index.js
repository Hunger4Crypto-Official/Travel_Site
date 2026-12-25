import { fetchJson as defaultFetchJson } from '../utils/httpClient.js';
import { createStripeGateway } from './paymentGateway.js';
import { BillingService } from './billingService.js';

// Real charges stay refused, even with live Stripe keys set, until everything in
// docs/going-live.md is done. The main reason is that the paid benefits apply only
// to bookings made here, and those are not open yet.
const LIVE_CHARGES_READY = false;

// Assemble the billing service: a Stripe gateway (sandbox until a secret key is
// set) plus the shared AccountStore it upgrades/downgrades. Returns null when
// billing is disabled or accounts are not available. fetchJson is injectable
// for tests. Gateway request bodies are already form-encoded strings, so no
// body serialization is needed here, only a timeout.
export function createBillingService(config, accountStore, { fetchJson = defaultFetchJson, logger = null } = {}) {
  if (!config.billingEnabled || !accountStore) return null;

  const gatewayFetch = (url, options = {}) => fetchJson(url, { ...options, timeoutMs: config.providerTimeoutMs });
  const gateway = createStripeGateway({ secretKey: config.stripeSecretKey, fetchJson: gatewayFetch });

  return new BillingService({
    store: accountStore,
    gateway,
    priceIds: { silver: config.stripePriceSilver, gold: config.stripePriceGold },
    webhookSecret: config.stripeWebhookSecret,
    appUrl: config.appUrl,
    production: config.nodeEnv === 'production',
    liveCharges: LIVE_CHARGES_READY,
    logger
  });
}
