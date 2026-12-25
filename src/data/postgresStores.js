// Postgres-backed transactional data layer.
//
// Shape mirrors src/billing/paymentGateway.js: a factory that takes an injected
// query function so it is testable without a live database. The `pg` driver is
// never imported here; src/data/postgresClient.js owns the pool and passes in
// `query(sql, params) => Promise<{ rows }>`, which speaks Postgres-style
// positional params ($1, $2, ...).
//
// The returned stores share the method surface and camelCase object shapes of
// the in-memory AccountStore / OrderStore / LoyaltyLedger / IdempotencyStore /
// AlertStore, which test/data/storeContract.test.js proves against both. Client-facing strings
// avoid em dashes on purpose.
//
// transaction(fn) needs every statement on one connection, which a pooled query
// does not guarantee. Pass `connect() => Promise<{ query, release }>` to check
// one out per transaction; without it, `query` itself must be a single
// connection. Inside fn, use the stores it is handed, not the outer ones.

import { randomUUID } from 'node:crypto';
import { MIGRATIONS } from './migrations.js';
import { IDEMPOTENCY_TTL_MS } from '../utils/idempotencyStore.js';
import { DEFAULT_MAX_ENTRIES, DEFAULT_MAX_PER_OWNER, KEEP_ENDED_MS, isRunning, newWatch, ownerFull, storeFull } from '../utils/alertStore.js';

// Any fixed number works; it only has to be the same in every instance, so
// that two of them starting together do not apply the same migration twice.
const MIGRATION_LOCK_ID = 7206431;

const POSTGRES_UNIQUE_VIOLATION = '23505';
// Text Postgres cannot store: a NUL character, in a text or a jsonb value.
const POSTGRES_UNSTORABLE_TEXT = new Set(['22021', '22P05']);

// BIGINT columns arrive from the driver as strings, because they can exceed what
// a JS number holds exactly. Ours are epoch milliseconds, which never do.
function toNumber(value) {
  return value === null || value === undefined ? null : Number(value);
}

// Map an accounts row (snake_case columns) into the camelCase object shape the
// in-memory AccountStore returns.
function mapAccountRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.password_hash,
    tier: row.tier,
    role: row.role,
    loyaltyPoints: row.loyalty_points,
    tokenGeneration: row.token_generation,
    stripeCustomerId: row.stripe_customer_id,
    subscriptionId: row.subscription_id,
    subscriptionStatus: row.subscription_status,
    subscriptionTier: row.subscription_tier,
    subscriptionPeriodEnd: toNumber(row.subscription_period_end),
    createdAt: toNumber(row.created_at),
    updatedAt: toNumber(row.updated_at)
  };
}

// Reconstruct an order from its persisted `data` jsonb plus the promoted
// top-level columns, so the returned shape matches what was stored.
function mapOrderRow(row) {
  if (!row) return null;
  const data = row.data || {};
  return {
    ...data,
    id: row.id,
    owner: row.owner,
    type: row.type,
    status: row.status,
    createdAt: toNumber(row.created_at),
    updatedAt: toNumber(row.updated_at)
  };
}

// Map a loyalty_ledger row into the camelCase txn shape LoyaltyLedger returns.
// The ledger is append-only with no single-row lookup, so callers only ever
// hand this a real row (from RETURNING or a list); no null guard is needed.
function mapLedgerRow(row) {
  return {
    id: row.id,
    owner: row.owner,
    type: row.type,
    points: row.points,
    reason: row.reason,
    orderId: row.order_id,
    balanceAfter: row.balance_after,
    createdAt: toNumber(row.created_at)
  };
}

// Reconstruct a watch: `data` holds everything but the promoted columns.
function mapWatchRow(row) {
  return row ? { ...row.data, id: row.id, owner: row.owner, createdAt: toNumber(row.created_at) } : null;
}

function httpError(statusCode, message, cause) {
  const err = new Error(message, { cause });
  err.statusCode = statusCode;
  return err;
}

// camelCase account patch key -> snake_case column. Unknown keys are ignored so
// callers cannot inject arbitrary columns, and id/email/createdAt stay immutable.
const ACCOUNT_UPDATE_COLUMNS = {
  passwordHash: 'password_hash',
  tier: 'tier',
  role: 'role',
  loyaltyPoints: 'loyalty_points',
  tokenGeneration: 'token_generation',
  stripeCustomerId: 'stripe_customer_id',
  subscriptionId: 'subscription_id',
  subscriptionStatus: 'subscription_status',
  subscriptionTier: 'subscription_tier',
  subscriptionPeriodEnd: 'subscription_period_end'
};

