import pg from 'pg';

const CONNECT_TIMEOUT_MS = 5000;
const STATEMENT_TIMEOUT_MS = 15000;

// Owns the connection pool and exposes the two calls postgresStores.js needs:
// `query` for a single statement on any connection, and `connect` to hold one
// connection for a transaction.
export function createPostgresClient({ connectionString, logger = null }) {
  const pool = new pg.Pool({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS
  });
  // An idle connection dropped by the server is reported here. With no listener
  // Node treats it as an uncaught error and exits; the pool replaces it anyway.
  pool.on('error', (err) => logger?.warn('Database connection lost', { error: err.message }));

  return {
    query: (sql, params) => pool.query(sql, params),
    async connect() {
      const client = await pool.connect();
      const onError = (err) => logger?.warn('Database connection lost', { error: err.message });
      client.on('error', onError);
      return {
        query: (sql, params) => client.query(sql, params),
        release(err) {
          client.off('error', onError);
          client.release(err);
        }
      };
    },
    close: () => pool.end()
  };
}
