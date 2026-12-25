# Deployment Runbook

Production operations guide for THE Travel Club API server. The app is a
Node.js ESM HTTP server (Node.js 24 in the image, 22 or newer elsewhere) whose
only runtime dependency is the Postgres driver. In development it boots with
nothing configured. With `NODE_ENV=production` it refuses to start until the
secrets and the storage below are set.

## 1. Required environment and secrets

Set stable, long, random values for every signing secret. In production the
app does not start without them; elsewhere it falls back to an ephemeral value,
which invalidates sessions and in-flight offers on every restart.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres connection string for members, orders, points, and price watches. Required in production unless the JSONL files below are set. |
| `SESSION_SECRET` | Signs stateless session cookies. Must be stable across restarts and identical on every instance, or logins break. |
| `OFFER_SIGNING_SECRET` | Signs bookable search offers so a client cannot tamper with a price or fabricate an offer at checkout. Must be stable and shared across instances. |
| `STRIPE_SECRET_KEY` | Stripe key for membership billing. Not needed yet: production refuses to charge until `docs/going-live.md` is done. |
| `STRIPE_WEBHOOK_SECRET` | `whsec_...`; verifies incoming Stripe webhooks. Required next to a Stripe key: webhooks are the only thing that grants a tier. |
| `STRIPE_PRICE_SILVER` / `STRIPE_PRICE_GOLD` | Stripe Price ids for the membership tiers. The amounts must match `src/accounts/membership.js`, which is what members are shown. |
| `APP_URL` | Public address of the web app. Stripe sends members back to it after paying, and password reset emails link to it. |
| `RESEND_API_KEY` / `EMAIL_FROM` | Sends password reset emails through Resend, from a domain verified there. Without them, members who forget their password are told that it cannot be reset here. |
| `DEMO_AFFILIATE_ID` | Partner id in Booking.com and Skyscanner links. Without it those links earn no commission; see `docs/going-live.md`. |
| `ORDER_RETENTION_DAYS` | How long the record of a real booking stays, without names, after its member deleted the account. Default 2557 (7 years), which `/privacy` states. |
| `CONTACT_EMAIL` | Address shown on the privacy and terms pages. Without it those pages name nobody. |
| `DUFFEL_TOKEN` | Flight booking credential (Duffel). Not needed yet: production refuses bookings until the adapter is finished. |
| `HOTELBEDS_API_KEY` / `HOTELBEDS_SECRET` | Hotel content credentials. They enable hotel search; bookings stay refused, as above. |
| `OPEN_METEO_API_KEY` | Paid Open-Meteo plan. Without it the concierge is off in production; see section 9 of `docs/compliance.md`. |
| `OUTBOUND_USER_AGENT` | How requests to outside sources identify this deployment. Set it to a name and a contact address you read. |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Browser notifications for price watches. Create the pair once with `npm run vapid:keys`. Without them, reached targets only show in the app. |
| `API_KEYS` | Comma-separated consumer/ops API keys. They close `/ready` and `/metrics`, and in production also search for visitors who are not signed in. For a public search, leave this unset and block `/ready`, `/metrics`, and `/admin` at the proxy. |
| `PROVIDER_DAILY_SEARCH_LIMIT` / `PROVIDER_DAILY_CLIENT_PERCENT` | Searches each key-based source may answer per day, and the percentage of them one client may use. Defaults 1000 and 10. Set the first below the quota of your plan. |
| `ALLOWED_ORIGINS` | Other origins that may call the API from a browser, and the public address of the app if the proxy changes the `Host` header (section 3). Use concrete origins (`https://app.example.com`), never `*`. |
| `TRUST_PROXY_HOPS` | Number of trusted proxy hops in front of the app. Controls how X-Forwarded-For is interpreted for client IP. |

Provider keys (RapidAPI, Travelpayouts, etc.) are optional and only enable the
corresponding upstream. See `.env.example` for the full catalog.

`docker-compose.yml` passes the app only the settings listed under its `environment`: everything in
the table above and the most used optional ones. A setting that is only in `.env` never reaches the
container. To use another one, add a line for it there, in the form `NAME: ${NAME:-}`.

Store secrets in your platform's secret manager. Do not bake them into the
image or commit a real `.env`.

## 2. TLS and HSTS at the proxy

Terminate TLS at a reverse proxy in front of the app (nginx, Caddy, an ALB).
The app itself speaks plain HTTP inside the trusted network.

- Enforce TLS 1.2+ and redirect HTTP to HTTPS at the proxy.
- Send `Strict-Transport-Security` (HSTS) with a long `max-age` and
  `includeSubDomains` from the proxy.
- Set `COOKIE_SECURE=true` (it is always on when `NODE_ENV=production`) so
  session cookies are only sent over HTTPS.

## 3. Trusted-proxy X-Forwarded-For handling

Per-IP rate limits and abuse controls depend on the real client IP.

- The proxy MUST overwrite (not append to) `X-Forwarded-For` with the real
  client address so a client cannot spoof it and bypass per-IP limits.
