import { accessSync, constants } from 'node:fs';
import { dirname } from 'node:path';
import { AccountStore } from '../accounts/accountStore.js';
import { OrderStore } from '../booking/orderStore.js';
import { LoyaltyLedger } from '../loyalty/loyaltyLedger.js';
import { IdempotencyStore } from '../utils/idempotencyStore.js';
import { createPostgresStores } from './postgresStores.js';

// Builds the stores for members, orders, and points: Postgres when DATABASE_URL
// is set, otherwise in memory with optional JSONL files. Both kinds return the
// same shape:
//   kind                  'postgres' | 'file' | 'memory'
//   accounts, orders, ledger, idempotency
//   transaction(fn)       runs fn({ accounts, orders, ledger }) as one unit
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
  const stores = createPostgresStores(client);
  try {
    const applied = await stores.migrate();
    if (applied.length > 0) logger?.info('Database migrations applied', { applied });
  } catch (err) {
    await client.close();
    throw new Error(`The database could not be prepared: ${err.message || err.code}`, { cause: err });
  }
  return {
    kind: 'postgres',
    accounts: stores.accounts,
    orders: stores.orders,
    ledger: stores.ledger,
    idempotency: stores.idempotency,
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

function localStorage(config) {
  const accounts = new AccountStore({ filePath: config.accountsFile, maxEntries: config.accountsMaxEntries });
  const orders = new OrderStore({ filePath: config.ordersFile, maxEntries: config.ordersMaxEntries });
  const ledger = new LoyaltyLedger({ filePath: config.loyaltyFile, maxEntries: config.loyaltyMaxEntries });
  const idempotency = new IdempotencyStore({ filePath: config.idempotencyFile });
  const stores = { accounts, orders, ledger, idempotency };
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
