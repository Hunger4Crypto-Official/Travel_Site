// Real Postgres for the tests that need one. Set TEST_DATABASE_URL to run them;
// CI always does. Every caller gets its own schema, so test files can share one
// database and run at the same time.
import { randomBytes } from 'node:crypto';
import pg from 'pg';

export const databaseUrl = process.env.TEST_DATABASE_URL || null;
export const skipWithoutDatabase = databaseUrl ? false : 'TEST_DATABASE_URL is not set';

export async function createScratchDatabase() {
  const schema = `test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  url.searchParams.set('application_name', schema);
  return {
    url: url.toString(),
    query: (sql, params) => admin.query(sql.replaceAll('$schema', schema), params),
    async drop() {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  };
}
