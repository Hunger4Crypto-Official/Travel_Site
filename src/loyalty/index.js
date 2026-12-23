import { LoyaltyLedger } from './loyaltyLedger.js';
import { LoyaltyService } from './loyaltyService.js';

// Assemble the loyalty service: a ledger for transaction history plus the shared
// AccountStore that holds each member's running balance. `ledger` and
// `transaction` come from createStorage(); without them the history is in
// memory. Returns null when loyalty is disabled or accounts are not available.
export function createLoyaltyService(config, accountStore, { ledger = new LoyaltyLedger(), transaction = null } = {}) {
  if (!config.loyaltyEnabled || !accountStore) return null;
  return new LoyaltyService({ ledger, accountStore, transaction });
}
