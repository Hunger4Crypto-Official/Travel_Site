import { CurrencyConverter } from '../utils/currency.js';
import { LoyaltyLedger } from './loyaltyLedger.js';
import { LoyaltyService } from './loyaltyService.js';

// Assemble the loyalty service: a ledger for transaction history plus the shared
// AccountStore that holds each member's running balance. `ledger` and
// `transaction` come from createStorage(); without them the history is in
// memory. `converter` values trips priced in other currencies; the default asks
// for exchange rates only when such a trip is booked. Returns null when loyalty is disabled or accounts are not available.
export function createLoyaltyService(config, accountStore, { ledger = new LoyaltyLedger(), transaction = null, converter = new CurrencyConverter({ timeoutMs: config.providerTimeoutMs, ttlMs: config.currencyTtlMs }) } = {}) {
  if (!config.loyaltyEnabled || !accountStore) return null;
  return new LoyaltyService({ ledger, accountStore, transaction, converter });
}
