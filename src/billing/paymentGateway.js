// Stripe billing gateway.
//
// Shape mirrors src/booking/duffelAdapter.js and src/utils/notifier.js: a
// factory that takes an injected network function (fetchJson) so it is trivially
// testable, supports a deterministic sandbox mode when no secret key is
// configured, and never leaks raw upstream errors to the caller. Client-facing
// strings avoid em dashes on purpose.
//
// --- Real Stripe endpoints (documented, sandbox short-circuits them) ---------
// Stripe's REST API accepts application/x-www-form-urlencoded request bodies and
// returns JSON. LIVE mode talks to:
//   POST   /v1/customers                      create a customer
//   GET    /v1/subscriptions?customer=...     what the customer pays for now
//   GET    /v1/subscriptions/{id}             current state behind a webhook
//   POST   /v1/subscriptions/{id}             change the plan
//   DELETE /v1/subscriptions/{id}             cancel
//   POST   /v1/checkout/sessions              Stripe's own payment page
//   GET    /v1/checkout/sessions?status=open  payment pages not finished yet
//   POST   /v1/checkout/sessions/{id}/expire  close one of them
// Cards are entered on Stripe's page only. `priceId` is NOT an amount: it is a
// configured Stripe Price id (price_...) created ahead of time in the Stripe
// dashboard and mapped per membership tier.

import { createHmac, timingSafeEqual } from 'node:crypto';

const API = 'https://api.stripe.com/v1';

// Pinned so that a change of the account's default version cannot change the
// shape of a response. Before raising it, read https://docs.stripe.com/changelog
// and update the fixtures in test/billing.
export const STRIPE_API_VERSION = '2026-12-16.endive';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const SANDBOX_ID = /^(cus|sub)_sandbox_/;

// Statuses of a subscription that never started or is over.
const NOT_RUNNING = new Set(['incomplete', 'incomplete_expired', 'canceled']);

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

