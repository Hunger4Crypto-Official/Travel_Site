// Ordered schema changes for the Postgres store. Each entry runs once per
// database and is recorded in schema_migrations (see postgresStores.migrate).
// Never edit an entry that has shipped: append a new one, and keep it backward
// compatible with the previous release so a rollback still works.

export const MIGRATIONS = [
  {
    // IF NOT EXISTS because this schema predates the migration table, so a
    // database created by an earlier version already has these objects.
    id: '001_accounts_orders_loyalty',
    sql: `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  password_hash TEXT,
  tier TEXT,
  role TEXT,
  loyalty_points INTEGER NOT NULL DEFAULT 0,
  token_generation INTEGER NOT NULL DEFAULT 0,
  stripe_customer_id TEXT,
  subscription_id TEXT,
  subscription_status TEXT,
  subscription_tier TEXT,
  subscription_period_end BIGINT,
  created_at BIGINT,
  updated_at BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS accounts_email_key ON accounts (email);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  owner TEXT,
  type TEXT,
  status TEXT,
  data JSONB,
  created_at BIGINT,
  updated_at BIGINT
);

CREATE INDEX IF NOT EXISTS orders_owner_idx ON orders (owner);

CREATE TABLE IF NOT EXISTS loyalty_ledger (
  id TEXT PRIMARY KEY,
  owner TEXT,
  type TEXT,
  points INTEGER,
  reason TEXT,
  order_id TEXT,
  balance_after INTEGER,
  created_at BIGINT
);

CREATE INDEX IF NOT EXISTS loyalty_ledger_owner_idx ON loyalty_ledger (owner);
`
  },
  {
    // Billing webhooks identify a member only by subscription id.
    id: '002_accounts_subscription_index',
    sql: 'CREATE INDEX IF NOT EXISTS accounts_subscription_idx ON accounts (subscription_id) WHERE subscription_id IS NOT NULL;'
  },
  {
    // status_code stays null while the first request with a key is running.
    // Rows are deleted a day after they are created.
    id: '003_idempotency_keys',
    sql: `
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  status_code INTEGER,
  body JSONB,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idempotency_keys_created_idx ON idempotency_keys (created_at);
`
  },
  {
    // The stored answers hold names and contact details, so a member who deletes
    // their account must be able to take them along.
    id: '004_idempotency_owner',
    sql: 'ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS owner TEXT;'
  },
  {
    // Watches were kept in a file of one instance, or lost on restart without it.
    id: '005_price_watches',
    sql: `
CREATE TABLE IF NOT EXISTS price_watches (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  data JSONB NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS price_watches_owner_idx ON price_watches (owner);
CREATE INDEX IF NOT EXISTS price_watches_ends_idx ON price_watches (((data->>'endsAt')::bigint));
`
  }
];
