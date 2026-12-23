import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { writeJsonlAtomic } from './jsonlFile.js';

export const IDEMPOTENCY_TTL_MS = 86400000;
const DEFAULT_MAX_ENTRIES = 10000;

// Deterministic, collision-resistant fingerprint of the four request facets.
// The parts are length-prefixed before hashing so that no combination of
// boundaries can collide (e.g. "a" + "bc" cannot alias "ab" + "c").
export function idempotencyKey(principal, method, path, clientKey) {
  const parts = [principal, method, path, clientKey];
  const joined = parts.map((part) => {
    const value = part == null ? '' : String(part);
    return `${value.length}:${value}`;
  }).join('|');
  return createHash('sha256').update(joined).digest('hex');
}

// Binds a key to the request it was first used for.
export function bodyFingerprint(body) {
  return createHash('sha256').update(JSON.stringify(body ?? null)).digest('hex');
}

// Remembers each keyed request from the moment it starts, so a duplicate finds
// it whether the first is still running or has finished:
//   begin(key, fingerprint, owner)
//                           -> { state: 'new' }          go ahead, it is yours
//                              { state: 'in_progress', fingerprint, createdAt }
//                              { state: 'done', fingerprint, statusCode, body }
//   complete(key, statusCode, body)   keep the answer for later duplicates
//   release(key)                      nothing happened; the key is free again
//   removeOwner(owner)                forget that caller's keys, whose answers hold their data
// This version is in memory with optional JSONL persistence, like OrderStore.
// src/data/postgresStores.js implements the same surface over Postgres, which is
// what makes it hold across several instances.
export class IdempotencyStore {
  constructor({ filePath = null, ttlMs = IDEMPOTENCY_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES, now = () => Date.now() } = {}) {
    this.filePath = filePath;
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.byKey = new Map(); // insertion order is age order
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
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const { key, ...entry } = JSON.parse(line);
        if (typeof key === 'string' && Number.isFinite(entry.createdAt)) this.byKey.set(key, entry);
      } catch {
        // A corrupt line loses one key, never the whole store.
      }
    }
  }

  begin(key, fingerprint, owner = null) {
    this.dropExpired();
    const existing = this.byKey.get(key);
    if (existing) {
      const { owner: ignoredOwner, ...entry } = existing;
      void ignoredOwner;
      return entry;
    }
    this.byKey.set(key, { state: 'in_progress', fingerprint, owner, createdAt: this.now() });
    if (this.byKey.size > this.maxEntries) this.evictOldest();
    this.persist();
    return { state: 'new' };
  }

  complete(key, statusCode, body) {
    const entry = this.byKey.get(key);
    if (!entry) return;
    this.byKey.set(key, { ...entry, state: 'done', statusCode, body });
    this.persist();
  }

  release(key) {
    if (this.byKey.get(key)?.state !== 'in_progress') return;
    this.byKey.delete(key);
    this.persist();
  }

  removeOwner(owner) {
    let removed = 0;
    for (const [key, entry] of this.byKey) {
      if (entry.owner === owner && this.byKey.delete(key)) removed += 1;
    }
    if (removed > 0) this.persist();
    return removed;
  }

  dropExpired() {
    const cutoff = this.now() - this.ttlMs;
    for (const [key, entry] of this.byKey) {
      if (entry.createdAt <= cutoff) this.byKey.delete(key);
    }
  }

  // Prefer dropping a finished request: forgetting a running one would let its
  // duplicate through.
  evictOldest() {
    let oldest = null;
    for (const [key, entry] of this.byKey) {
      if (entry.state === 'done') { oldest = key; break; }
      oldest ??= key;
    }
    this.byKey.delete(oldest);
  }

  persist() {
    if (!this.filePath || this.loadFailed) return;
    try {
      writeJsonlAtomic(this.filePath, [...this.byKey].map(([key, entry]) => ({ key, ...entry })));
      this.lastPersistError = null;
    } catch (err) {
      this.lastPersistError = err.message;
    }
  }
}
