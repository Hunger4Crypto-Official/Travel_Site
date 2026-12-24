import { accessSync, constants, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { AccountStore } from '../accounts/accountStore.js';
import { OrderStore } from '../booking/orderStore.js';
import { LoyaltyLedger } from '../loyalty/loyaltyLedger.js';
import { AlertStore } from '../utils/alertStore.js';
import { IdempotencyStore } from '../utils/idempotencyStore.js';
import { createPostgresStores } from './postgresStores.js';

// Builds the stores for members, orders, points, and price watches: Postgres when
// DATABASE_URL is set, otherwise in memory with optional JSONL files. Both kinds return the
// same shape:
//   kind                  'postgres' | 'file' | 'memory'
//   accounts, orders, ledger, idempotency, watches
//   transaction(fn)       runs fn() with those stores, as one unit
//   check()               { ok, error? }: can this storage keep a write now?
//   close()
// Throws when the configured storage cannot be used, so the server never starts
// on storage that would lose what it is given.
export async function createStorage(config, { logger = null } = {}) {
  return config.databaseUrl ? postgresStorage(config, logger) : localStorage(config);
}

async function postgresStorage(config, logger) {
  // Loaded on demand so a run without a database does not need the driver.
  const { createPostgresClient } = await import('./postgresClient.js');
  const client = createPostgresClient({ connectionString: config.databaseUrl, logger });
  const stores = createPostgresStores({ ...client, maxWatches: config.alertsMaxEntries, maxWatchesPerOwner: config.alertsMaxPerOwner });
  try {
    const applied = await stores.migrate();
    if (applied.length > 0) logger?.info('Database migrations applied', { applied });
  } catch (err) {
    await client.close();
    throw new Error(`The database could not be prepared: ${err.message || err.code}`, { cause: err });
  }
  try {
    await checkIgnoredFiles(config, stores, logger);
  } catch (err) {
    await client.close();
    throw err;
  }
  return {
    kind: 'postgres',
    accounts: stores.accounts,
    orders: stores.orders,
    ledger: stores.ledger,
    idempotency: stores.idempotency,
    watches: stores.watches,
    transaction: stores.transaction,
    async check() {
      try {
        await client.query('SELECT 1');
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err.message || err.code };
      }
    },
    close: client.close
  };
}

// The store files are not read next to a database, and what they hold is not
// copied into it. A database without members next to files with records is a move
// that nobody finished: starting would look as if every account had been deleted.
async function checkIgnoredFiles(config, stores, logger) {
  const files = [
    ['ACCOUNTS_FILE', config.accountsFile],
    ['ORDERS_FILE', config.ordersFile],
    ['LOYALTY_FILE', config.loyaltyFile],
    ['ALERTS_FILE', config.alertsFile],
    ['IDEMPOTENCY_FILE', config.idempotencyFile]
  ].filter(([, path]) => path);
  if (files.length === 0) return;
  // The answers in IDEMPOTENCY_FILE are only good for a day.
  const filled = files.filter(([name, path]) => name !== 'IDEMPOTENCY_FILE' && statSync(path, { throwIfNoEntry: false })?.size > 0).map(([name]) => name);
  if (filled.length > 0 && await stores.accounts.count() === 0) {
    throw new Error(`DATABASE_URL points at a database without members, but there are records in ${filled.join(', ')}. `
      + 'They are not copied over. Unset DATABASE_URL to keep using them, or unset the file settings to start with the empty database; see docs/deployment.md');
  }
  logger?.warn('These settings are ignored because DATABASE_URL is set', { settings: files.map(([name]) => name) });
}

function localStorage(config) {
  const accounts = new AccountStore({ filePath: config.accountsFile, maxEntries: config.accountsMaxEntries });
  const orders = new OrderStore({ filePath: config.ordersFile, maxEntries: config.ordersMaxEntries });
  const ledger = new LoyaltyLedger({ filePath: config.loyaltyFile, maxEntries: config.loyaltyMaxEntries });
  const idempotency = new IdempotencyStore({ filePath: config.idempotencyFile });
  const watches = new AlertStore({ filePath: config.alertsFile, maxEntries: config.alertsMaxEntries, maxPerOwner: config.alertsMaxPerOwner });
  const stores = { accounts, orders, ledger, idempotency, watches };
  const failure = () => Object.values(stores).find((store) => store.lastPersistError)?.lastPersistError ?? null;

  // An unreadable file, a read-only path, or a missing directory should stop the
  // start, not surface as lost bookings later.
  const unusable = failure() ?? unwritableDirectory(Object.values(stores));
  if (unusable) throw new Error(`A storage file could not be used: ${unusable}`);

  return {
    kind: config.accountsFile || config.ordersFile || config.loyaltyFile ? 'file' : 'memory',
    ...stores,
    transaction: (fn) => fn(stores),
    async check() {
      const error = failure();
      return error ? { ok: false, error } : { ok: true };
    },
    async close() {}
  };
}

function unwritableDirectory(stores) {
  try {
    for (const { filePath } of stores) if (filePath) accessSync(dirname(filePath), constants.W_OK);
    return null;
  } catch (err) {
    return err.message;
  }
}
