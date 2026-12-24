import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { writeJsonlAtomic } from './jsonlFile.js';

export const DEFAULT_MAX_ENTRIES = 10000;
export const DEFAULT_MAX_PER_OWNER = 25;
const DAY_MS = 86400000;
// How long a watch for a search without a date runs.
const UNDATED_WATCH_MS = 90 * DAY_MS;
// How long an ended watch stays in its owner's list.
export const KEEP_ENDED_MS = 28 * DAY_MS;
const VALID_TYPES = new Set(['flights', 'hotels', 'cars']);

// Persistent, owner-scoped store of "watches". A watch is a saved search;
// when it carries a finite threshold it is a price alert the background sweep
// can trigger. Every watch has an end (endsAt). An ended one stays visible for a
// few weeks, no longer counts towards the limits, and is then deleted by
// removeEnded(). In-memory by default; pass filePath for zero-dependency JSONL
// persistence. Persistence is best-effort: a failing write records
// this.lastPersistError but never breaks the in-memory mutation. With
// DATABASE_URL, the store of the same shape in src/data/postgresStores.js is
// used instead.
export class AlertStore {
  constructor({ filePath = null, maxEntries = DEFAULT_MAX_ENTRIES, maxPerOwner = DEFAULT_MAX_PER_OWNER, now = () => Date.now(), idFactory = randomUUID } = {}) {
    this.filePath = filePath;
    this.maxEntries = maxEntries;
    this.maxPerOwner = maxPerOwner;
    this.now = now;
    this.idFactory = idFactory;
    this.watches = new Map();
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
        const watch = JSON.parse(line);
        // Watches saved without an account, by an earlier version, have no owner
        // who could see or delete them.
        if (watch && typeof watch.id === 'string' && watch.owner !== 'anonymous') {
          // Saved by a version that let watches run forever.
          loaded.push({ ...watch, endsAt: watch.endsAt ?? watchEnd(watch.query, this.now()) });
        }
      } catch {
        // A corrupt line loses one watch, never the whole store.
      }
    }
    loaded.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    for (const watch of loaded) this.watches.set(watch.id, watch);
  }

  create(input = {}) {
    const watch = newWatch(input, { id: this.idFactory(), now: this.now() });
    this.removeEnded();
    const running = this.activeWatches();
    // A full store turns new watches away. It never removes one to make room,
    // because that one belongs to somebody else.
    if (running.filter(({ owner }) => owner === watch.owner).length >= this.maxPerOwner) throw ownerFull(this.maxPerOwner);
    if (running.length >= this.maxEntries) throw storeFull();
    this.watches.set(watch.id, watch);
    this.persist();
    return watch;
  }

  get(id) {
    return this.watches.get(id) || null;
  }

  list(owner) {
    return [...this.watches.values()]
      .filter((watch) => watch.owner === owner)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  remove(id, owner) {
    const watch = this.watches.get(id);
    if (!watch || watch.owner !== owner) return false;
    this.watches.delete(id);
    this.persist();
    return true;
  }

  removeOwner(owner) {
    const watches = this.list(owner);
    for (const watch of watches) this.watches.delete(watch.id);
    if (watches.length > 0) this.persist();
    return watches.length;
  }

  update(id, patch = {}) {
    const watch = this.watches.get(id);
    if (!watch) return null;
    const updated = { ...watch, ...patch };
    this.watches.set(id, updated);
    this.persist();
    return updated;
  }

  activeWatches() {
    return [...this.watches.values()].filter((watch) => isRunning(watch, this.now()));
  }

  // Deletes the watches that ended weeks ago.
  removeEnded() {
    const ended = [...this.watches.values()].filter((watch) => watch.endsAt <= this.now() - KEEP_ENDED_MS);
    for (const watch of ended) this.watches.delete(watch.id);
    if (ended.length > 0) this.persist();
    return ended.length;
  }

  persist() {
    // A file that exists but could not be read at startup is never replaced: it
    // still holds the real records and this store does not.
    if (!this.filePath || this.loadFailed) return;
    try {
      writeJsonlAtomic(this.filePath, [...this.watches.values()], { flush: false });
      this.lastPersistError = null;
    } catch (err) {
      // Persistence is best-effort; a full disk must never break a mutation.
      this.lastPersistError = err.message;
    }
  }
}

export function isRunning(watch, now) {
  return watch.active !== false && watch.endsAt > now;
}

// When a watch is over: after the day of travel, from when on its search is
// refused, or after a fixed time when the search names no day.
function watchEnd(query, now) {
  const travelDay = Date.parse(query?.date ?? query?.checkin);
  return Number.isNaN(travelDay) ? now + UNDATED_WATCH_MS : travelDay + DAY_MS;
}

// A complete new watch from what the caller sent, or a 400.
export function newWatch(input, { id, now }) {
  const type = input.type;
  if (!VALID_TYPES.has(type)) {
    throw httpError(400, `type must be one of flights, hotels, cars (got ${JSON.stringify(type)})`);
  }
  let threshold = null;
  if (input.threshold !== undefined && input.threshold !== null) {
    if (!Number.isFinite(input.threshold) || input.threshold < 0) {
      throw httpError(400, 'threshold must be a finite non-negative number');
    }
    threshold = input.threshold;
  }
  const query = input.query && typeof input.query === 'object' ? input.query : {};
  return {
    id,
    owner: typeof input.owner === 'string' ? input.owner : 'anonymous',
    type,
    query,
    key: typeof input.key === 'string' ? input.key : null,
    threshold,
    currency: typeof input.currency === 'string' ? input.currency : null,
    notifyUrl: typeof input.notifyUrl === 'string' ? input.notifyUrl : null,
    pushEndpoint: typeof input.pushEndpoint === 'string' ? input.pushEndpoint : null,
    createdAt: now,
    endsAt: watchEnd(query, now),
    active: true,
    lastPrice: null,
    lastPriceAt: null,
    triggered: false,
    lastTriggeredAt: null,
    lastCheckedAt: null
  };
}

export function ownerFull(maxPerOwner) {
  return httpError(409, `You can keep up to ${maxPerOwner} watches. Remove one to add another.`);
}

export function storeFull() {
  return Object.assign(httpError(503, 'No more watches can be saved right now. Please try again later.'), { expose: true });
}

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}
