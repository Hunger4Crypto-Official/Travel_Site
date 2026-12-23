# Going live: memberships, bookings, and points

Real charges and real bookings are refused on purpose, whatever keys are set. Searching and the
provider links on offers are the working product today. This page lists what each feature still
needs, and the one switch that opens it once the list is done.

| Feature | Today | Switch |
|---|---|---|
| Paid memberships | Complete in code, tested against stand-ins for Stripe. Refused in production. | `LIVE_CHARGES_READY` in `src/billing/index.js` |
| Redeeming points | Not built. `503`. | none yet |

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

## Redeeming points

Points are earned, taken back on cancellation, and shown. Before they can be spent:

- store the credit in a ledger of its own, and apply it to the amount charged at checkout;
- make points spendable only once the trip is over, so that a cancelled trip never paid out;
- decide what a point is worth, and whether points expire, and publish both.
