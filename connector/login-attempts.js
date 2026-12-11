'use strict';
const { performance } = require('node:perf_hooks');

// A bounded fixed-window limiter. Full capacity fails closed: rotating addresses
// cannot evict a blocked address and bypass its limit. Expiry is checked on access.
class LoginAttempts {
  #entries = new Map();
  constructor({ maxEntries = 1024, maxAttempts = 15, windowMs = 600000,
    now = () => performance.now() } = {}) {
    this.maxEntries = maxEntries;
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    this.now = now;
  }
  allow(address) {
    const now = this.now();
    // Insertion order is also expiry order; retries never extend the window.
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt > now) break;
      this.#entries.delete(key);
    }
    let entry = this.#entries.get(address);
    if (!entry) {
      if (this.#entries.size >= this.maxEntries) return false;
      entry = { expiresAt: now + this.windowMs, count: 0 };
      this.#entries.set(address, entry);
    }
    if (entry.count >= this.maxAttempts) return false;
    entry.count++;
    return true;
  }
  delete(address) { this.#entries.delete(address); }
  get size() { return this.#entries.size; }
}
module.exports = { LoginAttempts };
