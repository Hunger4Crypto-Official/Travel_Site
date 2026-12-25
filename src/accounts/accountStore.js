import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { writeJsonlAtomic } from '../utils/jsonlFile.js';

const DEFAULT_MAX_ENTRIES = 100000;

// Owner of user records. In-memory Map keyed by id, with a secondary email
// index that enforces the unique-email constraint and powers login lookups.
// JSONL persistence mirrors AlertStore: best-effort, records lastPersistError,
// and never throws on a failed write. src/data/postgresStores.js implements the
// same method surface over Postgres; callers await every method so either works.
export class AccountStore {
  constructor({ filePath = null, maxEntries = DEFAULT_MAX_ENTRIES, now = () => Date.now(), idFactory = randomUUID } = {}) {
    this.filePath = filePath;
    this.maxEntries = maxEntries;
    this.now = now;
    this.idFactory = idFactory;
    this.byId = new Map();
    this.byEmail = new Map();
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
      // An unreadable path (wrong permissions, a directory) must not crash
      // startup; boot with an empty store and record why.
      this.lastPersistError = err.message;
      this.loadFailed = true;
      return;
    }
    const lines = raw.split('\n');
    const loaded = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const user = JSON.parse(line);
        if (user && typeof user.id === 'string' && typeof user.email === 'string') loaded.push(user);
      } catch {
        // A corrupt line loses one user, never the whole store.
      }
    }
    loaded.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const kept = loaded.length > this.maxEntries ? loaded.slice(-this.maxEntries) : loaded;
    for (const user of kept) {
      this.byId.set(user.id, user);
      this.byEmail.set(user.email, user.id);
    }
  }

  create({ email, passwordHash, tier = 'free', role = 'member' }) {
    if (this.byEmail.has(email)) {
      throw conflict('An account with that email already exists');
    }
    const timestamp = this.now();
    const user = {
      id: this.idFactory(),
      email,
      passwordHash,
      tier,
      role,
      loyaltyPoints: 0,
      tokenGeneration: 0,
      stripeCustomerId: null,
      subscriptionId: null,
      subscriptionStatus: null,
      subscriptionTier: null,
      subscriptionPeriodEnd: null,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    this.byId.set(user.id, user);
    this.byEmail.set(email, user.id);
    this.persist();
    return user;
  }

  get(id) {
    return this.byId.get(id) || null;
  }

  findByEmail(email) {
    const id = this.byEmail.get(email);
    return id ? this.byId.get(id) || null : null;
  }

  findBySubscription(subscriptionId) {
    for (const user of this.byId.values()) {
      if (user.subscriptionId === subscriptionId) return user;
    }
    return null;
  }

  // Add points or, with a negative delta, claw them back. The result can be below
  // zero: points that were already spent are still owed.
  addPoints(id, delta) {
    const user = this.byId.get(id);
    return user ? this.update(id, { loyaltyPoints: (user.loyaltyPoints ?? 0) + delta }) : null;
  }

  // For when redemption opens (docs/going-live.md); nothing calls it yet.
  // Deduct points only when the balance covers them; null when it does not.
  spendPoints(id, points) {
    const user = this.byId.get(id);
    const balance = user?.loyaltyPoints ?? 0;
    return user && balance >= points ? this.update(id, { loyaltyPoints: balance - points }) : null;
  }

  update(id, patch = {}) {
    const user = this.byId.get(id);
    if (!user) return null;
    // email and id are index keys; keep them immutable to avoid index drift.
    const { email, id: ignoredId, ...safe } = patch;
    void email;
    void ignoredId;
    const updated = { ...user, ...safe, updatedAt: this.now() };
    this.byId.set(id, updated);
    this.persist();
    return updated;
  }

  remove(id) {
    const user = this.byId.get(id);
    if (!user) return false;
    this.byId.delete(id);
    this.byEmail.delete(user.email);
    this.persist();
    return true;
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
      // Persistence is best-effort; a full disk must never break a mutation.
      this.lastPersistError = err.message;
    }
  }
}

function conflict(message) {
  const err = new Error(message);
  err.statusCode = 409;
  return err;
}
