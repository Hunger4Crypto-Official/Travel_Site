import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { writeJsonlAtomic } from '../utils/jsonlFile.js';

const DEFAULT_MAX_ENTRIES = 50000;

// Owner-scoped store of booking orders. In-memory Map keyed by id, best-effort
// JSONL persistence identical in spirit to AccountStore/AlertStore: a failed
// write records lastPersistError but never breaks the in-memory mutation, and
// an unreadable file boots an empty store instead of crashing.
// src/data/postgresStores.js implements the same method surface over Postgres.
export class OrderStore {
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
        const order = JSON.parse(line);
        if (order && typeof order.id === 'string') loaded.push(order);
      } catch {
        // A corrupt line loses one order, never the whole store.
      }
    }
    loaded.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const kept = loaded.length > this.maxEntries ? loaded.slice(-this.maxEntries) : loaded;
    for (const order of kept) this.byId.set(order.id, order);
  }

  create(order) {
    const timestamp = this.now();
    const record = { ...order, id: this.idFactory(), createdAt: timestamp, updatedAt: timestamp };
    this.byId.set(record.id, record);
    if (this.byId.size > this.maxEntries) this.evictOldest();
    this.persist();
    return record;
  }

  get(id) {
    return this.byId.get(id) || null;
  }

  list(owner) {
    return [...this.byId.values()]
      .filter((order) => order.owner === owner)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  // With ifStatus, the update applies only while the order is still in that
  // status, so of two overlapping changes exactly one takes effect.
  update(id, patch = {}, { ifStatus = null } = {}) {
    const order = this.byId.get(id);
    if (!order || (ifStatus !== null && order.status !== ifStatus)) return null;
    const { id: ignoredId, createdAt: ignoredCreatedAt, ...safe } = patch;
    void ignoredId;
    void ignoredCreatedAt;
    const updated = { ...order, ...safe, updatedAt: this.now() };
    this.byId.set(id, updated);
    this.persist();
    return updated;
  }

  remove(id) {
    if (!this.byId.delete(id)) return false;
    this.persist();
    return true;
  }

  // Keeps the booking but not the people: used when its member deletes their account.
  detach(id, owner) {
    return this.update(id, { owner, passengers: [], contact: null });
  }

  removeOlderThan(owner, before) {
    const old = this.list(owner).filter((order) => order.createdAt < before);
    for (const order of old) this.byId.delete(order.id);
    if (old.length > 0) this.persist();
    return old.length;
  }

  evictOldest() {
    let oldestId = null;
    let oldestAt = Infinity;
    for (const order of this.byId.values()) {
      if (order.createdAt < oldestAt) {
        oldestAt = order.createdAt;
        oldestId = order.id;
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
