const MIN_SECRET_LENGTH = 16;

export function productionReadiness(config) {
  const issues = [];
  if (config.nodeEnv !== 'production') {
    return { ok: true, issues };
  }

  if (config.accountsEnabled && !config.sessionSecret) {
    issues.push('SESSION_SECRET must be set in production');
  }

  if (!config.offerSigningSecret) {
    issues.push('OFFER_SIGNING_SECRET must be set in production');
  }

  const secrets = [
    ['SESSION_SECRET', config.sessionSecret],
    ['OFFER_SIGNING_SECRET', config.offerSigningSecret]
  ];
  for (const [name, value] of secrets) {
    if (value && value.length < MIN_SECRET_LENGTH) {
      issues.push(`${name} must be at least ${MIN_SECRET_LENGTH} characters`);
    }
  }

  // Without storage that survives a restart, every deploy would silently erase
  // members, orders, points, and price watches. The files suit a single instance only.
  if (!config.databaseUrl) {
    const missing = [
      ['ACCOUNTS_FILE', config.accountsEnabled, config.accountsFile],
      ['ORDERS_FILE', config.bookingEnabled, config.ordersFile],
      ['IDEMPOTENCY_FILE', config.bookingEnabled || config.accountsEnabled, config.idempotencyFile],
      ['LOYALTY_FILE', config.accountsEnabled && config.loyaltyEnabled, config.loyaltyFile],
      ['ALERTS_FILE', config.alertsEnabled, config.alertsFile]
    ].filter(([, enabled, file]) => enabled && !file).map(([name]) => name);
    if (missing.length > 0) {
      issues.push(`DATABASE_URL must be set in production (or, for a single instance, ${missing.join(', ')})`);
    }
  }

  if (config.billingEnabled && config.stripeSecretKey && !config.stripeWebhookSecret) {
    issues.push('STRIPE_WEBHOOK_SECRET must be set when Stripe billing is live');
  }

  // Half a setup would leave members waiting for an email that is never sent.
  if (Boolean(config.resendApiKey) !== Boolean(config.emailFrom) || (config.resendApiKey && !config.appUrl)) {
    issues.push('RESEND_API_KEY, EMAIL_FROM, and APP_URL must be set together');
  }

  if (config.allowedOrigins.includes('*') && config.accountsEnabled) {
    issues.push('ALLOWED_ORIGINS must not be a wildcard when cookie sessions are enabled (CSRF risk)');
  }

  return { ok: issues.length === 0, issues };
}

export function assertProductionReady(config) {
  const { ok, issues } = productionReadiness(config);
  if (!ok) {
    throw new Error('Unsafe production configuration: ' + issues.join('; '));
  }
}
