-- Deletes one member the way the app does (src/accounts/memberData.js), for use
-- after restoring a backup from before they deleted their account. Real bookings
-- stay as a bare record without the people. docs/deployment.md section 5 says how
-- to run it:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v member=<member id> -f scripts/deleteMember.sql
BEGIN;

UPDATE orders
   SET owner = 'deleted-member',
       data = data || '{"owner": "deleted-member", "passengers": [], "contact": null}'::jsonb,
       updated_at = (EXTRACT(EPOCH FROM now()) * 1000)::bigint
 WHERE owner = 'user:' || :'member' AND data->>'live' = 'true';
DELETE FROM orders WHERE owner = 'user:' || :'member';
DELETE FROM loyalty_ledger WHERE owner = :'member';
DELETE FROM idempotency_keys WHERE owner = 'user:' || :'member';
DELETE FROM price_watches WHERE owner = 'user:' || :'member';
DELETE FROM accounts WHERE id = :'member';

COMMIT;
