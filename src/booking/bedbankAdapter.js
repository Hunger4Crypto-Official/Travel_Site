// Bedbank (Hotelbeds APItude style) booking adapter.
//
// Factory-built and dependency-injected in the same shape as the notifier:
// the caller supplies `fetchJson` (so tests never touch the network) and a
// `now` clock (so the request signature is deterministic under test). When no
// apiKey/secret pair is provided the adapter runs in a sandbox simulation and
// makes no network calls at all.
//
// --- Real Hotelbeds booking flow -------------------------------------------
//
// Hotelbeds APItude is a two-step flow: you first check a cached rate
// (CheckRate) to obtain a fresh `rateKey`, then confirm the booking by POSTing
// to the Booking endpoint with that rateKey plus holder and pax details. The
// Hotelbeds search attaches `details.rateKey` only for rates that are bookable as
// they are; an offer without one is refused, never booked by hotel code.
//
//   POST https://api.hotelbeds.com/hotel-api/1.0/bookings          (production)
//   POST https://api.test.hotelbeds.com/hotel-api/1.0/bookings     (test)
//   DELETE .../hotel-api/1.0/bookings/{reference}?cancellationFlag=SIMULATION
//          what cancelling would cost; changes nothing
//   DELETE .../hotel-api/1.0/bookings/{reference}?cancellationFlag=CANCELLATION
//   GET    .../hotel-api/1.0/bookings/{reference}                  (current state)
//
// A cancellation answers with the fee (hotel.cancellationAmount), not the refund.
// Their reference pages were not readable when this was written, so check both
// calls in the test environment before going live.
//
// --- X-Signature scheme -----------------------------------------------------
//
// Every request is authenticated with an Api-key header and an X-Signature
// header. The signature is the SHA-256 hex digest of the concatenation of the
// public API key, the shared secret, and the current time in whole Unix
// seconds:
//
//   X-Signature = sha256hex( apiKey + secret + floor(Date.now() / 1000) )
//
// The signature is time-bounded, so it is recomputed for each call from the
// injected `now` clock.

import { createHash } from 'node:crypto';
import { confirmCancellation } from './cancellation.js';

const PROD_BASE = 'https://api.hotelbeds.com/hotel-api/1.0';
const TEST_BASE = 'https://api.test.hotelbeds.com/hotel-api/1.0';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const SANDBOX_REF = 'hotelbeds_sandbox_';
const NO_REFUND = { amount: null, currency: null };

// What is left of the booked price after the cancellation fee. Unknown, and never
// guessed, when the answer has no fee or it is in another currency.
function refundOf(booking, bookedPrice) {
  const fee = booking?.hotel?.cancellationAmount;
  const amount = Number(bookedPrice?.total) - Number(fee);
  if (fee == null || !Number.isFinite(amount) || (booking.currency && booking.currency !== bookedPrice.currency)) return NO_REFUND;
  return { amount: Math.max(0, Math.round(amount * 100) / 100), currency: bookedPrice.currency };
}

