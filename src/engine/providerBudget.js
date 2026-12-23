// Counts searches per provider and UTC day, so that a burst of traffic cannot run
// a metered API past what the operator is willing to spend. Counts live in this
// process: they restart with it, and each instance has its own.
export class ProviderBudget {
  constructor({ limitPerDay = 0, now = () => Date.now() } = {}) {
    this.limitPerDay = limitPerDay; // 0 means no limit
    this.now = now;
    this.day = null;
    this.used = new Map();
  }

  // Takes one search from today's allowance, or returns false when it is spent.
  take(name) {
    if (this.limitPerDay === 0) return true;
    const used = this.usedToday(name);
    if (used >= this.limitPerDay) return false;
    this.used.set(name, used + 1);
    return true;
  }

  // Background work may use the first half of a day's allowance only, so that it
  // never leaves members without search.
  allowsBackground(name) {
    return this.limitPerDay === 0 || this.usedToday(name) < this.limitPerDay / 2;
  }

  usedToday(name) {
    const day = Math.floor(this.now() / 86400000);
    if (day !== this.day) {
      this.day = day;
      this.used.clear();
    }
    return this.used.get(name) || 0;
  }
}
