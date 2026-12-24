// Visitors who are not signed in may use this share of a day's allowance. The
// rest stays for members and API keys, however many visitors there are.
const VISITOR_SHARE = 3 / 4;

// Counts searches per provider and UTC day, so that a burst of traffic cannot run
// a metered API past what the operator is willing to spend, and nobody can use up
// the allowance for everybody else. Counts live in this process: they restart
// with it, and each instance has its own.
//
// A caller is { clients, visitor }. `clients` are the keys that a search counts
// for, for example a member and their network address: each has its own small part
// of the day, so new accounts do not give one address more. Without a caller (the
// alert sweep) only the total counts.
export class ProviderBudget {
  constructor({ limitPerDay = 0, clientPercent = 100, now = () => Date.now() } = {}) {
    this.limitPerDay = limitPerDay; // 0 means no limit
    this.limitPerClient = Math.max(1, Math.floor((limitPerDay * clientPercent) / 100));
    this.now = now;
    this.day = null;
    this.used = new Map();
  }

  // Whether this caller may still search this provider today.
  allows(name, { clients = [], visitor = false } = {}) {
    if (this.limitPerDay === 0) return true;
    return this.usedToday(name) < this.limitPerDay * (visitor ? VISITOR_SHARE : 1)
      && clients.every((client) => this.usedToday(name, client) < this.limitPerClient);
  }

  // Takes one search from today's allowance, or returns false when it is spent.
  take(name, caller = {}) {
    if (this.limitPerDay === 0) return true;
    if (!this.allows(name, caller)) return false;
    // Only granted searches add an entry, so the daily limit bounds the map too.
    for (const client of ['', ...(caller.clients ?? [])]) {
      this.used.set(countKey(name, client), this.usedToday(name, client) + 1);
    }
    return true;
  }

  // Background work may use the first half of a day's allowance only, so that it
  // never leaves members without search.
  allowsBackground(name) {
    return this.limitPerDay === 0 || this.usedToday(name) < this.limitPerDay / 2;
  }

  // Searches by one client, or by everybody.
  usedToday(name, client = '') {
    const day = Math.floor(this.now() / 86400000);
    if (day !== this.day) {
      this.day = day;
      this.used.clear();
    }
    return this.used.get(countKey(name, client)) || 0;
  }
}

function countKey(name, client) {
  return `${name} ${client}`;
}
