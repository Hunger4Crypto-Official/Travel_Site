import { randomUUID } from 'node:crypto';
import { getTier } from '../accounts/membership.js';
import { verifyOfferLock } from './offerLock.js';
import { isIsoDate } from '../engine/queryValidation.js';
import { cityOfAirport } from '../utils/geo.js';

const SUPPORTED = new Set(['flights', 'hotels', 'cars']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// A NUL in particular cannot be stored in Postgres.
const CONTROL_CHARS = /\p{Cc}/u;
const DEFAULT_FEE_RATE = 0.02; // 2% booking service fee, waived for the top tier.
const MAX_PASSENGERS = 9;
const MAX_DESTINATION_LENGTH = 120;
// Cancellation is as easy as booking (FTC click-to-cancel expectation), stated
// upfront on every order.
const CANCELLATION_POLICY = 'Cancel anytime from your trips. Any refund follows the provider policy and is shown before you confirm.';
// How long a refund quote can be confirmed when the supplier sets no earlier limit.
const CANCEL_QUOTE_TTL_MS = 30 * 60 * 1000;
// Longer than the supplier calls of one attempt. An older one was cut off, for
// example by a restart, and may be repeated.
const CANCEL_ATTEMPT_MS = 60000;

// Orchestrates booking over an OrderStore and a set of aggregator adapters
// (Duffel for flights, a bedbank for hotels). The adapter is the merchant of
// record; this service owns validation, the tier-aware service fee, owner
// scoping, and the order lifecycle (pending -> confirmed/failed,
// then confirmed -> cancel_pending -> cancelled).
export class BookingService {
  constructor({ store, transaction = null, adapters = [], loyalty = null, offerSecret = null, production = false, now = () => Date.now(), feeRate = DEFAULT_FEE_RATE } = {}) {
    this.store = store;
    this.loyalty = loyalty;
    // An order and the points it earns change together or not at all. The default
    // is for the in-memory stores, whose writes cannot fail part way.
    this.transaction = transaction ?? ((fn) => fn({ orders: this.store, ...this.loyalty?.stores }));
    // When set, every booked offer must carry a valid server-issued lock, so a
    // client cannot fabricate an offer or tamper with its price.
    this.offerSecret = offerSecret;
    // In production a booking is real or it is refused. See modeFor.
    this.production = production;
    this.now = now;
    this.feeRate = feeRate;
    this.adapters = new Map();
    for (const adapter of adapters) this.adapters.set(adapter.supports, adapter);
  }

  adapterFor(type) {
    return this.adapters.get(type) || null;
  }

  // What booking this type means here: 'live' (a real reservation), 'demo' (our
  // sandbox or the supplier's test environment, labeled as such everywhere it is
  // shown), or null (refused). Real credentials are refused until the adapter can
  // complete a paid booking (productionReady), and production never runs demos.
  // With an offer, also null when that supplier cannot book this one, because it
  // was found through another source, and when a real booking would be made at a
  // price that is only an estimate.
  modeFor(type, offer = null) {
    const adapter = this.adapterFor(type);
    if (!adapter) return null;
    if (offer && !suppliedBy(adapter, offer)) return null;
    if (adapter.live && adapter.env === 'production') return adapter.productionReady && !offer?.price?.estimated ? 'live' : null;
    return this.production ? null : 'demo';
  }

  async createOrder(input = {}, context = {}) {
    const type = input.type;
    if (!SUPPORTED.has(type)) {
      throw badRequest('type must be one of flights, hotels, cars');
    }
    const adapter = this.adapterFor(type);
    if (!adapter) throw badRequest(`Booking is not available for ${type} yet`);
    const mode = this.modeFor(type);
    if (!mode) {
      throw unavailable('Booking here is not open yet. Nothing was booked or charged. You can book this trip on the provider site.');
    }

    const offer = input.offer;
    if (!offer || typeof offer !== 'object' || typeof offer.id !== 'string' || !offer.price || typeof offer.price !== 'object') {
      throw badRequest('A valid offer is required to book');
    }
    // The offer must be one we issued and priced, unchanged. This blocks
    // fabricated offers and price tampering (loyalty/fee forgery).
    if (this.offerSecret && !verifyOfferLock(this.offerSecret, offer, { now: this.now })) {
      throw badRequest('This offer could not be verified. Please search again and book from the results.');
    }
    if (!suppliedBy(adapter, offer)) {
      throw badRequest('This offer cannot be booked here. Please book it on the provider site.');
    }
    if (!this.modeFor(type, offer)) {
      throw badRequest('The price of this offer is an estimate, so it cannot be booked here. Please book it on the provider site.');
    }
    const passengers = normalizePassengers(input.passengers);
    const contact = normalizeContact(input.contact);
    const trip = normalizeTrip(type, input.trip);
    const owner = ownerOf(context);
    const tierId = typeof context.tier === 'string' ? context.tier : 'free';
    const serviceFee = this.serviceFee(offer.price.total, tierId);
    const priceSnapshot = { ...offer.price };
    const snapshot = offerSnapshot(offer);

    // Record the attempt before contacting the supplier: if storage is down the
    // booking never starts, and one interrupted half way stays visible as pending.
    const pending = await this.store.create({
      owner, type, status: 'pending', provider: adapter.name, offer: snapshot,
      trip, passengers, contact, price: priceSnapshot, serviceFee, total: null,
      providerRef: null, confirmation: null, bookedPrice: null, live: mode === 'live',
      cancellationPolicy: CANCELLATION_POLICY,
      lastError: null,
      history: [{ at: this.now(), status: 'pending', note: 'Booking requested' }]
    });

    let booking;
    try {
      booking = await adapter.book({ offer, passengers, contact, idempotencyKey: context.idempotencyKey ?? null });
    } catch (err) {
      // Keep the failed attempt auditable, then surface the supplier's error.
      await this.store.update(pending.id, {
        status: 'failed', lastError: err.message,
        history: [...pending.history, { at: this.now(), status: 'failed', note: 'Booking attempt failed' }]
      });
      throw err;
    }

    const status = booking.status || 'confirmed';
    // Looked up before the transaction, which must not wait for exchange rates.
    const usdTotal = this.loyalty ? await this.loyalty.usdTotal(priceSnapshot) : null;
    const booked = { at: this.now(), status, note: 'Booked' };
    if (this.loyalty && usdTotal === null) booked.note = 'Booked. No points were added: this price could not be converted to USD.';
    try {
      return await this.transaction(async (tx) => {
        const order = await tx.orders.update(pending.id, {
          status,
          total: round2(numberOr(offer.price.total, 0) + serviceFee),
          providerRef: booking.providerRef, confirmation: booking.confirmation,
          bookedPrice: booking.bookedPrice || null, usdTotal,
          history: [...pending.history, booked]
        });
        // Award loyalty points to the signed-in member who booked.
        const earned = this.loyalty ? await this.loyalty.earnForBooking(owner, order, tx) : null;
        return publicOrder(earned ? await tx.orders.update(order.id, { loyaltyEarned: earned.points }) : order);
      });
    } catch (err) {
      // The supplier has the booking but we could not record it. Log enough to
      // reconcile the pending order by hand; the router never sends these out.
      throw Object.assign(new Error(`A completed booking could not be recorded: ${err.message}`, { cause: err }), {
        details: { orderId: pending.id, provider: adapter.name, providerRef: booking.providerRef }
      });
    }
  }

  async getOrder(id, context = {}) {
    return publicOrder(await this.ownOrder(id, context));
  }

  async listOrders(context = {}) {
    const orders = (await this.store.list(ownerOf(context))).map(publicOrder);
    return { orders, count: orders.length };
  }

  async ownOrder(id, context) {
    const order = await this.store.get(id);
    if (!order || order.owner !== ownerOf(context)) throw notFound('Order not found');
    return order;
  }

  cancellationAdapter(order) {
    const adapter = this.adapterFor(order.type);
    if (!adapter) throw badRequest(`Cancellation is not available for ${order.type}`);
    return adapter;
  }

  // Step one of cancelling: what the member would get back. Nothing is cancelled.
  // The quote is kept on the order, and only the latest one can be confirmed.
  async quoteCancellation(id, context = {}) {
    const order = await this.ownOrder(id, context);
    if (order.status !== 'confirmed') throw notCancellable(order);
    let quoted;
    try {
      quoted = await this.cancellationAdapter(order).quoteCancel({ providerRef: order.providerRef, bookedPrice: order.bookedPrice });
    } catch (err) {
      err.expose = true; // the adapters write these messages for the traveler
      throw err;
    }
    const cancellation = {
      id: randomUUID(),
      supplierQuoteId: quoted.quoteId ?? null,
      refund: quoted.refund ?? null,
      expiresAt: Math.min(quoted.expiresAt ?? Infinity, this.now() + CANCEL_QUOTE_TTL_MS)
    };
    if (!await this.store.update(id, { cancellation }, { ifStatus: 'confirmed' })) throw notCancellable(await this.store.get(id));
    return { orderId: id, quote: cancellation.id, refund: cancellation.refund, expiresAt: cancellation.expiresAt, live: order.live };
  }

  // Step two: cancel on the terms of that quote. The order is cancel_pending while
  // the supplier is asked, and cancelled only once the supplier confirms. When the
  // outcome is unknown it stays pending, and calling this again (no quote needed)
  // finds out.
  async cancelOrder(id, context = {}, { quote = null } = {}) {
    let order = await this.ownOrder(id, context);
    if (order.status === 'cancelled') return publicOrder(order);
    const adapter = this.cancellationAdapter(order);

    if (order.status === 'confirmed') {
      const agreed = order.cancellation;
      if (!quote || agreed?.id !== quote) throw conflict('Check what you would get back first, then confirm the cancellation.');
      if (this.now() > agreed.expiresAt) throw conflict('That refund quote has expired. Please check the refund again.');
    } else if (order.status !== 'cancel_pending') {
      throw notCancellable(order);
    } else if (this.now() - (order.cancellation?.attemptAt ?? -Infinity) < CANCEL_ATTEMPT_MS) {
      throw notCancellable(order);
    }

    // Of two overlapping requests, only the one that changes the status goes on.
    order = await this.store.update(id, {
      status: 'cancel_pending', lastError: null, cancellation: { ...order.cancellation, attemptAt: this.now() },
      history: order.status === 'cancel_pending' ? order.history : [...(order.history || []), { at: this.now(), status: 'cancel_pending', note: 'Cancellation requested' }]
    }, { ifStatus: order.status });
    if (!order) throw notCancellable(await this.store.get(id));

    let result;
    try {
      result = await adapter.confirmCancel({ providerRef: order.providerRef, bookedPrice: order.bookedPrice, quoteId: order.cancellation.supplierQuoteId });
    } catch (err) {
      await this.cancellationFailed(order, err);
    }

    const updated = await this.transaction(async (tx) => {
      const patch = {
        status: 'cancelled', cancelledAt: this.now(), refund: result.refund ?? order.cancellation.refund,
        history: [...order.history, { at: this.now(), status: 'cancelled', note: 'Cancelled' }]
      };
      // The supplier's word counts, even if another request put the order back to
      // confirmed meanwhile. Only one of them makes the change.
      const cancelled = await tx.orders.update(id, patch, { ifStatus: 'cancel_pending' })
        ?? await tx.orders.update(id, patch, { ifStatus: 'confirmed' });
      // Claw back any loyalty points awarded for this order so a book-then-cancel
      // loop cannot mint free credit.
      if (cancelled && this.loyalty && order.loyaltyEarned) await this.loyalty.reverseForBooking(order.owner, order, tx);
      return cancelled;
    });
    return publicOrder(updated ?? await this.store.get(id));
  }

  async cancellationFailed(order, err) {
    if (err.refused) {
      await this.store.update(order.id, {
        status: 'confirmed', cancellation: null, lastError: err.message,
        history: [...order.history, { at: this.now(), status: 'confirmed', note: 'The supplier did not accept the cancellation' }]
      }, { ifStatus: 'cancel_pending' });
      throw conflict('The supplier did not accept this cancellation. Your booking is still active. Please check the refund again.');
    }
    // attemptAt is cleared so that the member can try again at once.
    await this.store.update(order.id, { lastError: err.message, cancellation: { ...order.cancellation, attemptAt: null } }, { ifStatus: 'cancel_pending' });
    throw Object.assign(new Error('We could not confirm the cancellation yet. Please try again in a moment. Until your trip shows as cancelled, treat it as still booked.', { cause: err }), { statusCode: 502, expose: true });
  }

  // Globetrotter (gold) has waived booking service fees; every other tier pays
  // a flat percentage of the trip total, disclosed separately in the order.
  serviceFee(total, tierId) {
    const tier = getTier(tierId);
    if (tier && tier.id === 'gold') return 0;
    return round2(numberOr(total, 0) * this.feeRate);
  }
}

// The sandbox accepts any offer. A supplier can only book what it quoted itself.
function suppliedBy(adapter, offer) {
  return !adapter.live || !adapter.canBook || adapter.canBook(offer);
}

function normalizePassengers(list) {
  if (!Array.isArray(list) || list.length === 0) {
    throw badRequest('At least one passenger is required to book');
  }
  if (list.length > MAX_PASSENGERS) {
    throw badRequest(`At most ${MAX_PASSENGERS} passengers per booking`);
  }
  return list.map((passenger) => {
    const givenName = typeof passenger?.givenName === 'string' ? passenger.givenName.trim() : '';
    const familyName = typeof passenger?.familyName === 'string' ? passenger.familyName.trim() : '';
    if (!givenName || !familyName || CONTROL_CHARS.test(givenName + familyName)) {
      throw badRequest('Each passenger needs a given name and a family name');
    }
    return { givenName, familyName };
  });
}

function normalizeContact(contact) {
  const email = typeof contact?.email === 'string' ? contact.email.trim() : '';
  if (!EMAIL_RE.test(email) || CONTROL_CHARS.test(email)) {
    throw badRequest('A valid contact email is required to book');
  }
  const phone = typeof contact?.phone === 'string' ? contact.phone.trim() : null;
  if (phone && CONTROL_CHARS.test(phone)) throw badRequest('The contact phone number is not valid');
  return { email: email.toLowerCase(), phone };
}

// Where and when the traveler goes, as they searched it. It only feeds the
// destination briefing: the offer decides what is booked.
function normalizeTrip(type, trip) {
  if (trip === undefined || trip === null) return null;
  const place = typeof trip.destination === 'string' ? trip.destination.trim() : '';
  if (!place || place.length > MAX_DESTINATION_LENGTH || CONTROL_CHARS.test(place)) throw badRequest('trip.destination is not valid');
  const [start, end] = [trip.start ?? null, trip.end ?? null];
  for (const date of [start, end]) {
    if (date !== null && !isIsoDate(date)) throw badRequest('trip.start and trip.end must be dates (YYYY-MM-DD)');
  }
  return { destination: (type === 'flights' && cityOfAirport(place)) || place, start, end };
}

function offerSnapshot(offer) {
  return {
    id: offer.id,
    provider: offer.provider ?? null,
    title: offer.title ?? null,
    deepLink: offer.deepLink ?? null,
    details: offer.details ?? null
  };
}

// The order shape returned toward a response. It is always the caller's own
// order (owner-scoped), so it echoes the booking detail in full.
export function publicOrder(order) {
  return {
    id: order.id,
    type: order.type,
    status: order.status,
    provider: order.provider,
    confirmation: order.confirmation,
    providerRef: order.providerRef,
    offer: order.offer,
    trip: order.trip ?? null,
    passengers: order.passengers,
    contact: order.contact,
    price: order.price,
    serviceFee: order.serviceFee,
    total: order.total,
    bookedPrice: order.bookedPrice ?? null,
    loyaltyEarned: order.loyaltyEarned ?? 0,
    cancellationPolicy: order.cancellationPolicy ?? null,
    refund: order.refund ?? null,
    live: order.live,
    lastError: order.lastError ?? null,
    history: order.history ?? [],
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    cancelledAt: order.cancelledAt ?? null
  };
}

function ownerOf(context) {
  return context.principal || 'anonymous';
}

function numberOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function conflict(message) {
  const err = new Error(message);
  err.statusCode = 409;
  return err;
}

function notCancellable(order) {
  return conflict({
    cancel_pending: 'This cancellation is already being processed. Please check again in a minute.',
    cancelled: 'This booking is already cancelled.'
  }[order?.status] ?? 'Only a confirmed booking can be cancelled.');
}

function unavailable(message) {
  const err = new Error(message);
  err.statusCode = 503;
  err.expose = true; // written for the traveler, unlike other 5xx messages
  return err;
}

function notFound(message) {
  const err = new Error(message);
  err.statusCode = 404;
  return err;
}
