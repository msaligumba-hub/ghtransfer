'use strict';
// Keeps each Google account under Google Drive's upload cap (750 GB in 24 hours; this app stops at 740 GB).
// Counts what this app uploaded in the last 24 hours, and pauses before the cap is hit.
// If Google says the cap was reached anyway (for example other uploads that day), it waits and tries again every hour.

const GiB = 1024 ** 3;
const DAY = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;

class UploadBudget {
  constructor({ limitBytes = 740 * 1000 ** 3, windowMs = DAY, probeMs = HOUR, load, save, now } = {}) {
    this.limit = limitBytes;
    this.window = windowMs;
    this.probe = probeMs;
    this.now = now || Date.now;
    this._save = save || (() => {});
    const d = (load && load()) || {};
    this.entries = Array.isArray(d.entries) ? d.entries : []; // [time, bytes], one per 10 minutes
    this.blockedUntil = d.blockedUntil || 0;
    this.reserved = 0;
  }

  prune() {
    const cut = this.now() - this.window;
    this.entries = this.entries.filter((e) => e[0] > cut);
  }

  used() { this.prune(); return this.entries.reduce((a, e) => a + e[1], 0); }
  remaining() { return Math.max(0, this.limit - this.used() - this.reserved); }

  persist() { this._save({ entries: this.entries, blockedUntil: this.blockedUntil }); }

  // How long to wait before uploading `bytes` more. 0 = go ahead.
  waitMs(bytes) {
    const now = this.now();
    if (this.blockedUntil > now) return this.blockedUntil - now;
    const used = this.used() + this.reserved;
    if (used === 0 || used + bytes <= this.limit) return 0;
    // Wait until enough of the oldest uploads are more than 24 hours old.
    let freed = 0;
    const need = used + bytes - this.limit;
    for (const [t, b] of this.entries) {
      freed += b;
      if (freed >= need) return Math.max(1000, t + this.window - now + 1000);
    }
    return this.window; // too big for one day's budget; try after a full day
  }

  // Holds back room for an upload that is about to start. use(n) moves n bytes from held to counted.
  reserve(bytes) {
    let left = bytes;
    this.reserved += left;
    return {
      use: (n) => { const m = Math.min(n, left); left -= m; this.reserved -= m; this.record(n); },
      release: () => { this.reserved -= left; left = 0; },
    };
  }

  record(bytes) {
    if (!bytes) return;
    const now = this.now();
    const last = this.entries[this.entries.length - 1];
    if (last && now - last[0] < 10 * 60 * 1000) last[1] += bytes;
    else this.entries.push([now, bytes]);
    this._dirty = true;
    if (now - (this._savedAt || 0) > 5000) { this._savedAt = now; this._dirty = false; this.persist(); }
  }

  // Google said the cap was reached: wait an hour, then try again.
  hitLimit() {
    this.blockedUntil = this.now() + this.probe;
    this.persist();
  }

  flush() { if (this._dirty) { this._dirty = false; this.persist(); } }

  clearBlock() { if (this.blockedUntil) { this.blockedUntil = 0; this.persist(); } }
}

module.exports = { UploadBudget, GiB };
