# Compliance and trust posture

How THE Travel Club is designed to stay on the right side of the failure patterns documented in
`docs/research/competitive-landscape.md` (FTC junk-fee rule, dark-patterns enforcement, membership
travel-club fraud record). This is an engineering posture document, not legal advice. Before taking
real payments or bookings, review it with counsel for your jurisdiction.

## 1. Pricing: all-in, upfront, no hidden fees

The FTC Junk Fees Rule (16 CFR Part 464, effective May 12, 2025) requires the total price with all
mandatory fees shown upfront for short-term lodging, explicitly including platforms that display
lodging prices. Our design goes further and applies it everywhere:

- Every search offer carries an all-in `price.total` (base + taxes + fees), or is explicitly marked
  `estimated`. Response-level `priceComparable` never overclaims.
- At booking, the trip total and the booking **service fee** are shown **separately** on the
  checkout sheet and stored on the order (`order.serviceFee`, `order.total`). The fee is never
  pre-selected, bundled, or revealed late. The top membership tier pays a zero fee.
- An estimate, a saved price, or sample data is labeled as such next to the number, is never called the
  lowest, and is never used for a real booking.
- There are no drip charges: the number on the checkout sheet is the number charged.

## 2. No dark patterns

The FTC dark-patterns report and the Fareportal ($2.6M NY AG) and Hopper ($35M FTC) actions target
fabricated urgency and scarcity. Our contract has **no** countdown timers, "tickets left" counters,
"others viewing" numbers, or pre-checked add-ons anywhere in the API or UI. Ranking is cheapest
comparable total first and cannot be bought (`ranking.paidPlacement=false`).

Links to sellers can earn a commission. The app says so right below each such link, which is where the
FTC endorsement guides (16 CFR Part 255) want a disclosure, and marks them `rel="sponsored"`.

## 3. Cancellation as easy as sign-up

FTC enforcement (ROSCA/Section 5; the $2.5B Amazon Prime settlement) targets "maze to cancel" flows.

- **Bookings:** `order.cancellationPolicy` is stated upfront on the checkout sheet. Cancelling from the
  Trips tab first shows the refund and its deadline, and one more tap confirms. A trip is shown as
  cancelled only after the supplier confirms it, and its card then shows the refund.
- **Membership:** the price, the monthly renewal, and the cancellation terms are shown next to the
  button that agrees to them, before the payment page. `POST /v1/billing/cancel` cancels and
  downgrades immediately, from the same Account screen, after one confirmation that says what ends
  and that the month already paid is not refunded. No retention maze.

## 4. Membership travel-club red flags (avoided by design)

The FTC's standing red-flag list for vacation clubs: free-vacation lures into high-pressure
presentations, "act today" urgency, large upfront non-cancelable fees, and vague benefits.

- **No high-pressure sales, no prize-mailer funnels.** Sign-up is free and self-serve.
- **No large upfront deposit.** Membership is a transparent recurring subscription (Voyager,
  Globetrotter) that can be cancelled anytime; benefits are published as a concrete list.
- **Benefits are specific and honest:** the plans list only what the code does today, which is a
  higher loyalty multiplier and, for Globetrotter, no booking service fee. Add a benefit to
  `src/accounts/membership.js` only when it ships.

## 5. Merchant of record and PCI scope

Booking inside the club is not open yet: production refuses it (`503`) and sends travelers to the
provider's own site, so no traveler is ever shown a simulated confirmation as a real one. The rest of
this section describes the model for when it opens.

The club uses a **managed-booking** model: a supplier (Duffel for flights, a bedbank such as Hotelbeds
for hotels) issues the ticket or voucher. As the adapters are written, that is paid from the club's
prepaid balance or at net rates, so the club charges the traveler, answers for the refund, and **is the
seller**. Settle this with counsel first; `docs/going-live.md` lists what depends on it. The club is
also the seller of membership subscriptions, and **Stripe** processes the payment: cards are entered on
Stripe's page, never through or into our storage.

- We store **no card numbers.** What we do store about members is listed in section 10.
- Webhooks are always signature-verified (HMAC-SHA256 over the raw body with a timestamp tolerance).
- Outbound webhook delivery for price alerts is off by default. When enabled it reaches public
  addresses only (checked again after DNS resolution), never follows a redirect, and needs `https`
  in production.
- Browser notifications for price watches are opt-in per watch and off without a VAPID key pair. The
  message is empty; the browser's push service sees only that one was sent.
- Real membership charges are refused until `docs/going-live.md` is complete, even with live keys set.
- **Before going live** you must still complete the applicable Stripe SAQ, confirm your merchant
  agreements, and check **Seller of Travel** registration (California, Florida, Washington, Hawaii
  and others require it for sellers of travel). Being the seller, the club cannot rely on a supplier's
  registration.

## 6. AI is assistive only

