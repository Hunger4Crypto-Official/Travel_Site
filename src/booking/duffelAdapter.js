// Duffel flight-booking adapter.
//
// Shape mirrors src/utils/notifier.js: a factory that takes an injected network
// function (fetchJson) so it is trivially testable, supports a disabled/sandbox
// mode when no token is configured, and never leaks raw upstream errors to the
// caller. Client-facing strings avoid em dashes on purpose.
//
// --- Real Duffel order flow (documented, sandbox short-circuits it) ----------
// The production Duffel flow is a two-step dance:
//   1. Create an offer request (POST /air/offer_requests) with the journey and
//      passenger cabin/loyalty details. Duffel returns a set of live offers.
//   2. The caller picks one offer; its `offer.id` is a *live* Duffel offer id
//      that expires quickly. That id is then used to create an order
//      (POST /air/orders) of type 'instant' with the mapped passengers and a
//      balance payment for the offer total.
// This adapter handles step 2 only: `offer.id` MUST be a live Duffel offer id
// obtained from a fresh search, and none of our search providers returns one
// yet (see docs/going-live.md).
//
// Cancellation is two steps as well: creating an order cancellation
// (POST /air/order_cancellations) only asks what the refund would be, and
// POST /air/order_cancellations/{id}/actions/confirm cancels the booking. Only
// the latest quote can be confirmed, and only before its expires_at.

import { createHash } from 'node:crypto';
import { confirmCancellation } from './cancellation.js';

// Deliberately permissive shape check, matching src/accounts/accountService.js.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ORDERS_URL = 'https://api.duffel.com/air/orders';
const CANCELLATIONS_URL = 'https://api.duffel.com/air/order_cancellations';
const SANDBOX_REF = 'duffel_sandbox_';
const NO_REFUND = { amount: null, currency: null };

// Duffel sends null when the airline would not say.
function refundOf(data) {
  return data.refund_amount == null ? NO_REFUND : { amount: Number(data.refund_amount), currency: data.refund_currency ?? null };
}

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function upstreamFailure(message, cause) {
  const err = new Error(message);
  err.statusCode = 502;
  if (cause) err.cause = cause;
  return err;
}

// Deterministic 6-char uppercase base36 confirmation derived from the offer id.
// Uses sha1 so a given offer always yields the same simulated reference.
function simulatedConfirmation(id) {
  const digest = createHash('sha1').update(String(id)).digest('hex');
  // Fold the leading hex into a base36 string and take six uppercase chars.
  return BigInt('0x' + digest.slice(0, 12)).toString(36).toUpperCase().slice(0, 6).padStart(6, '0');
}

function mapPassengers(passengers) {
  return passengers.map((p) => ({
    type: 'adult',
    given_name: p.givenName,
    family_name: p.familyName
  }));
}