function clientError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function createBedbankAdapter({
  apiKey = null,
  secret = null,
  env = 'test',
  fetchJson = null,
  now = () => Date.now()
} = {}) {
  const live = Boolean(apiKey && secret);
  const baseUrl = env === 'production' ? PROD_BASE : TEST_BASE;

  function signature() {
    const stamp = Math.floor(now() / 1000);
    return createHash('sha256').update(apiKey + secret + stamp).digest('hex');
  }

  function authHeaders() {
    return {
      'Api-key': apiKey,
      'X-Signature': signature(),
      'Content-Type': 'application/json',
      Accept: 'application/json'
    };
  }

  function canBook(offer) {
    const rateKey = offer?.details?.rateKey;
    return typeof rateKey === 'string' && rateKey !== '';
  }

  async function book({ offer, passengers, contact } = {}) {
    if (!offer || typeof offer !== 'object' || typeof offer.id !== 'string' ||
        !offer.price || typeof offer.price !== 'object') {
      throw clientError('A valid hotel offer is required to book');
    }

    const lead = Array.isArray(passengers) ? passengers[0] : null;
    if (!lead || typeof lead.givenName !== 'string' || lead.givenName.trim() === '' ||
        typeof lead.familyName !== 'string' || lead.familyName.trim() === '') {
      throw clientError('A lead guest with a given and family name is required');
    }

    if (!contact || typeof contact.email !== 'string' || !EMAIL_RE.test(contact.email)) {
      throw clientError('A contact email is required to book');
    }

    if (!live) {
      const confirmation = createHash('sha1')
        .update(offer.id)
        .digest('hex')
        .slice(0, 8)
        .toUpperCase();
      return {
        providerRef: `${SANDBOX_REF}${offer.id}`,
        confirmation,
        status: 'confirmed',
        bookedPrice: { total: offer.price.total, currency: offer.price.currency },
        live: false
      };
    }

    if (!canBook(offer)) throw clientError('This hotel rate cannot be booked here. Please book it on the provider site.');
    const body = {
      holder: { name: lead.givenName, surname: lead.familyName },
      rooms: [{
        rateKey: offer.details.rateKey,
        paxes: [{ roomId: 1, type: 'AD', name: lead.givenName, surname: lead.familyName }]
      }],
      clientReference: 'THE-TRAVEL-CLUB'
    };

    let response;
    try {
      response = await fetchJson(`${baseUrl}/bookings`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(body)
      });
    } catch (err) {
      throw Object.assign(
        clientError('The hotel could not be booked right now. Please try again.', 502),
        { cause: err }
      );
    }

    const booking = response?.booking ?? {};
    const reference = booking.reference;
    // Without a reference there is nothing to show, cancel, or look up.
    if (!reference) throw clientError('The hotel did not confirm this booking. Please check before trying again.', 502);
    const bookedPrice = booking.totalNet != null
      ? { total: booking.totalNet, currency: booking.currency ?? offer.price.currency }
      : { total: offer.price.total, currency: offer.price.currency };

    return {
      providerRef: reference,
      confirmation: reference,
      status: 'confirmed',
      bookedPrice,
      live: true
    };
  }

  // True for a booking the sandbox made up. A real one is never "cancelled" here
  // while Hotelbeds is not connected.
  function isSimulated(providerRef) {
    if (typeof providerRef !== 'string' || providerRef.trim() === '') {
      throw clientError('A booking reference is required to cancel');
    }
    if (providerRef.startsWith(SANDBOX_REF)) return true;
    if (!live) throw Object.assign(clientError('This booking cannot be cancelled right now because the hotel connection is off. It is still active.', 502), { refused: true });
    return false;
  }

  const bookingUrl = (providerRef) => `${baseUrl}/bookings/${encodeURIComponent(providerRef)}`;

  // Ask what cancelling would refund. This changes nothing.
  async function quoteCancel({ providerRef, bookedPrice } = {}) {
    if (isSimulated(providerRef)) return { quoteId: null, refund: NO_REFUND, expiresAt: null };
    try {
      const response = await fetchJson(`${bookingUrl(providerRef)}?cancellationFlag=SIMULATION`, { method: 'DELETE', headers: authHeaders() });
      return { quoteId: null, refund: refundOf(response?.booking, bookedPrice), expiresAt: null };
    } catch (err) {
      throw Object.assign(clientError('The refund could not be looked up right now. Your booking is still active. Please try again.', 502), { cause: err });
    }
  }

  async function confirmCancel({ providerRef, bookedPrice } = {}) {
    if (isSimulated(providerRef)) return { status: 'cancelled', refund: NO_REFUND };
    const { booking } = await confirmCancellation({
      confirm: () => fetchJson(`${bookingUrl(providerRef)}?cancellationFlag=CANCELLATION`, { method: 'DELETE', headers: authHeaders() }),
      lookup: () => fetchJson(bookingUrl(providerRef), { headers: authHeaders() }),
      done: (response) => response?.booking?.status === 'CANCELLED'
    });
    return { status: 'cancelled', refund: refundOf(booking, bookedPrice) };
  }

  return {
    name: 'bedbank',
    supports: 'hotels',
    live,
    env,
    // Not yet: no customer payment is taken, and only the lead guest is sent. The
    // full list is in docs/going-live.md.
    productionReady: false,
    canBook,
    book,
    quoteCancel,
    confirmCancel
  };
}
