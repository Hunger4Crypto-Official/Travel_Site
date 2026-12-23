export class BaseProvider {
  constructor({ name, enabled = true, apiKey = null, affiliateId = null, timeoutMs = 8000 } = {}) {
    this.name = name;
    this.enabled = enabled;
    this.apiKey = apiKey;
    this.affiliateId = affiliateId;
    this.timeoutMs = timeoutMs;
  }

  get ready() {
    return this.enabled;
  }

  // True when calls count against a paid or limited allowance.
  get metered() {
    return Boolean(this.apiKey);
  }

  supports() {
    return false;
  }

  async search() {
    return [];
  }

  status() {
    return {
      provider: this.name,
      enabled: this.enabled,
      ready: this.ready,
      supports: []
    };
  }
}
