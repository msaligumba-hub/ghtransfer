'use strict';
// Keeps signed-in accounts, refreshes their tokens and hands out authorised fetch calls.
const { fetchRetry } = require('./http');
const oauth = require('./oauth');

class Account {
  constructor(data, { getSettings, onTokens, refreshers } = {}) {
    Object.assign(this, data);
    this._getSettings = getSettings || (() => ({}));
    this._onTokens = onTokens || (() => {});
    this._refreshers = refreshers || {
      google: (s, t) => oauth.googleRefresh({ clientId: s.googleClientId, clientSecret: s.googleClientSecret }, t),
      microsoft: (s, t, a) => oauth.microsoftRefresh({ clientId: s.microsoftClientId }, t, a.tenant),
    };
    this._refreshing = null;
    this.needsSignIn = !!data.needsSignIn;
  }

  info() {
    return {
      id: this.id, provider: this.provider, email: this.email, name: this.name,
      kind: this.kind, domain: this.domain || '', needsSignIn: this.needsSignIn,
    };
  }

  async getToken(force = false) {
    if (!force && this.tokens.access && this.tokens.expiresAt - Date.now() > 120000) return this.tokens.access;
    if (!this._refreshing) {
      this._refreshing = (async () => {
        try {
          if (!this.tokens.refresh) throw Object.assign(new Error('Please sign in to this account again.'), { needsSignIn: true });
          const t = await this._refreshers[this.provider](this._getSettings(), this.tokens, this);
          this.tokens = t;
          this.needsSignIn = false;
          this._onTokens(this);
          return t.access;
        } catch (err) {
          if (err.needsSignIn) {
            this.needsSignIn = true;
            this._onTokens(this);
            err.message = `${this.email || this.name}: please sign in to this account again (Accounts menu).`;
          }
          throw err;
        } finally {
          this._refreshing = null;
        }
      })();
    }
    return this._refreshing;
  }

  // fetch with the account's token; on 401 refreshes once and tries again.
  async fetch(url, init = {}, opts = {}) {
    let token = await this.getToken();
    const withAuth = (t) => ({ ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${t}` } });
    let res = await fetchRetry(url, withAuth(token), opts);
    if (res.status === 401) {
      try { await res.arrayBuffer(); } catch (_) { /* drain */ }
      token = await this.getToken(true);
      res = await fetchRetry(url, withAuth(token), opts);
    }
    return res;
  }
}

module.exports = { Account };
