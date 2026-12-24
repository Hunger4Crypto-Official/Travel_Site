import { test } from 'node:test';
import assert from 'node:assert/strict';
import { productionReadiness, assertProductionReady } from '../../src/config/validate.js';

function goodConfig(overrides = {}) {
  return {
    nodeEnv: 'production',
    accountsEnabled: true,
    sessionSecret: 'a-very-long-session-secret',
    offerSigningSecret: 'a-very-long-offer-secret',
    billingEnabled: true,
    stripeSecretKey: 'sk_live_example',
    stripeWebhookSecret: 'whsec_example',
    allowedOrigins: ['https://example.com'],
    alertsWebhooksEnabled: false,
    bookingEnabled: true,
    loyaltyEnabled: true,
    alertsEnabled: true,
    databaseUrl: 'postgres://travel@db/travel',
    ...overrides
  };
}

test('non-production returns ok with no issues', () => {
  const result = productionReadiness({ nodeEnv: 'development' });
  assert.deepEqual(result, { ok: true, issues: [] });
});

test('fully-configured production config returns ok:true', () => {
  const result = productionReadiness(goodConfig());
  assert.equal(result.ok, true);
  assert.deepEqual(result.issues, []);
});

test('missing SESSION_SECRET when accounts enabled triggers issue', () => {
  const result = productionReadiness(goodConfig({ sessionSecret: null }));
  assert.equal(result.ok, false);
  assert.ok(result.issues.includes('SESSION_SECRET must be set in production'));
});

test('missing session secret is not flagged when accounts disabled', () => {
  const result = productionReadiness(goodConfig({ accountsEnabled: false, sessionSecret: null }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.issues, []);
});

test('missing OFFER_SIGNING_SECRET triggers issue', () => {
  const result = productionReadiness(goodConfig({ offerSigningSecret: null }));
  assert.equal(result.ok, false);
  assert.ok(result.issues.includes('OFFER_SIGNING_SECRET must be set in production'));
});

test('short SESSION_SECRET triggers length issue', () => {
  const result = productionReadiness(goodConfig({ sessionSecret: 'short' }));
  assert.equal(result.ok, false);
  assert.ok(result.issues.includes('SESSION_SECRET must be at least 16 characters'));
});

test('short OFFER_SIGNING_SECRET triggers length issue', () => {
  const result = productionReadiness(goodConfig({ offerSigningSecret: 'short' }));
  assert.equal(result.ok, false);
  assert.ok(result.issues.includes('OFFER_SIGNING_SECRET must be at least 16 characters'));
});

test('missing STRIPE_WEBHOOK_SECRET when Stripe live triggers issue', () => {
  const result = productionReadiness(goodConfig({ stripeWebhookSecret: null }));
  assert.equal(result.ok, false);
  assert.ok(result.issues.includes('STRIPE_WEBHOOK_SECRET must be set when Stripe billing is live'));
});

test('stripe webhook not required when billing disabled', () => {
  const result = productionReadiness(goodConfig({ billingEnabled: false, stripeWebhookSecret: null }));
  assert.equal(result.ok, true);
});

test('stripe webhook not required when no stripe secret key', () => {
  const result = productionReadiness(goodConfig({ stripeSecretKey: null, stripeWebhookSecret: null }));
  assert.equal(result.ok, true);
});

test('wildcard origin with accounts enabled triggers CSRF issue', () => {
  const result = productionReadiness(goodConfig({ allowedOrigins: ['*'] }));
  assert.equal(result.ok, false);
  assert.ok(result.issues.includes('ALLOWED_ORIGINS must not be a wildcard when cookie sessions are enabled (CSRF risk)'));
});

test('wildcard origin without accounts is allowed', () => {
  const result = productionReadiness(goodConfig({ allowedOrigins: ['*'], accountsEnabled: false }));
  assert.equal(result.ok, true);
});

test('alert webhooks may be enabled in production', () => {
  // Delivery is limited to https and to checked public addresses (notifier.js).
  assert.equal(productionReadiness(goodConfig({ alertsWebhooksEnabled: true })).ok, true);
});

test('production needs storage that survives a restart', () => {
  const none = productionReadiness(goodConfig({ databaseUrl: null }));
  assert.deepEqual(none.issues, ['DATABASE_URL must be set in production (or, for a single instance, ACCOUNTS_FILE, ORDERS_FILE, IDEMPOTENCY_FILE, LOYALTY_FILE, ALERTS_FILE)']);
  // Only what is still missing is named, and a disabled feature needs nothing.
  const partial = productionReadiness(goodConfig({ databaseUrl: null, accountsFile: 'a', idempotencyFile: 'i', loyaltyFile: 'l', alertsFile: 'w' }));
  assert.match(partial.issues[0], /for a single instance, ORDERS_FILE\)/);
  assert.equal(productionReadiness(goodConfig({ databaseUrl: null, accountsFile: 'a', idempotencyFile: 'i', loyaltyFile: 'l', ordersFile: 'o', alertsFile: 'w' })).ok, true);
  // API key holders can save watches too, so watches need storage without accounts.
  assert.match(productionReadiness(goodConfig({ databaseUrl: null, accountsEnabled: false, bookingEnabled: false })).issues[0], /ALERTS_FILE\)/);
  assert.equal(productionReadiness(goodConfig({ databaseUrl: null, accountsEnabled: false, bookingEnabled: false, alertsEnabled: false })).ok, true);
});

test('assertProductionReady throws on bad config', () => {
  assert.throws(
    () => assertProductionReady(goodConfig({ offerSigningSecret: null })),
    /Unsafe production configuration: OFFER_SIGNING_SECRET must be set in production/
  );
});

test('assertProductionReady does not throw on good config', () => {
  assert.doesNotThrow(() => assertProductionReady(goodConfig()));
});

test('half an email setup triggers an issue', () => {
  const email = { resendApiKey: 're_x', emailFrom: 'club@example.com', appUrl: 'https://club.example' };
  assert.equal(productionReadiness(goodConfig(email)).ok, true);
  for (const missing of Object.keys(email)) {
    assert.match(productionReadiness(goodConfig({ ...email, [missing]: null })).issues.join(), /RESEND_API_KEY, EMAIL_FROM, and APP_URL/, missing);
  }
});