export function createDuffelAdapter({ token = null, env = 'test', fetchJson = null, now = () => Date.now() } = {}) {
  const live = Boolean(token);
  // Duffel decides test or live from the token itself, so a live token is live
  // whatever DUFFEL_ENV says.
  if (live && token.startsWith('duffel_live_')) env = 'production';

  // Only Duffel's own offers can be booked with Duffel. Fares found through other
  // sources have ids it does not know.
  function canBook(offer) {
    return typeof offer?.id === 'string' && offer.id.startsWith('off_');
  }

  async function book({ offer, passengers, contact, idempotencyKey = null } = {}) {
    // --- Validation (client-safe 400s, no em dashes) -------------------------
    if (!offer || typeof offer !== 'object' || typeof offer.id !== 'string' || !offer.price || typeof offer.price !== 'object') {
      throw badRequest('A valid flight offer is required to book');
    }
    if (!Array.isArray(passengers) || passengers.length === 0 ||
        !passengers.every((p) => p && typeof p.givenName === 'string' && p.givenName.trim() !== '' &&
                                 typeof p.familyName === 'string' && p.familyName.trim() !== '')) {
      throw badRequest('At least one passenger with a given and family name is required');
    }
    if (!contact || typeof contact.email !== 'string' || !EMAIL_RE.test(contact.email.trim())) {
      throw badRequest('A contact email is required to book');
    }

    // --- Sandbox: deterministic simulation, no network -----------------------
    if (!live) {
      return {
        providerRef: `${SANDBOX_REF}${offer.id}`,
        confirmation: simulatedConfirmation(offer.id),
        status: 'confirmed',
        bookedPrice: { total: offer.price.total, currency: offer.price.currency },
        live: false
      };
    }

    // --- Live: create the order with the pre-selected live offer id ----------
    if (!canBook(offer)) throw badRequest('This fare cannot be booked here. Please book it on the provider site.');
    const body = {
      data: {
        type: 'instant',
        selected_offers: [offer.id],
        passengers: mapPassengers(passengers),
        payments: [{ type: 'balance', amount: String(offer.price.total), currency: offer.price.currency }],
        // Duffel documents no idempotency header. Recording the key on the order
        // makes one whose response was lost findable in their dashboard.
        ...(idempotencyKey ? { metadata: { idempotency_key: idempotencyKey } } : {})
      }
    };

    let response;
    try {
      response = await fetchJson(ORDERS_URL, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(body)
      });
    } catch (err) {
      throw upstreamFailure('The flight could not be booked with the airline right now. Please try again.', err);
    }

    const data = response?.data ?? {};
    // Without an order id there is nothing to show, cancel, or look up.
    if (!data.id) throw upstreamFailure('The airline did not confirm this booking. Please check before trying again.');
    return {
      providerRef: data.id,
      confirmation: data.booking_reference,
      status: 'confirmed',
      bookedPrice: {
        total: Number(data.total_amount ?? offer.price.total),
        currency: data.total_currency ?? offer.price.currency
      },
      live: true
    };
  }

  const authHeaders = () => ({
    Authorization: `Bearer ${token}`,
    'Duffel-Version': 'v2',
    'Content-Type': 'application/json'
  });

  // True for a booking the sandbox made up. A real one is never "cancelled" here
  // while Duffel is not connected.
  function isSimulated(providerRef) {
    if (typeof providerRef !== 'string' || providerRef.trim() === '') {
      throw badRequest('A booking reference is required to cancel');
    }
    if (providerRef.startsWith(SANDBOX_REF)) return true;
    if (!live) throw Object.assign(upstreamFailure('This booking cannot be cancelled right now because the airline connection is off. It is still active.'), { refused: true });
    return false;
  }

  // Ask what cancelling would refund. This changes nothing.
  async function quoteCancel({ providerRef } = {}) {
    if (isSimulated(providerRef)) return { quoteId: null, refund: NO_REFUND, expiresAt: null };
    let response;
    try {
      response = await fetchJson(CANCELLATIONS_URL, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ data: { order_id: providerRef } })
      });
    } catch (err) {
      throw upstreamFailure('The refund could not be looked up right now. Your booking is still active. Please try again.', err);
    }
    const data = response?.data ?? {};
    if (!data.id) throw upstreamFailure('The refund could not be looked up right now. Your booking is still active. Please try again.');
    return { quoteId: data.id, refund: refundOf(data), expiresAt: Date.parse(data.expires_at) || null };
  }

  // Cancel the booking on the terms of that quote.
  async function confirmCancel({ providerRef, quoteId } = {}) {
    if (isSimulated(providerRef)) return { status: 'cancelled', refund: NO_REFUND };
    if (typeof quoteId !== 'string' || quoteId === '') throw badRequest('A refund quote is required to cancel');
    const url = `${CANCELLATIONS_URL}/${encodeURIComponent(quoteId)}`;
    const { data } = await confirmCancellation({
      confirm: () => fetchJson(`${url}/actions/confirm`, { method: 'POST', headers: authHeaders() }),
      lookup: () => fetchJson(url, { headers: authHeaders() }),
      done: (response) => Boolean(response?.data?.confirmed_at)
    });
    return { status: 'cancelled', refund: refundOf(data) };
  }

  return {
    name: 'duffel',
    supports: 'flights',
    live,
    // Not yet: no customer payment is taken, no search returns Duffel offers, and
    // the passenger details Duffel requires are not collected. The full list is in
    // docs/going-live.md.
    productionReady: false,
    env,
    now,
    canBook,
    book,
    quoteCancel,
    confirmCancel
  };
}
