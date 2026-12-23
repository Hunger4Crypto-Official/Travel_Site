# Going live: memberships, bookings, and points

Real charges and real bookings are refused on purpose, whatever keys are set. Searching and the
provider links on offers are the working product today. This page lists what each feature still
needs, and the one switch that opens it once the list is done.

| Feature | Today | Switch |
|---|---|---|
| Paid memberships | Complete in code, tested against stand-ins for Stripe. Refused in production. | `LIVE_CHARGES_READY` in `src/billing/index.js` |
| Bookings | Offers link to the provider site, which is the way to book. Booking here is refused in production, and a demo elsewhere. | `productionReady` in `src/booking/duffelAdapter.js` and `bedbankAdapter.js` |
| Redeeming points | Not built. `503`. | none yet |

## Searching and provider links

This works in production as soon as at least one source has a key. Until then every result is a
labeled sample with nothing to book.

1. Flights: join [Travelpayouts](https://www.travelpayouts.com) and set `TRAVELPAYOUTS_TOKEN` and
   `TRAVELPAYOUTS_MARKER`. The marker in each link is what earns the commission. Its fares are recent
   ones for one passenger, so they are shown as estimates, multiplied by the party.
2. Live flight, hotel, and car prices: set `RAPIDAPI_KEY` for the APIs listed in `.env.example`. Links
   to Booking.com and Skyscanner earn a commission only with your partner id, `DEMO_AFFILIATE_ID`. Both
   sites get the same value, so use it with one of the two programs.
3. Run `npm run smoke:live`, then follow one link per source and check that it opens the right trip
   and that the click shows up in the partner's report. `offer.click` in `/metrics` is our own count.
4. Set `CONTACT_EMAIL`, and `RESEND_API_KEY` with `EMAIL_FROM` for password resets.
5. Have counsel finish `/privacy` and `/terms`: section 10 of `docs/compliance.md` lists what is missing.

## Paid memberships

The paid benefits (more points, no service fee) apply only to bookings made here. Selling them before
bookings open would charge members for nothing, so open bookings first, or give the plans a benefit
that works today.

1. In Stripe, create one monthly USD Price per plan. The amounts must equal `priceMonthlyUsd` in
   `src/accounts/membership.js`, because that is what members agree to.
2. In a non-production deployment set a test key, `STRIPE_WEBHOOK_SECRET`, both price ids, and
   `APP_URL`. Add a webhook endpoint for `<APP_URL>/v1/billing/webhook` with every
   `customer.subscription.*` event. The version of the endpoint does not matter: the server reads the
   subscription itself, with the version pinned in `src/billing/paymentGateway.js`.
3. With Stripe's test cards, try: a payment, a declined card, a card that asks for confirmation, a plan
   change in both directions, a renewal that fails (Stripe test clocks), and a cancellation.
4. Have counsel check the terms shown in `openPlan` (`public/app.html`) against the automatic renewal
   rules where you sell, and publish terms of service. Decide whether a cancellation should refund the
   unused part of the month; today it does not, and the app says so before the member confirms.
5. Turn on Stripe's renewal reminder and failed payment emails: this server sends no email.
6. Replace the keys with live ones and set the switch to `true`.

## Bookings

The adapters create and cancel supplier orders, but a real booking needs more than that. Until every
point below is built and tested, a booking would spend the club's own supplier balance without
charging the traveler, or be rejected by the supplier.

- **Take the payment first.** Nothing charges the traveler today. Authorize the full total (trip plus
  service fee) on Stripe's page, book with the supplier, then capture; release the authorization when
  the booking fails, and refund when it is cancelled, including the service fee. A supplier call that
  times out is recorded as `failed` today: look the order up at the supplier before releasing money.
- **Search where you book (flights).** There is no Duffel search, so no offer has a Duffel id
  (`off_...`), and offers from other sources are refused. Add a provider that creates offer requests,
  and keep the passenger ids Duffel returns with each offer.
- **Collect what airlines require (flights).** Title, date of birth, gender, email, and phone for each
  passenger, with the ids above, and passport details where the offer asks for them. That is
  personal data: decide how long to keep it.
- **Hotels.** Search attaches the Hotelbeds rate key, signed with the offer, when the rate is bookable
  as it is. The search price is an estimate, and estimates are not booked for real, so every rate needs
  a CheckRate call and the confirmed price shown first (`RECHECK` rates get a new one). Send every
  guest, not only the lead, and show the hotel's rate comments and cancellation policy before payment.
- **Who sells.** With a prepaid Duffel balance and Hotelbeds net rates the club charges the traveler
  and answers for the refund, so it is the seller. Settle that with counsel, along with Seller of
  Travel registration and a support contact, before the switch.
- **Cancellation** is built: refund quote, confirmation, `cancel_pending`, and retry. Two things are
  left. Hotelbeds could not be checked against its reference pages, so confirm in its test
  environment that `cancellationFlag=SIMULATION` cancels nothing and that `hotel.cancellationAmount`
  is the fee. And an order left `cancel_pending` waits for the traveler to retry: watch for old ones.
- Run every step above against Duffel's test mode and the Hotelbeds test environment. Test keys
  already work outside production, and those orders stay labeled as demos.

## Redeeming points

Points are earned, taken back on cancellation, and shown. Before they can be spent:

- store the credit in a ledger of its own, and apply it to the amount charged at checkout;
- make points spendable only once the trip is over, so that a cancelled trip never paid out;
- decide what a point is worth, and whether points expire, and publish both.