// `outcomeKnown` says that no money can have moved, so the member may try again.
function upstreamFailure(cause, outcomeKnown) {
  const err = new Error('The payment provider could not be reached right now. Please try again.');
  err.statusCode = 502;
  err.expose = outcomeKnown;
  err.cause = cause;
  return err;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

export function createStripeGateway({ secretKey = null, fetchJson = null, now = () => Date.now() } = {}) {
  const live = Boolean(secretKey);

  // Issue a request to Stripe, wrapping any rejection into a client-safe 502 that
  // keeps the raw upstream error on `.cause`. `charges` marks a request that can
  // take money: when it fails without a clear refusal, the outcome is unknown.
  async function stripeRequest(method, path, { query = null, form = null, idempotencyKey = null, charges = false } = {}) {
    const options = {
      method,
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Stripe-Version': STRIPE_API_VERSION
      }
    };
    if (idempotencyKey) options.headers['Idempotency-Key'] = idempotencyKey;
    if (form) options.body = new URLSearchParams(form).toString();
    const url = `${API}${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
    try {
      return await fetchJson(url, options);
    } catch (err) {
      const refused = err.statusCode >= 400 && err.statusCode < 500;
      throw upstreamFailure(err, refused || !charges);
    }
  }

  const subscriptionPath = (id) => `/subscriptions/${encodeURIComponent(id)}`;

  // False for an id made up by the sandbox when talking to Stripe, and for a
  // real one when no key is set. Neither can be acted on.
  function owns(id) {
    return live !== SANDBOX_ID.test(id);
  }

  async function createCustomer({ email, userId } = {}) {
    if (!isNonEmptyString(email) || !isNonEmptyString(userId)) {
      throw badRequest('A member email and id are required to set up billing');
    }

    if (!live) {
      return { customerId: `cus_sandbox_${userId}` };
    }

    // Keyed by member, so simultaneous first attempts share one customer.
    const data = await stripeRequest('POST', '/customers', {
      form: { email, 'metadata[userId]': userId },
      idempotencyKey: `customer-${userId}`
    });
    return { customerId: data.id };
  }

  // Open a payment page for a new subscription. Nothing is charged until the
  // member pays there; the webhook then reports the subscription.
  async function createCheckoutSession({ customerId, userId, priceId, successUrl, cancelUrl, idempotencyKey = null } = {}) {
    if (!isNonEmptyString(customerId)) throw badRequest('A billing customer is required');
    if (!isNonEmptyString(priceId)) throw badRequest('A price is not configured for that tier');
    const data = await stripeRequest('POST', '/checkout/sessions', {
      form: {
        mode: 'subscription',
        customer: customerId,
        client_reference_id: userId,
        'line_items[0][price]': priceId,
        'line_items[0][quantity]': '1',
        'subscription_data[metadata][userId]': userId,
        success_url: successUrl,
        cancel_url: cancelUrl
      },
      idempotencyKey: idempotencyKey && `${idempotencyKey}-checkout`
    });
    return { url: data.url };
  }

  // Close payment pages left open earlier (another tab, a changed mind), so that
  // a member cannot pay on two of them.
  async function expireOpenCheckouts({ customerId } = {}) {
    const { data } = await stripeRequest('GET', '/checkout/sessions', { query: { customer: customerId, status: 'open', limit: '100' } });
    for (const session of data) {
      await stripeRequest('POST', `/checkout/sessions/${encodeURIComponent(session.id)}/expire`);
    }
  }

  // The customer's subscriptions that are running, paid or not.
  async function listSubscriptions({ customerId } = {}) {
    const { data } = await stripeRequest('GET', '/subscriptions', {
      query: { customer: customerId, limit: '100', 'expand[]': 'data.latest_invoice' }
    });
    return data.map(readSubscription).filter((subscription) => !NOT_RUNNING.has(subscription.status));
  }

  async function getSubscription({ subscriptionId } = {}) {
    return readSubscription(await stripeRequest('GET', subscriptionPath(subscriptionId)));
  }

  // Move a subscription to another price. The difference for the rest of the paid
  // month is invoiced now, and the new plan applies only once that is paid.
  async function changeSubscription({ subscriptionId, itemId, priceId, idempotencyKey = null } = {}) {
    if (!isNonEmptyString(priceId)) throw badRequest('A price is not configured for that tier');
    const data = await stripeRequest('POST', subscriptionPath(subscriptionId), {
      form: {
        'items[0][id]': itemId,
        'items[0][price]': priceId,
        proration_behavior: 'always_invoice',
        payment_behavior: 'pending_if_incomplete',
        'expand[]': 'latest_invoice'
      },
      idempotencyKey: idempotencyKey && `${idempotencyKey}-change`,
      charges: true
    });
    return { ...readSubscription(data), paymentPending: Boolean(data.pending_update) };
  }

  // Sandbox only: a subscription that is active at once, with nothing charged.
  function simulateSubscription({ customerId } = {}) {
    if (live) throw new Error('Subscriptions are never simulated with a Stripe key set');
    return { subscriptionId: `sub_sandbox_${customerId}`, status: 'active', currentPeriodEnd: now() + THIRTY_DAYS_MS };
  }

  async function cancelSubscription({ subscriptionId } = {}) {
    if (!isNonEmptyString(subscriptionId)) {
      throw badRequest('A subscription id is required to cancel');
    }

    if (!live) {
      return { subscriptionId, status: 'canceled' };
    }

    const data = await stripeRequest('DELETE', subscriptionPath(subscriptionId));
    return { subscriptionId: data.id, status: data.status };
  }

  // Verify a Stripe-Signature header against the raw request body. Never throws:
  // any parse/validation problem or crypto mismatch yields a plain false so the
  // caller can treat verification as a simple boolean gate.
  function verifyWebhookSignature({ payload, signature, secret, toleranceSec = 300 } = {}) {
    if (!isNonEmptyString(secret) || !isNonEmptyString(signature) || !isNonEmptyString(payload)) {
      return false;
    }

    let timestamp = null;
    const candidates = [];
    for (const part of signature.split(',')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (key === 't') timestamp = value;
      else if (key === 'v1') candidates.push(value);
    }

    if (!isNonEmptyString(timestamp) || candidates.length === 0) return false;

    const ts = Number(timestamp);
    if (!Number.isFinite(ts)) return false;
    if (Math.abs(Math.floor(now() / 1000) - ts) > toleranceSec) return false;

    const expected = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
    const expectedBuf = Buffer.from(expected, 'utf8');

    for (const candidate of candidates) {
      const candidateBuf = Buffer.from(candidate, 'utf8');
      // timingSafeEqual throws on unequal lengths; a length mismatch simply is
      // not a match, so skip it without throwing.
      if (candidateBuf.length !== expectedBuf.length) continue;
      if (timingSafeEqual(candidateBuf, expectedBuf)) return true;
    }
    return false;
  }

  function parseWebhookEvent(rawBody) {
    try {
      return JSON.parse(rawBody);
    } catch {
      throw badRequest('Invalid webhook payload');
    }
  }

  return {
    name: 'stripe',
    live,
    // Stripe says so in the key itself. Test keys take test cards, not money.
    testMode: live && /^(sk|rk)_test_/.test(secretKey),
    owns,
    createCustomer,
    createCheckoutSession,
    expireOpenCheckouts,
    listSubscriptions,
    getSubscription,
    changeSubscription,
    simulateSubscription,
    cancelSubscription,
    readSubscription,
    verifyWebhookSignature,
    parseWebhookEvent
  };
}

// Stripe's subscription object, reduced to what we use. The billing period lives
// on the items since API version 2025-03-31.
function readSubscription(data) {
  const item = data?.items?.data?.[0];
  return {
    subscriptionId: data?.id ?? null,
    customerId: data?.customer ?? null,
    userId: data?.metadata?.userId ?? null,
    status: data?.status ?? null,
    itemId: item?.id ?? null,
    priceId: item?.price?.id ?? null,
    currentPeriodEnd: Number.isFinite(item?.current_period_end) ? item.current_period_end * 1000 : null,
    // Where an unpaid invoice can be paid; present only when it was expanded.
    paymentUrl: data?.latest_invoice?.hosted_invoice_url ?? null
  };
}