- Set `TRUST_PROXY_HOPS` to match exactly how many trusted proxies sit in
  front of the app. Too high lets clients spoof; too low reads the wrong IP.
- Keep the `Host` header that the browser sent (nginx: `proxy_set_header Host $http_host;`, which is not
  its default), or list the public address in `ALLOWED_ORIGINS`. A POST or DELETE whose `Origin`
  matches neither is refused with 403, so nobody could sign in.
- Never expose the app port directly to the public internet; only the trusted
  proxy should reach it. The compose file publishes it on `127.0.0.1` and trusts
  no proxy by default. When you put a proxy on that host, set
  `TRUST_PROXY_HOPS=1`, or all visitors share one rate limit, one client's part of the daily
  provider searches (`PROVIDER_DAILY_CLIENT_PERCENT`), and the new accounts of one address
  (`SIGNUPS_PER_ADDRESS_PER_DAY`, 20): the 21st member of the day could not join.
- An existing compose deployment that relied on the old default database
  password must set `POSTGRES_PASSWORD=travel` to keep reading its volume, then
  change it with `ALTER USER`.

## 4. Single-instance alert-sweep caveat

The background price-alert sweep (`ALERTS_CHECK_INTERVAL_MS`) runs inside the
app process. If you run multiple app instances, ONLY ONE should run the sweep,
otherwise alerts are checked and notifications delivered N times.

- Set `ALERTS_SWEEP_LEADER=false` on every instance but one. With `DATABASE_URL` all
  instances share the watches, so any of them can answer `/v1/alerts`.
- Rate limits, provider budgets, caches, and price history are per instance too.
  Prefer one larger instance until these have shared storage.

## 5. Postgres storage, backups, and tested restore

- With `DATABASE_URL`, members, orders, points, and price watches are stored in Postgres. Append
  `?sslmode=verify-full` when the database is reached over a network you do not
  control.
- `DATABASE_URL` must be the direct address of the database, not that of a connection pooler. The
  driver sets `statement_timeout` while it connects, and PgBouncer refuses that by default, so the start
  stops with `Startup blocked` and `unsupported startup parameter: statement_timeout`. Managed databases often show both addresses: take
  the one called direct or unpooled. The app keeps a small pool of its own, up to 10 connections per
  instance.
- Schema migrations (`src/data/migrations.js`) run at startup, in one
  transaction and under a lock, so instances that start together are safe. The
  database user needs permission to create tables in its schema.
- A database that cannot be reached or migrated stops the start with
  `Startup blocked` in the log. While running, `GET /ready` returns 503 when the
  database stops answering.
- For a single instance without Postgres, set `ACCOUNTS_FILE`, `ORDERS_FILE`,
  `LOYALTY_FILE`, `ALERTS_FILE`, and `IDEMPOTENCY_FILE` to paths in a mounted directory (not single mounted files:
  each write replaces the file). Never share those files between instances.
- **Moving from files to Postgres.** With `DATABASE_URL` set those files are not read, and what they
  hold is not copied into the database. The log names each file setting that is ignored. When such a
  file has records and the database has no members, the start stops with `Startup blocked`, because
  everybody would find their account, trips, and points gone. Then choose one:
  - Keep the files: unset `DATABASE_URL`. Nothing in them was changed.
  - Start with an empty database: unset the file settings. Members have to sign up again, so tell them
    first, and keep the files, which hold the record of real bookings.
  - Carry the records over: there is no tool for this, so it takes a script of your own. Each line of a
    file is one JSON record, and `src/data/migrations.js` has the tables, which the first start on the
    empty database (with the file settings unset) creates.
- Price history and the audit log are kept in files (`PRICE_HISTORY_FILE`,
  `AUDIT_LOG_FILE`) either way; without them they are lost on restart. The compose file puts them on the `app-data` volume.
- Take automated, scheduled backups (managed snapshots or `pg_dump`) and ship
  them off-host to durable storage.
- Encrypt backups at rest and enforce a retention policy.
- Regularly perform a TEST RESTORE into a scratch database and verify the data.
  A backup you have never restored is not a backup.
- Backups still hold the data of members who deleted their account. Keep them no longer than you
  need, and after a restore delete those accounts again, before the app takes traffic. The audit log
  lists each deletion as `account.delete`, with the member id as `actor`:

  ```sh
  grep -h '"action":"account.delete"' audit.jsonl | grep -o '"actor":"[^"]*"' | cut -d'"' -f4 | sort -u |
  while read -r member; do
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v member="$member" -f scripts/deleteMember.sql </dev/null
  done
  ```

  `scripts/deleteMember.sql` removes the account, points, watches, stored answers, and demo bookings, and
  keeps a real booking without its owner and people, as the app does. Running it twice does no harm.
  With file stores, stop the app and remove the lines with that `id` from `ACCOUNTS_FILE`, with that
  `owner` from `LOYALTY_FILE`, and with the owner `user:<id>` from `ALERTS_FILE`, `IDEMPOTENCY_FILE`, and
  `ORDERS_FILE`. There, keep a line with `"live":true` and set its `owner` to `"deleted-member"`,
  `passengers` to `[]`, and `contact` to `null`.
