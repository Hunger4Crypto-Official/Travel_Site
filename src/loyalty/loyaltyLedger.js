import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { writeJsonlAtomic } from '../utils/jsonlFile.js';

const DEFAULT_MAX_ENTRIES = 100000;

// Owner-scoped append-only ledger of loyalty point transactions. In-memory Map
// keyed by id, best-effort JSONL persistence identical in spirit to OrderStore:
// a failed write records lastPersistError but never breaks the in-memory
// mutation, and an unreadable file boots an empty ledger instead of crashing.
// src/data/postgresStores.js implements the same method surface over Postgres.
export class LoyaltyLedger {
  constructor({ filePath = null, maxEntries = DEFAULT_MAX_ENTRIES, now = () => Date.now(), idFactory = randomUUID } = {}) {
    this.filePath = filePath;
    this.maxEntries = maxEntries;
    this.now = now;
    this.idFactory = idFactory;
    this.byId = new Map();
    this.lastPersistError = null;
    this.loadFailed = false;
    this.load();
  }

  load() {
    if (!this.filePath || !existsSync(this.filePath)) return;
    let raw;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (err) {
      this.lastPersistError = err.message;
      this.loadFailed = true;
      return;
    }
    const loaded = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const txn = JSON.parse(line);
        if (txn && typeof txn.id === 'string') loaded.push(txn);
      } catch {
        // A corrupt line loses one transaction, never the whole ledger.
      }
    }
    loaded.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const kept = loaded.length > this.maxEntries ? loaded.slice(-this.maxEntries) : loaded;
    for (const txn of kept) this.byId.set(txn.id, txn);
  }

  record({ owner, type, points, reason = null, orderId = null, balanceAfter }) {
    const txn = { id: this.idFactory(), owner, type, points, reason, orderId, balanceAfter, createdAt: this.now() };
    this.byId.set(txn.id, txn);
    if (this.byId.size > this.maxEntries) this.evictOldest();
    this.persist();
    return txn;
  }

  list(owner) {
    return [...this.byId.values()]
      .filter((txn) => txn.owner === owner)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  removeOwner(owner) {
    const entries = this.list(owner);
    for (const txn of entries) this.byId.delete(txn.id);
    if (entries.length > 0) this.persist();
    return entries.length;
  }

  evictOldest() {
    let oldestId = null;
    let oldestAt = Infinity;
    for (const txn of this.byId.values()) {
      if (txn.createdAt < oldestAt) {
        oldestAt = txn.createdAt;
        oldestId = txn.id;
      }
    }
    this.byId.delete(oldestId);
  }

  count() {
    return this.byId.size;
  }

  persist() {
    // A file that exists but could not be read at startup is never replaced: it
    // still holds the real records and this store does not.
    if (!this.filePath || this.loadFailed) return;
    try {
      writeJsonlAtomic(this.filePath, [...this.byId.values()]);
      this.lastPersistError = null;
    } catch (err) {
      this.lastPersistError = err.message;
    }
  }
}
