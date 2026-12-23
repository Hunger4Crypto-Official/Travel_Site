import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountStore } from '../../src/accounts/accountStore.js';
import { createBillingService } from '../../src/billing/index.js';
import { fakeStripe } from '../helpers/fakeStripe.js';

const baseConfig = {
  billingEnabled: true, stripeSecretKey: null, stripeWebhookSecret: null,
  stripePriceSilver: null, stripePriceGold: null, providerTimeoutMs: 8000
};

test('createBillingService returns null when disabled or without an account store', () => {
  assert.equal(createBillingService({ ...baseConfig, billingEnabled: false }, new AccountStore({})), null);
  assert.equal(createBillingService(baseConfig, null), null);
  const svc = createBillingService(baseConfig, new AccountStore({}));
  assert.equal(svc.gateway.live, false);
});

test('a Stripe test key works outside production, through the injected fetch with a timeout', async () => {
  const stripe = fakeStripe();
  const timeouts = new Set();
  const store = new AccountStore({});
  const user = store.create({ email: 'a@b.com', passwordHash: 'h' });
  const keys = { stripeSecretKey: 'sk_test_x', stripeWebhookSecret: 'whsec_x', stripePriceSilver: 'price_s', stripePriceGold: 'price_g', appUrl: 'http://localhost:3000' };
  const svc = createBillingService({ ...baseConfig, ...keys }, store, { fetchJson: (url, options) => { timeouts.add(options.timeoutMs); return stripe.fetchJson(url, options); } });
  assert.equal(svc.mode(), 'test');
  assert.equal((await svc.subscribe(user, 'gold')).checkoutUrl, 'https://checkout.stripe.com/c/cs_1');
  assert.deepEqual([...timeouts], [8000]);
});

test('live keys alone never open charging, in production or anywhere else', async () => {
  const stripe = fakeStripe();
  const store = new AccountStore({});
  const user = store.create({ email: 'a@b.com', passwordHash: 'h' });
  const keys = { stripeSecretKey: 'sk_live_x', stripeWebhookSecret: 'whsec_x', stripePriceSilver: 'price_s', stripePriceGold: 'price_g', appUrl: 'https://club.example' };
  for (const nodeEnv of ['production', 'development']) {
    const svc = createBillingService({ ...baseConfig, ...keys, nodeEnv }, store, { fetchJson: stripe.fetchJson });
    await assert.rejects(() => svc.subscribe(user, 'gold'), (err) => err.statusCode === 503);
  }
  assert.deepEqual(stripe.calls, []);
});