export function createPostgresStores({
  query: runQuery,
  connect = null,
  now = () => Date.now(),
  idFactory = randomUUID,
  maxWatches = DEFAULT_MAX_ENTRIES,
  maxWatchesPerOwner = DEFAULT_MAX_PER_OWNER
}) {
  async function query(sql, params) {
    try {
      return await runQuery(sql, params);
    } catch (err) {
      if (POSTGRES_UNSTORABLE_TEXT.has(err.code)) throw httpError(400, 'The request contains characters that cannot be stored', err);
      throw err;
    }
  }

  // Apply every migration this database has not recorded yet, all or nothing.
  // The lock is held until commit, so instances that start together take turns.
  async function migrate() {
    return onOneConnection(async (run) => {
      await run('SET LOCAL statement_timeout = 0');
      await run('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID]);
      await run('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)');
      const { rows } = await run('SELECT id FROM schema_migrations');
      const done = new Set(rows.map((row) => row.id));
      const pending = MIGRATIONS.filter((migration) => !done.has(migration.id));
      for (const migration of pending) {
        await run(migration.sql);
        await run('INSERT INTO schema_migrations (id, applied_at) VALUES ($1, $2)', [migration.id, now()]);
      }
      return pending.map((migration) => migration.id);
    });
  }

  async function onOneConnection(fn) {
    const client = connect ? await connect() : { query, release() {} };
    let unusable = null;
    try {
      await client.query('BEGIN');
      const result = await fn(client.query);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        // The connection is gone or stuck in the transaction: do not reuse it.
        unusable = rollbackError;
      }
      throw err;
    } finally {
      client.release(unusable);
    }
  }

  async function transaction(fn) {
    return onOneConnection((clientQuery) => fn(createPostgresStores({ query: clientQuery, now, idFactory, maxWatches, maxWatchesPerOwner })));
  }

  const accounts = {
    async create({ email, passwordHash, tier = 'free', role = 'member' }) {
      const timestamp = now();
      const id = idFactory();
      try {
        const { rows } = await query(
          `INSERT INTO accounts (
             id, email, password_hash, tier, role,
             loyalty_points, token_generation, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, 0, 0, $6, $6)
           RETURNING *`,
          [id, email, passwordHash, tier, role, timestamp]
        );
        return mapAccountRow(rows[0]);
      } catch (err) {
        if (err && err.code === POSTGRES_UNIQUE_VIOLATION) {
          throw httpError(409, 'An account with that email already exists');
        }
        throw err;
      }
    },

    async get(id) {
      const { rows } = await query('SELECT * FROM accounts WHERE id = $1', [id]);
      return mapAccountRow(rows[0]);
    },

    async findByEmail(email) {
      const { rows } = await query('SELECT * FROM accounts WHERE email = $1', [email]);
      return mapAccountRow(rows[0]);
    },

    async findBySubscription(subscriptionId) {
      const { rows } = await query('SELECT * FROM accounts WHERE subscription_id = $1', [subscriptionId]);
      return mapAccountRow(rows[0]);
    },

    // Balance changes are single statements so that two requests for the same
    // member can never both start from the same old balance. As in AccountStore, a
    // claw-back can take the balance below zero.
    async addPoints(id, delta) {
      const { rows } = await query(
        `UPDATE accounts SET loyalty_points = loyalty_points + $2, updated_at = $3
         WHERE id = $1 RETURNING *`,
        [id, delta, now()]
      );
      return mapAccountRow(rows[0]);
    },

    async spendPoints(id, points) {
      const { rows } = await query(
        `UPDATE accounts SET loyalty_points = loyalty_points - $2, updated_at = $3
         WHERE id = $1 AND loyalty_points >= $2 RETURNING *`,
        [id, points, now()]
      );
      return mapAccountRow(rows[0]);
    },

    async update(id, patch = {}) {
      const assignments = [];
      const params = [];
      for (const [key, column] of Object.entries(ACCOUNT_UPDATE_COLUMNS)) {
        if (Object.prototype.hasOwnProperty.call(patch, key)) {
          params.push(patch[key]);
          assignments.push(`${column} = $${params.length}`);
        }
      }
      params.push(now());
      assignments.push(`updated_at = $${params.length}`);
      params.push(id);
      const { rows } = await query(
        `UPDATE accounts SET ${assignments.join(', ')} WHERE id = $${params.length} RETURNING *`,
        params
      );
      return mapAccountRow(rows[0]);
    },

    async remove(id) {
      const { rows } = await query('DELETE FROM accounts WHERE id = $1 RETURNING id', [id]);
      return rows.length > 0;
    },

    async count() {
      const { rows } = await query('SELECT COUNT(*)::int AS count FROM accounts');
      return rows[0].count;
    }
  };

  const orders = {
    async create(order) {
      const timestamp = now();
      const id = idFactory();
      const { owner = null, type = null, status = null } = order || {};
      const { rows } = await query(
        `INSERT INTO orders (id, owner, type, status, data, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6)
         RETURNING *`,
        [id, owner, type, status, order || {}, timestamp]
      );
      return mapOrderRow(rows[0]);
    },

    async get(id) {
      const { rows } = await query('SELECT * FROM orders WHERE id = $1', [id]);
      return mapOrderRow(rows[0]);
    },

    async list(owner) {
      const { rows } = await query(
        'SELECT * FROM orders WHERE owner = $1 ORDER BY created_at DESC',
        [owner]
      );
      return rows.map(mapOrderRow);
    },

    async update(id, patch = {}, { ifStatus = null } = {}) {
      const { status = null, ...dataPatch } = patch;
      const timestamp = now();
      // Merge the patch into the existing jsonb via ||, promote status when the
      // patch carries it (COALESCE keeps the old value otherwise), and bump
      // updated_at. Returns null when no row matched, which includes an order that
      // is no longer in the ifStatus the caller expects.
      const { rows } = await query(
        `UPDATE orders
           SET data = COALESCE(data, '{}'::jsonb) || $2::jsonb,
               status = COALESCE($3, status),
               updated_at = $4
         WHERE id = $1 AND ($5::text IS NULL OR status = $5)
         RETURNING *`,
        [id, dataPatch, status, timestamp, ifStatus]
      );
      return mapOrderRow(rows[0]);
    },

    async remove(id) {
      const { rows } = await query('DELETE FROM orders WHERE id = $1 RETURNING id', [id]);
      return rows.length > 0;
    },

    // As in OrderStore: the booking stays, the people go. `data` repeats the owner.
    async detach(id, owner) {
      const { rows } = await query(
        `UPDATE orders SET owner = $2, updated_at = $4,
           data = COALESCE(data, '{}'::jsonb) || $3::jsonb
         WHERE id = $1 RETURNING *`,
        [id, owner, { owner, passengers: [], contact: null }, now()]
      );
      return mapOrderRow(rows[0]);
    },

    async removeOlderThan(owner, before) {
      const { rows } = await query('DELETE FROM orders WHERE owner = $1 AND created_at < $2 RETURNING id', [owner, before]);
      return rows.length;
    },

    async count() {
      const { rows } = await query('SELECT COUNT(*)::int AS count FROM orders');
      return rows[0].count;
    }
  };

  const ledger = {
    async record({ owner, type, points, reason = null, orderId = null, balanceAfter }) {
      const timestamp = now();
      const id = idFactory();
      const { rows } = await query(
        `INSERT INTO loyalty_ledger (
           id, owner, type, points, reason, order_id, balance_after, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [id, owner, type, points, reason, orderId, balanceAfter, timestamp]
      );
      return mapLedgerRow(rows[0]);
    },

    async list(owner) {
      const { rows } = await query(
        'SELECT * FROM loyalty_ledger WHERE owner = $1 ORDER BY created_at DESC',
        [owner]
      );
      return rows.map(mapLedgerRow);
    },

    async removeOwner(owner) {
      const { rows } = await query('DELETE FROM loyalty_ledger WHERE owner = $1 RETURNING id', [owner]);
      return rows.length;
    },

    async count() {
      const { rows } = await query('SELECT COUNT(*)::int AS count FROM loyalty_ledger');
      return rows[0].count;
    }
  };

  const idempotency = {
    async begin(key, fingerprint, owner = null) {
      const timestamp = now();
      await query('DELETE FROM idempotency_keys WHERE created_at <= $1', [timestamp - IDEMPOTENCY_TTL_MS]);
      for (;;) {
        // The insert decides: of any number of simultaneous requests with this
        // key, in any number of instances, exactly one gets the row.
        const inserted = await query(
          `INSERT INTO idempotency_keys (key, fingerprint, created_at, owner) VALUES ($1, $2, $3, $4)
           ON CONFLICT (key) DO NOTHING RETURNING key`,
          [key, fingerprint, timestamp, owner]
        );
        if (inserted.rows.length > 0) return { state: 'new' };
        const { rows: [row] } = await query('SELECT * FROM idempotency_keys WHERE key = $1', [key]);
        if (row) {
          const entry = { fingerprint: row.fingerprint, createdAt: toNumber(row.created_at) };
          return row.status_code === null
            ? { state: 'in_progress', ...entry }
            : { state: 'done', ...entry, statusCode: row.status_code, body: row.body };
        }
        // Released between the two statements: try to claim it again.
      }
    },

    async complete(key, statusCode, body) {
      await query('UPDATE idempotency_keys SET status_code = $2, body = $3 WHERE key = $1', [key, statusCode, JSON.stringify(body)]);
    },

    async release(key) {
      await query('DELETE FROM idempotency_keys WHERE key = $1 AND status_code IS NULL', [key]);
    },

    async removeOwner(owner) {
      const { rows } = await query('DELETE FROM idempotency_keys WHERE owner = $1 RETURNING key', [owner]);
      return rows.length;
    }
  };

  // Matches isRunning() in src/utils/alertStore.js. $1 is the current time.
  const RUNNING = "data->>'active' <> 'false' AND (data->>'endsAt')::bigint > $1::bigint";

  const watches = {
    // The limits keep the sweep affordable. They are checked inside the insert, so
    // that only requests running at the same moment can pass one by a few.
    async create(input = {}) {
      const timestamp = now();
      const { id, owner, createdAt, ...data } = newWatch(input, { id: idFactory(), now: timestamp });
      await watches.removeEnded();
      const { rows } = await query(
        `INSERT INTO price_watches (id, owner, data, created_at)
         SELECT $2::text, $3::text, $4::jsonb, $1::bigint
         WHERE (SELECT COUNT(*) FROM price_watches WHERE owner = $3::text AND ${RUNNING}) < $5::int
           AND (SELECT COUNT(*) FROM price_watches WHERE ${RUNNING}) < $6::int
         RETURNING *`,
        [createdAt, id, owner, data, maxWatchesPerOwner, maxWatches]
      );
      if (rows.length > 0) return mapWatchRow(rows[0]);
      const running = (await watches.list(owner)).filter((watch) => isRunning(watch, timestamp));
      throw running.length >= maxWatchesPerOwner ? ownerFull(maxWatchesPerOwner) : storeFull();
    },

    async get(id) {
      const { rows } = await query('SELECT * FROM price_watches WHERE id = $1', [id]);
      return mapWatchRow(rows[0]);
    },

    async list(owner) {
      const { rows } = await query('SELECT * FROM price_watches WHERE owner = $1 ORDER BY created_at DESC', [owner]);
      return rows.map(mapWatchRow);
    },

    async activeWatches() {
      const { rows } = await query(`SELECT * FROM price_watches WHERE ${RUNNING}`, [now()]);
      return rows.map(mapWatchRow);
    },

    async removeEnded() {
      const { rows } = await query("DELETE FROM price_watches WHERE (data->>'endsAt')::bigint <= $1::bigint RETURNING id", [now() - KEEP_ENDED_MS]);
      return rows.length;
    },

    async update(id, patch = {}) {
      const { rows } = await query('UPDATE price_watches SET data = data || $2::jsonb WHERE id = $1 RETURNING *', [id, patch]);
      return mapWatchRow(rows[0]);
    },

    async remove(id, owner) {
      const { rows } = await query('DELETE FROM price_watches WHERE id = $1 AND owner = $2 RETURNING id', [id, owner]);
      return rows.length > 0;
    },

    async removeOwner(owner) {
      const { rows } = await query('DELETE FROM price_watches WHERE owner = $1 RETURNING id', [owner]);
      return rows.length;
    }
  };

  return { accounts, orders, ledger, idempotency, watches, transaction, migrate };
}