The optional natural-language search assistant (local Ollama) is walled off from money and
compliance. It only proposes search fields, which pass a strict whitelist sanitizer and are then
validated by the deterministic engine. It never sets prices, ranks results, books, or produces any
compliance or eligibility text.

The same wall applies to every enrichment source (public holidays, and the in-trip concierge's
weather, nearby places, and destination guides): they provide labeled travel context only, are never
wired to pricing, ranking, booking, money movement, or compliance decisions, and carry the
attribution their licenses require (OpenStreetMap ODbL, Wikivoyage CC BY-SA).

## 7. Red-team hardening (post-audit)

A multi-agent red-team pass plus live exploit drills against the running server found and closed a
set of real issues before any keys were deployed:

- **Offer integrity.** Search offers are HMAC-signed server-side (`OFFER_SIGNING_SECRET`); booking
  refuses any offer whose price was tampered with or that was fabricated, so loyalty points and the
  service fee cannot be forged from a client-supplied price.
- **Fail-closed webhooks.** The billing webhook refuses to apply anything unless a webhook secret is
  configured and the signature verifies, closing an unauthenticated tier-downgrade.
- **Rate limiting.** Signup/login are limited per IP (brute-force / event-loop-DoS guard), new
  accounts also per IP and day,
  wrong passwords are limited per account whatever address they come from (a browser that has signed
  in to the account before has a limit of its own, so guesses elsewhere cannot lock it out), and the
  write/AI routes per principal, and the concierge and holidays routes per IP; all return `429` with
  `Retry-After`.
- **No anonymous PII sharing.** Orders (passenger names, contact) require an authenticated caller;
  the shared `anonymous` owner can no longer read another person's booking.
- **Loyalty clawback.** Cancelling an order reverses its awarded points in full, even below zero, so
  book-then-cancel cannot mint free credit. Points are valued in USD and cannot be redeemed yet.
- **Constant-time login.** Login runs the password hash even for unknown emails (decoy hash), so an
  attacker cannot enumerate accounts by timing.
- One reported finding (obfuscated-IP SSRF bypass) was **verified as already mitigated**: the URL
  parser canonicalizes numeric host encodings before the guard inspects them, so `isBlockedIpv4`
  already catches them. A regression test locks this in.

A follow-up pass then closed the remaining residuals:

- **Session revocation.** Sessions carry a per-user generation; logout and a password reset bump it, invalidating every previously issued token, not just the current cookie.
- **Non-blocking password hashing.** `scrypt` now runs asynchronously on the libuv thread pool, so a
  burst of signups/logins cannot pin the event loop (rate limiting is the first line; this is the
  second).
- **CSRF defense-in-depth.** Every cross-origin mutating request is rejected (Origin allow-list /
  same-origin check), on top of the `SameSite=Lax` cookie. It does not depend on a session cookie, so
  another site cannot sign a visitor in to an account of its choice, or out.
- **Sandbox tier lockout.** In production neither the sandbox gateway nor a Stripe test key can grant a
  paid tier (`503`), and with any Stripe key a tier follows only from a paid subscription.

One item remains open: **email-verification-based non-enumeration** (signup currently reveals whether an
email is registered). Rate limiting mitigates it; closing it means confirming every address by email,
which is not built.

A subsequent production-readiness pass then hardened the operational surface:

- **Idempotency for money mutations.** `POST /v1/orders` and `POST /v1/billing/subscribe` honor an `Idempotency-Key` header, which the app always sends. The key is
  claimed before the action starts and bound to the request body, so a repeat replays the first
  response (`Idempotent-Replay: true`) and a simultaneous duplicate is refused (`409`). Requests
  without a key, from other API clients, are not de-duplicated. Stored responses can contain the
  booking's passenger names and contact, and are deleted within about a day.
- **Audit trail.** Signups, logins, logouts, subscription changes, data exports, account deletions, and
  order create/cancel are recorded to a log that redacts secret-like fields. The app never changes an
  entry, but it keeps only the newest `AUDIT_LOG_MAX_ENTRIES`: ship the file elsewhere if you need more.
- **Un-spoofable client identity.** Rate-limit keys are derived from the socket address by default;
  `X-Forwarded-For` is trusted only when `TRUST_PROXY_HOPS` is set to the real proxy depth, so a
  client cannot rotate a forged header to escape a limit. An IPv6 address counts as its /64 network,
  because one connection controls all of it.
- **Fail-fast configuration.** In production the server refuses to boot with a missing session or
  offer-signing secret, a short secret, live Stripe without a webhook secret, or a wildcard CORS
  origin while cookie sessions are enabled.
- **Single-writer background sweep.** With `ALERTS_SWEEP_LEADER=false` on every instance but one, a
  horizontally-scaled deployment does not fire duplicate notifications. There is no automatic election.
- **Prometheus metrics.** `GET /metrics` content-negotiates a Prometheus text exposition
  (`Accept: text/plain` or `?format=prometheus`) alongside the JSON snapshot.
