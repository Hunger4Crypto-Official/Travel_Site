# THE Travel Club

**THE** stands for **Travel Happier Everywhere**.

THE Travel Club is a travel aggregation engine that connects flight, hotel, car, airport, and flight-tracking data providers behind one consistent API, with a member web app on top. Airport information and flight tracking need no credentials and use **real** data sources. Flights, hotels, and cars show labeled sample offers until a provider key is set.

**Status.** Searching, provider links, accounts, price watches, and trip briefings work. Booking and paying inside the club, paid memberships, and redeeming points are **not open**, and production refuses them whatever keys are set: [docs/going-live.md](docs/going-live.md) lists what each still needs.

## What this engine does today

- Exposes HTTP endpoints for flights, hotels, cars, airport info, and flight tracking.
- Returns **real airport information** for IATA/ICAO codes from a bundled public dataset (no API key, no network).
- Returns **real live flight positions** from the OpenSky Network public REST API (no API key required). It is for non-commercial use, so production uses adsb.lol alone unless you enable OpenSky.
- Falls back to a demo provider for flights, hotels, and cars until those paid provider APIs are connected. Its offers are labeled, and in production they cannot be booked.
- Aggregates matching providers for a requested travel vertical.
- Validates required search parameters before touching provider quota.
- Normalizes offers into one response shape with optional affiliate metadata.
- Ranks offers by lowest known total price first, then by score.
- Supports score-first sorting with `sort=score` for future “best value” experiences.
- Caches results in memory by what was actually asked (parameter order, letter case, sorting, and unknown parameters do not matter) and merges identical searches that arrive together.
- Protects provider quotas with a token-bucket rate limiter (a price calendar costs one token per day searched), a daily search limit per key-based provider (`PROVIDER_DAILY_SEARCH_LIMIT`), of which one client gets a tenth (`PROVIDER_DAILY_CLIENT_PERCENT`), and per-provider timeouts.
- Isolates provider failures (e.g. an unreachable live source) so the rest of the response still succeeds.

> This engine can compare available prices from connected providers, but it should not be marketed as a guaranteed lowest-price engine until live providers, fee normalization, availability validation, and checkout/deep-link tracking are implemented.

## Trust by design

Competitive research across OTAs and travel clubs
([docs/research/competitive-landscape.md](docs/research/competitive-landscape.md)) shows the same
pattern everywhere: trusted travel brands convert normally hidden costs into explicit, published
commitments, and the distrusted ones get caught doing the opposite (the FTC's Junk Fees Rule,
Hopper's $35M settlement, Fareportal's fabricated scarcity counters). This engine publishes its
commitments and enforces each one in the API contract:

- **`GET /v1/trust`** returns the machine-readable manifest: all-in pricing, no fake urgency, no
  paid ranking, freshness disclosure, honest failures, price context, honest booking totals, easy
  cancellation, transparent membership, assistive-AI-only, and data protection (each with the
  mechanism that enforces it).
- **[docs/compliance.md](docs/compliance.md)** maps the design to the documented failure patterns
  (FTC junk-fee rule, dark-patterns enforcement, click-to-cancel, membership-club red flags, PCI and
  Seller-of-Travel scope).