- **The audit log must reach back further than your oldest backup.** It keeps only the newest
  `AUDIT_LOG_MAX_ENTRIES` (5000), and sign-ins count, so an older deletion can be gone while a backup
  still holds the data. Copy `AUDIT_LOG_FILE` off-host on a schedule, at least as often as you back up,
  keep the copies as long as the oldest backup, and search all of them. Or raise the limit to cover
  that time. Do not rely on a log restored from the same backup: it is as old as the data.
- Persist the `postgres-data` volume; never store the only copy on ephemeral
  container storage.

## 6. Health and readiness probes

- `GET /health` - liveness. Use for the container HEALTHCHECK and the
  orchestrator liveness probe. A failing `/health` should restart the container.
- `GET /ready` - readiness. Use for the load-balancer / orchestrator readiness
  gate so traffic only routes to instances able to serve.
- During rolling deploys (section 8 says when these are safe), wait for `/ready`
  before shifting traffic to a new instance and before terminating an old one.
- `node scripts/smokeServer.js http://127.0.0.1:3000` checks a started server from
  its own host: pages, public routes, and malformed requests. CI runs it against
  every image. It expects a server without `API_KEYS`.

## 7. Container and runtime hardening

- The image runs as the non-root `node` user. Keep it that way; do not add
  `USER root` at the end of a derived image.
- Set resource limits (CPU and memory) on every instance so a single container
  cannot starve its host. In compose use `deploy.resources.limits`; in
  Kubernetes set `requests` and `limits`.
- **Updating the base image.** The Dockerfile names one exact Node.js image by
  digest, so security fixes arrive only when you move it. Once a month, and after
  a Node.js security release, find the newest `node:24.x.y-alpine` tag, read its
  digest with `docker buildx imagetools inspect node:24.x.y-alpine`, put both in
  the `FROM` line, and let CI build and check the image. Node.js 24 is supported
  until 2028-04-30.
- Run the container read-only where possible; the only writable path the app
  needs is `./data`, for the JSONL files you configure.

## 8. Rolling deploy and rollback

- **With any `*_FILE` setting, stop the old process before you start the new one.** A process reads
  its file once and then rewrites all of it, so while two of them share one, each erases what the
  other saved: members, trips, points, watches, or audit entries. This also applies next to Postgres
  when `AUDIT_LOG_FILE` is set. (`PRICE_HISTORY_FILE` is only added to, so an overlap loses nothing
  in it.) `docker compose up` already stops the old container first. Expect a few seconds without
  service.
- **Without file settings**, deploy with a rolling strategy: bring up new instances, wait for
  `/ready`, drain and stop old ones.
- Honor SIGTERM/SIGINT; the app closes the server and clears the alert timer on
  shutdown for a clean drain.
- Keep the previous image tag available and pin deployments to immutable tags
  (a digest or a version), never a moving `latest`.
- **Do not roll back the first release that stores members in Postgres; fix it forward.** The version
  before it ignores `DATABASE_URL` and starts without any members: nobody who joined on the new
  version could sign in, and accounts opened on the old one would be lost at its next restart. The
  data in Postgres stays intact. If you must run the old version, block `POST /v1/auth/signup` at the
  proxy until the new one is back.
- For later releases, rollback = redeploy the previous known-good image tag, stopping the current
  process first if there are file settings. Because sessions and offers are signed
  with stable secrets, a rollback does not invalidate them as long as the secrets
  are unchanged.
- Migrations run when the new version starts, so write them in a
  backward-compatible order (expand, deploy, contract): from the second Postgres
  release on, the previous version keeps running against the new schema during the
  deploy and after a rollback.
- The compose file no longer starts Redis, which nothing used. An existing
  deployment removes the old container with
  `docker compose up --detach --remove-orphans`.
- Merge to `main` only what CI passed. GitHub enforces that once `main` is
  protected: Settings, Branches, add a rule for `main` that requires the status
  checks `build (22)`, `build (24)`, `browser`, and `image`. The `audit` check fails
  as soon as an advisory is published for something installed: act on it, but
  requiring it would also hold back unrelated fixes.

## 9. Secret rotation

- Rotate `SESSION_SECRET`, `OFFER_SIGNING_SECRET`, Stripe keys, and provider
  credentials on a schedule and immediately on any suspected exposure.
- Rotating `SESSION_SECRET` invalidates existing sessions (users re-login);
  rotating `OFFER_SIGNING_SECRET` invalidates in-flight offers (clients
  re-search). Prefer rotating during low traffic.
- Rotate provider and Stripe keys by provisioning the new value, deploying it,
  then revoking the old value at the provider once no instance uses it.
- Never log secrets and never commit them. Give each ops client a key of its own in `API_KEYS`, so
  a single leaked key can be revoked without disrupting others.