- **Durable transactional storage.** With `DATABASE_URL` set, accounts, orders, loyalty, and price watches
  are stored in Postgres; a balance change and its ledger entry, or an order and the points it earns,
  commit together. Production refuses to start without durable storage. In-memory storage is for
  development, and JSONL files suit a single instance.

## 8. Honest failures

When a data source fails we say so (`providers[].status` with a coarse error category and an
explicit message) instead of pretending there were no results. The published, machine-readable
commitments live at `GET /v1/trust`.

## 9. Terms of the free data sources

A club that sells memberships is a commercial user. Sources that are free only for non-commercial
use are therefore off when `NODE_ENV=production`, and turning one on states that you hold a license
or written permission. Terms change: read them again before launch. Last reviewed 2026-12-23.

| Source | Used for | Terms | In production |
|---|---|---|---|
| Open-Meteo | concierge weather and destination lookup | Free API is [non-commercial](https://open-meteo.com/en/terms), and sites with subscriptions count as commercial. Data is CC BY 4.0. | Off, and the concierge with it, until `OPEN_METEO_API_KEY` is set (a paid plan) or both `OPEN_METEO_*_URL` settings point at your own server. |
| OpenSky Network | flight tracking | [Research and non-commercial](https://openskynetwork.github.io/opensky-api/); commercial use by arrangement. | Off until `OPENSKY_ENABLED=true`. |
| airplanes.live | flight tracking | Reported as non-commercial by third parties; its own page could not be read for this review. | Off until `AIRPLANES_LIVE_ENABLED=true`. |
| adsb.lol | flight tracking | Data reported as ODbL, which allows commercial use with attribution. The service asks production users to get in touch. | On. Credit adsb.lol wherever a position is shown. |
| OpenStreetMap (Overpass) | nearby places | ODbL, attribution shown. The public server is [meant for light use](https://dev.overpass-api.de/overpass-doc/en/preface/commons.html), about 10,000 requests a day; run your own beyond that. | On, cached and rate limited. |
| Wikivoyage | destination guides | CC BY-SA 4.0, attribution and link shown. Requests must name a contact (`OUTBOUND_USER_AGENT`). | On, cached and rate limited. |
| Frankfurter | currency conversion | Open source, European Central Bank rates, no key. | Search prices: off until `CURRENCY_CONVERSION_ENABLED=true`. Loyalty points: asked only when a trip priced in another currency is booked. |
| Nager.Date | public holidays | Open source, no key, no stated limit. | On, cached and rate limited. |

## 10. Personal data we hold

`/privacy` tells members the same in plain words. Change both, and `src/accounts/memberData.js`,
whenever something new is stored about a person.

| Data | Where | Ends |
|---|---|---|
| Email, `scrypt` password hash (per-user salt), tier, point balance, Stripe customer and subscription id | `accounts` table or `ACCOUNTS_FILE` | Account deletion |
| Passenger names, contact email and phone, what was booked, prices, trip destination and dates | `orders` table or `ORDERS_FILE`, as plain text | Account deletion. Real bookings then stay without names and contact details, linked to nobody, for `ORDER_RETENTION_DAYS` (7 years) |
| Copies of booking and payment answers, which can repeat names and contact details | `idempotency_keys` table or `IDEMPOTENCY_FILE` | About a day, or account deletion |
| Points history | `loyalty_ledger` table or `LOYALTY_FILE` | Account deletion |
| Price watches: search, target, webhook URL, push address | `price_watches` table or `ALERTS_FILE` | 28 days after the watch ended (after the day of travel, or 90 days without a date), removal, or account deletion |
| Audit log: member id, action, time (no name or email) | `AUDIT_LOG_FILE` | The newest `AUDIT_LOG_MAX_ENTRIES` are kept, also after account deletion |
| Trip briefings | The member's own browser | Sign-out |
| `tc_device` cookie: member id, signed. Gives a browser that signed in before its own password attempts, and nothing else | The member's own browser, sent to `/v1/auth` only | A year after the last sign-in, or account deletion in that browser |

- **Access and deletion** are self-service under Account: `GET /v1/me/export` and `POST /v1/me/delete`,
  which asks for the password and ends a paid membership first.
- **Encryption at rest** is up to the deployment: encrypt the database volume, the data directory, and
  backups.
- **Password reset** needs an email account (`RESEND_API_KEY`, `EMAIL_FROM`). Until then it is refused
  with a message, never silently dropped.
- **For counsel, before launch:** `/privacy` and `/terms` are drafts and say so. They need the legal
  name and address of the operator, a contact address (`CONTACT_EMAIL`), the legal grounds and
  transfer terms for EU and UK visitors, the California disclosures if they apply, and a decision on
  the 7 years. Remove the draft note in `public/privacy.html` and `public/terms.html` afterwards.