- **`ranking: { basis, paidPlacement: false }`** is published on every search response.
- **Price memory**: every search records the cheapest *real* price (never demo data, and never from offers
  in several currencies, which cannot be compared).
  Once 3+ samples exist, responses carry `priceContext` ("current $289 is 12% below the 30-day
  average") with a +/-5% band so tiny wobbles read as "near average", not hype. Only like is compared
  with like: same party, cabin, one-way or return, stay or rental length, and month of travel. History
  is queryable at `/v1/prices/history` and optionally persists to a JSONL file (`PRICE_HISTORY_FILE`).

## Price alerts and saved searches

A **watch** is a saved search; give it a `threshold` and it becomes a price alert. Watches are
owner-scoped by the authenticated principal (the signed-in member `user:<id>` or an API-key
fingerprint), so callers only see and delete their own; signed-out callers get `401`. Each owner can
keep `ALERTS_MAX_PER_OWNER` running watches (25), and a full store refuses new ones rather than dropping
anyone's. A watch ends after the day of travel, or after 90 days when the search has no date. Ended
ones do not count and are deleted after 28 days. One address can open `SIGNUPS_PER_ADDRESS_PER_DAY`
accounts (20), so it takes far more than one to fill the store (`ALERTS_MAX_ENTRIES`). A background sweep (`ALERTS_CHECK_INTERVAL_MS`, hourly by default)
re-runs each watch cache-shared with normal search, records the price into price memory, and marks
a watch `triggered` the first time its cheapest total crosses at/below the threshold (resetting when
it climbs back). Manage them at `/v1/alerts` (`GET` list, `POST` create, `DELETE ?id=`).

- **Like for like.** A watch has a currency (the caller's, else `BASE_CURRENCY`, else USD). Prices in
  another currency count only after conversion (`CURRENCY_CONVERSION_ENABLED=true`), and demo prices
  never count. A failed source changes neither the last price nor the state.
- **In the app**, "Watch price" asks for a target total. The Account screen lists each watch with its
  target, last price, and whether the target was reached. No email is sent.
- **Browser notifications are optional.** Run `npm run vapid:keys`, set `VAPID_PUBLIC_KEY`,
  `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT`, and members can tick "Notify me on this device" (HTTPS
  required; on iPhone and iPad the app must be on the home screen). The message is empty, so the push
  service learns nothing about the trip.
- **Provider cost.** Each check of a watch is a search. The sweep stops once a key-based provider has
  used half its `PROVIDER_DAILY_SEARCH_LIMIT` and starts with the longest-unchecked watches next time.
- **Webhook delivery is opt-in and off by default.** Set `ALERTS_WEBHOOKS_ENABLED=true` to POST a
  JSON payload to a watch's `notifyUrl` when it triggers. The target is SSRF-guarded: only public
  addresses are reachable, checked both in the URL and after DNS resolution, the connection goes to
  the address that was checked, redirects are not followed, and production accepts `https` only. The
  URL is **never echoed back** in responses (only `notifyConfigured`).
- A watch whose date has passed is deactivated on the next sweep instead of erroring.

## Accounts and membership

Members sign up and sign in at `/v1/auth/signup` and `/v1/auth/login`; both set a stateless,
HMAC-signed session cookie (`tc_session`, HttpOnly, SameSite=Lax, Secure in production). `/v1/me`
returns the signed-in member and `/v1/auth/logout` clears the cookie. A valid session both scopes
watches to that member and satisfies auth for consumer routes, so an end user never needs an API
key (API keys remain for programmatic clients and the ops-only `/ready` and `/metrics`).

- **Passwords** are hashed with `scrypt` (per-user random salt) using only `node:crypto`; the hash
  never leaves the service, and no response shape includes it.
- **Membership tiers** ship as a catalog (`src/accounts/membership.js`): Explorer (free), Voyager,
  and Globetrotter. Paid tiers earn more loyalty points, and Globetrotter pays no booking service
  fee. Nothing else is sold: there are no member-only rates, support tiers, or human concierge.
- **Persistence:** set `DATABASE_URL` and members, orders, points, and price watches live in Postgres. Without it
  they are in memory, or in JSONL files for a single instance (`ACCOUNTS_FILE`, `ORDERS_FILE`,
  `LOYALTY_FILE`, `ALERTS_FILE`, `IDEMPOTENCY_FILE`). Production refuses to start with neither.
- **Your data:** `GET /v1/me/export` downloads everything stored about a member, and
  `POST /v1/me/delete` (which asks for the password) removes it. A paid plan is ended first. The record
  of a real booking stays without names and contact details for `ORDER_RETENTION_DAYS`. Both are
  under Account in the app. `/privacy` and `/terms` are drafts that still need a lawyer.
- **Forgotten passwords:** `POST /v1/auth/reset-request` emails a link that works once and for 30
  minutes. It needs `RESEND_API_KEY`, `EMAIL_FROM`, and `APP_URL`; without them the request is refused
  with a clear message (`503`) that names `CONTACT_EMAIL` when it is set.
- Accounts can be disabled entirely with `ACCOUNTS_ENABLED=false` (the auth routes then return 404).

## Managed booking

`POST /v1/orders` is built to book a selected offer through a supplier (Duffel for flights, a bedbank
such as Hotelbeds for hotels). It makes no real bookings yet. Once it does, the club charges the
traveler and answers for the refund, so it is the seller; `docs/going-live.md` covers what that takes.
Orders are owner-scoped: `GET /v1/orders` lists yours, and `GET /v1/orders/<id>` fetches one. Cancelling takes two steps: `POST /v1/orders/<id>/cancellation`
quotes the refund and changes nothing, then `DELETE /v1/orders/<id>?quote=<quote>` cancels.

- **Order lifecycle:** `pending -> confirmed` on a successful booking, `failed` (persisted and
  auditable) when the aggregator declines. A cancellation is `cancel_pending` until the supplier
  confirms it, then `cancelled` (with the refund). If the supplier's answer is lost it stays pending,
  and repeating the `DELETE` finds out; if the supplier refuses, the order is `confirmed` again.
- **All-in, tier-aware pricing:** the trip total plus a booking service fee, disclosed separately.
  The Globetrotter (gold) tier has the fee waived; other tiers pay a flat percentage.
- **Not open for real bookings yet.** Neither adapter takes payment or completes a supplier order
  end to end, so real credentials are refused everywhere (`503`) until they do (`productionReady` in
  each adapter; `docs/going-live.md` lists what is missing). Travelers book through the provider link on the offer instead.
- **Demo outside production:** in development the adapters simulate bookings (or use the supplier's
  test environment when test credentials are set). Those orders carry `live: false` and the app labels
  them "DEMO, not a real booking". With `NODE_ENV=production` demo bookings are refused with `503`.
- **Suppliers book only what they quoted.** With supplier credentials set, a flight needs a Duffel
  offer and a hotel needs the Hotelbeds rate key, which is signed together with the price. Anything
  else keeps its provider link.
- **The provider link comes first.** An offer with a `deepLink` shows "Book on <site>" as its main
  action, with the commission disclosed next to it. Only `https` links are passed on. `POST /v1/clicks`
  counts followed links by type and provider (`offer.click` in `/metrics`), without the member.
- **Real bookings need a verified price.** An offer marked `estimated` is never booked for real.
- **Each search offer says what booking it would mean:** `offer.booking` is `live`, `demo`, or `null`
  (not bookable here; use `offer.deepLink`). `BOOKING_ENABLED=false` disables `/v1/orders` entirely.

## Membership billing

Paid tiers are the recurring half of the hybrid model. **They are not on sale yet:** the only paid
benefits apply to bookings made here, which are not open, so real charges are refused even when live
Stripe keys are set (`503`, and the app says so). `docs/going-live.md` lists what opening them takes.

- **Paying happens on Stripe's page.** `POST /v1/billing/subscribe` returns a `checkoutUrl`; the app
  shows the price, the monthly renewal, and the cancellation terms first, and sends the member there
  only after they agree. Card details never reach this server.
- **Only a verified webhook grants a tier.** `POST /v1/billing/webhook` checks the signature
  (HMAC-SHA256 over the raw body with a timestamp tolerance, `503` without `STRIPE_WEBHOOK_SECRET`),
  then reads the subscription's current state from Stripe, so late or repeated events do no harm.
  `active` and `trialing` carry the tier; any other status takes it away until the member pays.
- **One member, one subscription.** Choosing another plan changes the existing subscription: the
  difference for the rest of the month is settled at once, and the plan changes when it is paid.
  `POST /v1/billing/cancel` ends every running subscription of the member and downgrades right away.
- **`GET /v1/billing`** reports the member's subscription, the plans on sale with their prices, and the
  `mode`: `demo`, `test`, `live`, or `null` (nothing can be bought here).
- **Outside production:** without a key, subscribing is a simulation that charges nothing (`demo`).
  With a Stripe test key, the webhook secret, and both price ids it uses Stripe's test page (`test`).
  Production refuses both, so nobody gets a membership for a test card.
- Stripe's API version is pinned in `src/billing/paymentGateway.js`. `BILLING_ENABLED=false` disables
  `/v1/billing` entirely.

## Loyalty program

Every confirmed booking earns one point per US dollar of the trip total, times the member's tier
multiplier (Explorer 1x, Voyager 2x, Globetrotter 3x). Trips priced in another currency are converted
first; when no exchange rate is available the booking still succeeds, earns nothing, and says so in
its history. `GET /v1/loyalty` shows the balance, multiplier, and transaction history. Balances live
on the member record; the ledger keeps the per-transaction history, and the two change in one
transaction. Cancelling a trip takes its points back, below zero if they were already used.

**Points cannot be redeemed yet.** No booking or subscription would honor a credit, so
`POST /v1/loyalty/redeem` answers `503` and changes nothing; `docs/going-live.md` lists what it needs.
`LOYALTY_ENABLED=false` disables `/v1/loyalty`.

## Natural-language search assistant (optional, local)

An opt-in helper that turns free text ("cheap flight from LA to New York in May") into a suggested
structured search query, backed by a local [Ollama](https://ollama.com) model. It is strictly
assistive and deliberately walled off from money and compliance: it never sees or produces prices,
ranking, fees, booking, refunds, or eligibility. The model output is passed through a strict
sanitizer that keeps only whitelisted, well-formed fields (type, airport codes, dates, city), so a
hallucinated key or a price can never reach the form. The suggestion only pre-fills the search
inputs; the deterministic engine and validators remain the single source of truth.

- **Off by default.** Set `ASSISTANT_ENABLED=true` with `OLLAMA_URL` (default `http://localhost:11434`)
  and `OLLAMA_MODEL` (default `llama3.2`) pointing at your own Ollama server. Nothing leaves your
  infrastructure and there is no per-call cost. `GET /v1/assistant` reports status;
  `POST /v1/assistant/parse` returns a suggestion plus a disclaimer. The web app shows a "Describe
  your trip" box only when the assistant is enabled.

## Public-holidays enrichment (optional, keyless)

`GET /v1/holidays?country=US&year=2026` returns the public holidays for a country and year, backed
by the free, keyless [Nager.Date](https://date.nager.at) API. It is **enrichment only**, planning
context for a destination, and like the assistant it is walled off from pricing, ranking, booking,
money, and compliance. Enabled by default; set `HOLIDAYS_ENABLED=false` to turn it off (the endpoint
then returns `404`). The curated *awesome-scrape-free-apis* list was evaluated for this and turned
out to be entirely RapidAPI-hosted and key-required, so Nager.Date was used instead as a genuinely
no-key source alongside the existing keyless Frankfurter currency converter.

## In-trip Concierge (offline-friendly)

`GET /v1/concierge?city=Lisbon&category=see&from=2027-05-01&to=2027-05-08` composes one briefing for a destination from
community sources, and the PWA ships a dedicated mobile-first **Concierge** tab for it:

- **Weather** for the next days (Open-Meteo, which also provides the geocoding).
- **Nearby places** by category: see, eat, cafe, drink, park (OpenStreetMap via Overpass, with
  opening hours, website, "open in map" links, and ODbL attribution).
- **A destination guide** intro with a link to the full article (Wikivoyage, CC BY-SA attribution),
  for the town that was picked when several share a name.
- **Upcoming public holidays** in the destination country, across the turn of the year (Nager.Date), because closed museums
  are the kind of surprise a club should catch for you. With `from` and `to`, the holidays during the
  stay are listed separately and the forecast reaches 10 days.

Many towns share a name, so the answer lists the others in `destination.alternatives`; `place=<id>`
picks one. In the app every booked trip links to its briefing with the city and dates filled in, and so
do search results.

Each section carries its own honest status (`ok`, `empty`, `unavailable`, `disabled`), so one failed
source never sinks the briefing, and the response lists attribution for exactly the sources that
delivered. Lookups are cached (destinations and holidays for a week, guides and places for a day,
weather for an hour) and limited per IP (`ENRICHMENT_RATE_LIMIT_CAPACITY`), because every visitor
shares the sources' free allowances. The app keeps the last ten briefings on the device and shows them with the day they were saved when
there is no connection, which is precisely when a traveler roaming without data needs them. Trips that
start within ten days are saved without being opened. Signing out removes them. Everything here is **enrichment only**, behind the same wall
as the assistant: never pricing, ranking, booking, money, or compliance. Disable with
`CONCIERGE_ENABLED=false`.

Open-Meteo is free for non-commercial use only, so with `NODE_ENV=production` the concierge stays off
(the endpoint returns `404` and the app hides the tab) until `OPEN_METEO_API_KEY` holds a paid key, or
`OPEN_METEO_FORECAST_URL` and `OPEN_METEO_GEOCODING_URL` point at your own Open-Meteo server. The
terms of every source are listed in [docs/compliance.md](docs/compliance.md#9-terms-of-the-free-data-sources).

## Production hardening

Beyond the red-team fixes, a production-readiness pass added the operational safeguards a
money-handling service needs:

- **Idempotency.** `POST /v1/orders` and `/v1/billing/subscribe` accept an
  `Idempotency-Key` header, and the app always sends one. The key is recorded before anything
  happens and bound to the request body: a repeat replays the first response
  (`Idempotent-Replay: true`), one sent while the first is running gets `409`, and one with a different
  body gets `422`. If a supplier or payment call fails without a clear answer, the key keeps reporting
  that the outcome is unknown instead of acting again. Keys last a day, survive a restart, are shared
  by every instance on the same database, and are passed on to Stripe. A request without a key is
  not de-duplicated.
- **Audit trail.** Signups, logins, subscription changes, data exports, account deletions, and order
  create/cancel are recorded to a log (`AUDIT_LOG_FILE`) that redacts secret-like fields. The app never
  changes an entry, but it keeps only the newest `AUDIT_LOG_MAX_ENTRIES`.
- **Un-spoofable rate-limit identity.** `X-Forwarded-For` is ignored unless `TRUST_PROXY_HOPS` is set
  to the real reverse-proxy depth, so the socket address (which a client cannot forge) is the key.
- **Two sign-in limits.** One per client address, and one per account (`LOGIN_FAILURE_LIMIT` wrong
  passwords, then one try per minute) that holds even when guesses come from many addresses.
  A browser that has signed in to the account before (`tc_device` cookie) has attempts of its own, so
  guesses made elsewhere cannot keep the member out of it. `.env.example` describes what the limit
  still costs in a new browser.
- **Fail-fast config.** In production the server refuses to boot without a session/offer secret, with
  a too-short secret, with live Stripe but no webhook secret, or with wildcard CORS plus cookies.
- **One alert sweep.** Set `ALERTS_SWEEP_LEADER=false` on every instance but one, so that scaled
  deployments do not send duplicate notifications. Instances do not elect a leader themselves.
- **Prometheus metrics.** `GET /metrics` serves a Prometheus text exposition on
  `Accept: text/plain` or `?format=prometheus`, and JSON otherwise.
- **Durable storage.** With `DATABASE_URL` set, accounts, orders, loyalty, and price watches are stored in Postgres
  (`src/data/`). Migrations run at startup under a lock, a database that cannot be reached stops the
  start, and `/ready` reports storage health. See `docs/deployment.md`.

## Lowest-price comparison

For each vertical the engine fans out to every connected provider in parallel, then makes the
comparison genuinely trustworthy:

- **All-in totals.** Every price carries `{ amount, total, base, currency, estimated }`. Ranking
  uses the comparable `total` (base + taxes + fees), not whatever headline number a provider returns.
- **De-duplication.** The same flight/hotel sold by multiple providers collapses into one offer;
  the cheapest wins and the rest appear under `offer.alternatives` so you still see every price.
- **Honest comparability.** `priceComparable` is `true` only when offers share one currency **and**
  every price is a verified all-in total. A cached/estimated fare or a currency mismatch flips it to
  `false` with an explanatory `message` instead of silently mis-ranking.
- **Freshness.** Each offer is `live`, `cached`, or `demo` (placeholder); the result's `freshness`
  is that shared value, or `mixed` when offers disagree. Live data wins ties, and demo data never
  claims to be live.
- **Summaries.** `cheapest` (overall lowest, independent of display `sort`) and `bestByProvider`
  (each provider's best price) are always present.

The **demo provider automatically stops serving a vertical once a real provider is connected**, so
placeholder data can never win a real race. Cross-currency comparison requires
`CURRENCY_CONVERSION_ENABLED=true` (normalizes to `BASE_CURRENCY`).

### Proving the mappings

Because provider responses are only as trustworthy as the mapping, every mapper is checked two ways:

- **Contract tests** (`test/contract.test.js`) run each mapper against a recorded, real-shaped API
  response in `test/fixtures/`. This is the offline proof that field mappings are correct.
- **Live smoke** (`npm run smoke:live`) hits each configured provider once against the real API and
  prints the normalized result, so a mapping is proven end-to-end the moment credentials and network
  egress are available. Unconfigured or unreachable providers are reported and skipped.

## Web app and operations console

The engine ships its own zero-dependency UI, served straight from `public/` with no build step:

- **`/app`** (also what browsers get at `/` via content negotiation): a mobile-first, cinematic
  progressive web app (installable, offline shell via a service worker, safe-area aware, bottom tab
  bar). It carries the full member journey: search flights/hotels/cars with all-in prices,
  round trips, and parties of up to 8, "Book on <site>" links to the seller, a
  touch-first booking sheet that shows the trip total and the tier-aware service fee before you
  confirm, a booking confirmation with points earned, a Trips tab (view and cancel orders), and an
  Account tab (membership plans with price and terms, loyalty balance, price watches, data download,
  account deletion).
  Every view has its own address, and forms, sheets, and messages work with a keyboard and a screen reader.
  It renders the trust machinery visibly: all-in totals, estimate warnings, freshness chips
  (live/cached/demo), failed sources by name, "no paid placement", and a link to the trust manifest. Served with the app
  manifest, service worker, and icon at `/manifest.webmanifest`, `/sw.js`, and `/icon.svg`.
- **`/admin`**: a live operations console polling `/ready` and `/metrics`: provider readiness and
  circuit state, latency bars, cache hit rate, rate-limit counters, the published trust manifest,
  and a price-history explorer. Paste an API key in the header when diagnostics are protected.

Both pages are self-contained single files (inline CSS/JS, no external requests) and are served
with their own strict CSP; the JSON API keeps its `default-src 'none'` policy.

## API endpoints

```bash
GET /                       # service index: brand, version, endpoint discovery
GET /openapi.yaml           # the live API contract (also /openapi.json, /v1/openapi.yaml)
GET /health
GET /ready
GET /metrics
GET /v1/trust               # public machine-readable trust commitments
GET /v1/flights/search?from=LAX&to=JFK&date=2027-05-01
GET /v1/flights/search?from=LAX&to=JFK&date=2027-05-01&sort=score&limit=5
GET /v1/flights/calendar?from=LAX&to=JFK&date=2027-05-01&flex=3   # cheapest price per day (+/- flex days)
GET /v1/hotels/search?city=Las%20Vegas&cityCode=LAS&checkin=2027-05-01&checkout=2027-05-05
GET /v1/cars/search?city=Miami&date=2027-05-01
GET /v1/prices/history?type=flights&from=LAX&to=JFK&date=2027-05-01
GET    /v1/alerts                                # list your price alerts / saved searches
POST   /v1/alerts   {"type":"flights","from":"LAX","to":"JFK","date":"2027-05-01","threshold":250}
DELETE /v1/alerts?id=<id>
POST   /v1/clicks   {"type":"flights","provider":"travelpayouts"}   # a provider link was followed
POST   /v1/auth/signup   {"email":"you@example.com","password":"correct-horse"}   # sets session cookie
POST   /v1/auth/login    {"email":"you@example.com","password":"correct-horse"}
POST   /v1/auth/logout
POST   /v1/auth/reset-request   {"email":"you@example.com"}   # email a reset link
POST   /v1/auth/reset    {"token":"...","password":"correct-horse"}
GET    /v1/me                                    # the signed-in member (tier, benefits, loyalty)
GET    /v1/me/export                             # download everything stored about you
POST   /v1/me/delete     {"password":"correct-horse"}   # delete the account and its data
GET    /v1/orders                                # list your booking orders
POST   /v1/orders   {"type":"flights","offer":{...},"passengers":[{"givenName":"Ada","familyName":"Lovelace"}],"contact":{"email":"you@example.com"}}
GET    /v1/orders/<id>                           # fetch one order
POST   /v1/orders/<id>/cancellation              # quote the refund (cancels nothing)
DELETE /v1/orders/<id>?quote=<quote>             # cancel one order on that quote
GET    /v1/billing                               # your subscription and the plans on sale
POST   /v1/billing/subscribe   {"tier":"gold"}   # start or change a plan (answers with checkoutUrl)
POST   /v1/billing/cancel                        # cancel and downgrade to free
POST   /v1/billing/webhook                       # gateway events (signature-verified)
GET    /v1/loyalty                               # your points balance and history
POST   /v1/loyalty/redeem                        # not open yet (503)
GET    /v1/assistant                             # whether the search assistant is on (404 when off)
POST   /v1/assistant/parse   {"text":"cheap flight from LA to New York in May"}
GET /v1/holidays?country=US&year=2027            # public holidays
GET /v1/concierge?city=Lisbon                    # trip briefing
GET /v1/airport/info?code=LAX
GET /v1/flights/live?icao24=4b1814
```

The dates above are placeholders; use any date that is today or later (past dates, and dates more than a
year ahead, return a `400`). A hotel search needs both `checkin` and `checkout`.
`GET /` returns the same examples with live, always-valid future dates. Flight `from`/`to` and the
airport `code` are 3-letter IATA or 4-letter ICAO codes; hotels and cars accept a free-text `city`.

Common query parameters: `sort` (`price` | `score`), `limit` (1–50), and the numeric
`adults` / `children` / `rooms` (at most 8 travelers together). Invalid values return a `400` naming the field. A throttled
request returns `429` with a `Retry-After` header; `405` responses include an `Allow` header.

## Unified response format

```json
{
  "status": "success",
  "source": "the-travel-club",
  "data": {
    "query": { "from": "LAX", "to": "JFK", "date": "2027-05-01" },
    "sort": "price",
    "count": 1,
    "total": 1,
    "currency": "USD",
    "priceComparable": true,
    "freshness": "live",
    "cheapest": { "offerId": "sky-scrapper-…", "provider": "sky-scrapper", "price": { "amount": 312.4, "total": 312.4, "currency": "USD", "estimated": false } },
    "bestByProvider": [
      { "provider": "sky-scrapper", "offerId": "sky-scrapper-…", "price": { "amount": 312.4, "total": 312.4, "currency": "USD", "estimated": false } }
    ],
    "offers": [
      {
        "id": "sky-scrapper-…",
        "provider": "sky-scrapper",
        "price": { "amount": 312.4, "total": 312.4, "base": 260, "currency": "USD", "estimated": false },
        "freshness": "live",
        "alternatives": [
          { "provider": "travelpayouts", "offerId": "…", "price": { "amount": 320, "total": 320, "currency": "USD", "estimated": true } }
        ]
      }
    ],
    "providers": [
      { "provider": "sky-scrapper", "status": "success" },
      { "provider": "travelpayouts", "status": "success" }
    ]
  },
  "meta": {
    "brand": {
      "name": "THE Travel Club",
      "acronym": "Travel Happier Everywhere",
      "tagline": "Compare smarter. Travel happier. Everywhere."
    },
    "requestId": "…",
    "version": "1.0.0"
  }
}
```

`count` is the number of offers returned (after any `limit`); `total` is how many matched before
limiting. `message` appears when nothing matched, when results include estimated/demo prices, or
when some sources were unavailable, so a zero-result response tells you whether the search was
genuinely empty or whether providers were down. Each entry in `providers` is `success` or `error`;
an errored entry carries a coarse `error` category (`timeout`, `auth`, `rate_limited`, or
`unavailable`) with no internal detail. Every response (success or error) carries `meta.requestId`
and `meta.version`. Error responses use `{ "status": "error", "error": { message, statusCode,
details }, "meta": { requestId, version } }`.

## Project structure

```text
server.js                   # reads the settings, wires everything together, and listens
public/                     # web app (app.html), console (admin.html), privacy, terms, service worker
docs/                       # API contract (openapi.yaml), runbook, going live, compliance, research
scripts/                    # live provider check, server check, VAPID key generator
src/
  accounts/                 # sign-up, sessions, tiers, data export and deletion
  assistant/                # optional search assistant (local Ollama)
  billing/                  # Stripe subscriptions and webhooks
  booking/                  # orders, offer signatures, Duffel and bedbank adapters
  config/                   # settings (env.js), production checks (validate.js), .env loader
  data/                     # Postgres stores and migrations; storage.js picks Postgres, files, or memory
  engine/                   # search: validation, prices, de-duplication, ranking, budgets, circuit breaker
  enrichment/               # weather, places, guides, holidays, and the concierge that combines them
  loyalty/                  # points and their ledger
  observability/            # logs, metrics, audit log
  providers/                # one module per travel source; index.js registers those with keys
  routes/router.js          # every HTTP route
  utils/                    # outbound HTTP, cache, rate limits, currency, watches, push, mail
browser/                    # member app tests in Chromium
test/                       # unit, contract (fixtures/), storage, and whole-server tests
.env.example                # every supported setting, documented
```

## Installation

Node.js 22 or newer; the image and CI use Node.js 24.

```bash
npm ci
```

The only runtime dependency is [`pg`](https://node-postgres.com), the Postgres driver, and it is
loaded only when `DATABASE_URL` is set. Everything else uses Node.js built-in modules. ESLint and
Playwright are development tools and are not in the image.

## Run locally

```bash
cp .env.example .env   # optional: fill in any provider keys you have
npm start
```

The server defaults to `http://localhost:3000`. A `.env` file next to `server.js` is loaded
automatically (real environment variables always take precedence); with no keys set, the engine
runs on the demo + no-key providers. Add credentials to `.env` and restart; the matching real
providers register themselves and the demo stops serving those verticals. A comment may follow a
value after a space, as in `.env.example`; quote a value that contains a space followed by `#`. An
on/off setting must be exactly `true` or `false`, or the server does not start.

## Test

```bash
npm test            # unit + contract tests

# Also run the tests that need a real Postgres (each test uses its own scratch schema):
TEST_DATABASE_URL=postgres://user:password@127.0.0.1:5432/scratch npm test
npm run coverage    # tests with line/branch coverage
npm run test:browser   # the member app in Chromium; run `npx playwright install chromium` once first
npm run lint        # ESLint, including the scripts inside public/*.html
npm run check       # lint + test
npm run smoke:live  # hit configured real providers once (needs keys + egress)
node scripts/smokeServer.js http://127.0.0.1:3000   # check a running server, malformed requests included
```

`npm test` also starts `server.js` in processes of its own, and `test/docs.test.js` compares this file,
`docs/openapi.yaml`, `.env.example`, and `docker-compose.yml` with the code.

GitHub Actions (`.github/workflows/ci.yml`) runs on pull requests and on `main`: lint and tests with a
Postgres on Node.js 22 and 24, the member app in Chromium, the image built and checked together with
Postgres, and `npm audit`.

## Enterprise operations

- `docs/openapi.yaml` contains the API contract for versioned `/v1` endpoints.
- `docs/deployment.md` is the runbook: settings, proxy, storage, backups, updates, and rollback.
- `docs/going-live.md` lists what bookings, paid memberships, and points still need.
- `docs/compliance.md` covers pricing and cancellation rules, source terms, and the personal data held.
- `docs/enterprise-readiness.md` documents security, operations, provider onboarding, and ranking governance.
- Runtime configuration is centralized in `src/config/env.js`.
- Set `ALLOWED_ORIGINS`, and `API_KEYS` unless visitors should be able to search without signing in.
- `/health` is public liveness; `/ready` and `/metrics` are diagnostics and should be protected.

## Security hardening

The codebase has been through a multi-lens red-team audit (SSRF/injection, auth/secrets,
DoS/resource-exhaustion, error-leakage, correctness). Notable protections:

- **Per-client rate limiting**: each authenticated principal (or client IP) gets its own token
  bucket, which limits bursts. Tracked keys are LRU-bounded. The daily provider allowance is shared
  on purpose: one client can use a tenth of it, visitors who are not signed in three quarters
  together, so a single caller cannot switch off live prices for everybody. Many addresses acting
  together can still use up the visitors' part.
- **Streaming response cap**: the shared HTTP client rejects oversized upstream bodies via
  `Content-Length` and incremental streaming, so a hostile provider can't OOM the process.
- **No secret leakage**: the authenticated principal is a one-way SHA-256 fingerprint (never key
  characters); logs redact `key|token|secret|password|authorization|signature|bearer|credential`
  fields; 5xx responses expose only `Unexpected error` with no internal details.
- **Bounded input**: every query parameter is length-capped and the parameter count is limited,
  keeping the request, cache key, and downstream serialization bounded.
- **Failure isolation**: per-provider timeouts + circuit breaker; a slow/failed provider is
  reported as `error` and never blocks the rest of the response.

Two items are deployment choices rather than code defects:

- `/ready` and `/metrics` are open when no `API_KEYS` are configured. Setting `API_KEYS` closes them, and
  in production it also closes search to visitors who are neither signed in nor hold a key. To keep a
  public search open, leave `API_KEYS` unset and block both paths at the proxy.
- Ranking compares prices numerically. When providers can return **mixed currencies**, enable
  `CURRENCY_CONVERSION_ENABLED=true` (+ `BASE_CURRENCY`) so every offer is normalized to one
  currency before ranking.

## Providers

All providers extend `BaseProvider` and are registered in `src/providers/index.js`. No-key
providers run by default; key-based providers register **only when their credentials are set**,
so an unconfigured provider never makes a network call. Every offer flows through the same
`normalizeOffer` shape and the shared, audited HTTP client (`src/utils/httpClient.js`), which
enforces per-provider timeouts and a response-size ceiling.

| Provider | Verticals | Credentials | Notes |
|---|---|---|---|
| Demo (`the-travel-club-demo`) | flights, hotels, cars | none | Placeholder data for verticals awaiting paid contracts. |
| IATA/ICAO reference | airports | none | Bundled dataset (`src/providers/data/airports.js`), fully offline. |
| OpenSky Network | tracking | none (optional login) | Live flight positions. `OPENSKY_USERNAME`/`OPENSKY_PASSWORD` raise rate limits. Non-commercial: off in production by default. |
| ADS-B (adsb.lol, airplanes.live) | tracking | none | Community ADS-B fallbacks alongside OpenSky. airplanes.live is non-commercial: off in production by default. |
| Sky-Scrapper (RapidAPI) | flights | `SKYSCRAPPER_RAPIDAPI_KEY` or `RAPIDAPI_KEY` | **Live** Skyscanner prices (all-in totals). Resolves the airport codes to Skyscanner ids automatically. |
| Booking.com (RapidAPI) | hotels | `BOOKINGCOM_RAPIDAPI_KEY` or `RAPIDAPI_KEY` | Live availability; all-in total = gross + excluded charges. Free-text `city`. |
| Booking.com cars (RapidAPI) | cars | `CARRENTAL_RAPIDAPI_KEY` or `RAPIDAPI_KEY` | Live car-rental "from" rates (marked `estimated`); resolves the city to pickup coordinates. |
| Hotelbeds APItude | hotels | `HOTELBEDS_API_KEY`, `HOTELBEDS_SECRET` | SHA256-signed; accepts `cityCode` or a resolvable `city`. `HOTELBEDS_ENV=test\|production`. |
| AeroDataBox (RapidAPI) | airports | `AERODATABOX_RAPIDAPI_KEY` or `RAPIDAPI_KEY` | Live airport detail enrichment. |
| Travelpayouts Data API | flights | `TRAVELPAYOUTS_TOKEN` (`TRAVELPAYOUTS_MARKER`) | Cached cheapest fares (7-day cache). |

Offers from Travelpayouts, Sky-Scrapper, and Booking.com carry a `deepLink` to the seller, and car
offers do when the source sends one. Hotelbeds has no public page to link to. The Travelpayouts marker
earns the commission on its links; `DEMO_AFFILIATE_ID`, despite its name, is added to the Booking.com
and Skyscanner links. `RAPIDAPI_KEY` is a
shared fallback: one RapidAPI key unlocks every RapidAPI-hosted provider your account is subscribed
to (Sky-Scrapper, Booking.com, Booking.com cars, AeroDataBox). With Sky-Scrapper + Travelpayouts
configured, flights become a genuine multi-provider price race (live vs cached); with Booking.com +
Hotelbeds, hotels do too; and cars stop being demo-only.

> **Aviationstack** is intentionally not wired: its endpoints key on a flight *number*, not the
> `icao24` transponder hex the tracking vertical uses, so it cannot map cleanly to the current
> contract.

⚠️ **Network egress:** every external host (`opensky-network.org`, `api.adsb.lol`,
`api.airplanes.live`, `api.test.hotelbeds.com`, `aerodatabox.p.rapidapi.com`,
`sky-scrapper.p.rapidapi.com`, `booking-com15.p.rapidapi.com`,
`api.travelpayouts.com`, `api.frankfurter.app`, and the assistant, concierge, Stripe, Resend, and push
hosts of the features you turn on) must be allowed by the environment's network
policy. When a host is blocked or a provider fails, the engine isolates it (circuit breaker +
timeout), reports it as `error`, and still returns offers from the providers that succeeded.

### Toggles & currency

- Disable providers with `DEMO_PROVIDER_ENABLED=false`, `AIRPORT_PROVIDER_ENABLED=false`,
  `OPENSKY_ENABLED=false`, `ADSB_ENABLED=false` (both ADS-B sources), `AIRPLANES_LIVE_ENABLED=false`.
- Set `CURRENCY_CONVERSION_ENABLED=true` and `BASE_CURRENCY=USD` to normalize every offer's price
  into one currency (via the free, no-key Frankfurter API) before ranking, so cross-provider price
  comparison is apples-to-apples.

## Future monetization hooks

The engine is structured to support revenue features later:

- Sponsored placements with clear disclosure.
- Premium price alerts.
- B2B API tiers for other travel apps.
- White-label widgets for publishers and travel agencies.

## Provider integration checklist

Provider modules should return normalized offers that include the final comparable price available from that provider. When affiliate or partner IDs are available, pass them into `normalizeOffer` so booking links can be tracked without changing the public response contract. The engine will isolate provider failures, enforce timeouts, and continue returning offers from successful providers.

When a real provider API is available:

1. Add a provider module under `src/providers/` that extends `BaseProvider`.
2. Implement `supports(type)` for the verticals the provider can search.
3. Implement `search(type, query)` and map provider-specific results through `normalizeOffer`.
4. Register the provider in `src/providers/index.js`.
5. Add tests covering normalization, ranking, and fallback behavior.
6. Confirm each provider's caching, display, affiliate, and pricing rules before production use.
