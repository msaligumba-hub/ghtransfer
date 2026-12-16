'use strict';
// Sign-in for Google and Microsoft accounts: authorization code + PKCE with a loopback redirect,
// the method both companies recommend for desktop apps. Tokens are refreshed automatically.
const http = require('http');
const crypto = require('crypto');
const { fetchRetry, errorFromResponse, HttpError } = require('./http');

const ENDPOINTS = {
  googleAuth: 'https://accounts.google.com/o/oauth2/v2/auth',
  googleToken: 'https://oauth2.googleapis.com/token',
  msAuthority: 'https://login.microsoftonline.com',
};

const GOOGLE_SCOPES = ['openid', 'email', 'profile', 'https://www.googleapis.com/auth/drive'];
const MS_SCOPES = ['openid', 'profile', 'email', 'offline_access', 'User.Read', 'Files.ReadWrite.All'];
const MS_PERSONAL_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pkce() {
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function decodeJwt(token) {
  try {
    const part = token.split('.')[1];
    return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch (_) { return {}; }
}

function page(title, text) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font-family:Segoe UI,Arial,sans-serif;background:#f4f6fb;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<div style="background:#fff;padding:32px 40px;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.08);max-width:420px;text-align:center">
<h2 style="margin-top:0">${title}</h2><p>${text}</p></div></body>`;
}

// Listens on 127.0.0.1 (and ::1 when available) on one free port, opens the browser,
// and resolves with the code once the provider redirects back.
function loopback({ host, buildUrl, openUrl, timeoutMs = 5 * 60 * 1000 }) {
  return new Promise((resolve, reject) => {
    const state = b64url(crypto.randomBytes(16));
    const servers = [];
    let done = false;
    let timer;
    let redirectUri = '';
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      setTimeout(() => servers.forEach((s) => s.close()), 500);
      err ? reject(err) : resolve({ ...value, redirectUri });
    };
    const handler = (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/') { res.writeHead(404); return res.end(); }
      const q = url.searchParams;
      if (q.get('state') !== state) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(page('Sign-in not recognised', 'Please go back to GH Transfer and try again.'));
      }
      if (q.get('error')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page('Sign-in was not completed', 'You can close this tab and go back to GH Transfer.'));
        const desc = q.get('error_description') || q.get('error');
        return finish(new Error(desc));
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page('Signed in', 'You can close this tab and go back to GH Transfer.'));
      finish(null, { code: q.get('code') });
    };
    const s4 = http.createServer(handler);
    servers.push(s4);
    s4.on('error', (e) => finish(e));
    s4.listen(0, '127.0.0.1', () => {
      const port = s4.address().port;
      const s6 = http.createServer(handler);
      s6.on('error', () => { /* no IPv6, fine */ });
      s6.listen(port, '::1', () => servers.push(s6));
      redirectUri = `http://${host}:${port}/`;
      const url = buildUrl({ redirectUri, state });
      timer = setTimeout(() => finish(new Error('Sign-in timed out. Please try again.')), timeoutMs);
      Promise.resolve(openUrl(url)).catch((e) => finish(e));
    });
  });
}

async function postForm(url, params, what) {
  const res = await fetchRetry(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  }, { retries: 3 });
  if (!res.ok) {
    const err = await errorFromResponse(res, what);
    if (/invalid_grant|interaction_required|consent_required/.test(err.body || '')) err.needsSignIn = true;
    throw err;
  }
  return res.json();
}

// ---------- Google ----------
async function googleSignIn(opts) {
  try { return await googleSignIn_(opts); } catch (err) {
    if (/access_denied/i.test(err.message)) err.message += '\n\nIf your Google Cloud app is set to External and Testing, add this Google account under Audience > Test users.';
    if (/invalid_client|deleted_client/i.test(err.message)) err.message += '\n\nThe Google client ID or secret in Settings looks wrong. Copy both again from Google Cloud > Clients.';
    if (/admin_policy_enforced|org_internal/i.test(err.message)) err.message += '\n\nThis Google account can\u2019t use the app yet. For a Workspace account, set the app to Trusted in the Google Admin console; for a personal Gmail, the Google Cloud app must be External.';
    throw err;
  }
}

async function googleSignIn_({ clientId, clientSecret, openUrl, loginHint }) {
  if (!clientId || !clientSecret) throw new Error('Add your Google client ID and client secret in Settings first.');
  const { verifier, challenge } = pkce();
  const { code, redirectUri } = await loopback({
    host: '127.0.0.1',
    openUrl,
    buildUrl: ({ redirectUri, state }) => {
      const p = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: GOOGLE_SCOPES.join(' '),
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        access_type: 'offline',
        prompt: 'select_account consent',
        include_granted_scopes: 'true',
      });
      if (loginHint) p.set('login_hint', loginHint);
      return `${ENDPOINTS.googleAuth}?${p}`;
    },
  });
  const tok = await postForm(ENDPOINTS.googleToken, {
    code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri,
    grant_type: 'authorization_code', code_verifier: verifier,
  }, 'Google sign-in');
  if (!String(tok.scope || '').includes('auth/drive')) {
    throw new Error('Google Drive access was not allowed. Please sign in again and tick the Google Drive box.');
  }
  const claims = decodeJwt(tok.id_token || '');
  return {
    id: `google:${claims.sub}`,
    provider: 'google',
    email: claims.email || '',
    name: claims.name || claims.email || 'Google account',
    kind: claims.hd ? 'work' : 'personal',
    domain: claims.hd || '',
    tokens: {
      access: tok.access_token,
      refresh: tok.refresh_token,
      expiresAt: Date.now() + (tok.expires_in || 3600) * 1000,
    },
  };
}

async function googleRefresh({ clientId, clientSecret }, tokens) {
  const tok = await postForm(ENDPOINTS.googleToken, {
    client_id: clientId, client_secret: clientSecret, refresh_token: tokens.refresh, grant_type: 'refresh_token',
  }, 'Google token refresh');
  return {
    access: tok.access_token,
    refresh: tok.refresh_token || tokens.refresh,
    expiresAt: Date.now() + (tok.expires_in || 3600) * 1000,
  };
}

// ---------- Microsoft ----------
const MS_HINTS = [
  [/AADSTS50194|AADSTS50020|is not configured as a multi-tenant/i, 'In Microsoft Entra, open the GH Transfer app registration > Authentication and set Supported account types to "Accounts in any organizational directory and personal Microsoft accounts".'],
  [/AADSTS500113|AADSTS50011|redirect URI/i, 'In Microsoft Entra, add the redirect URI http://localhost under Authentication > "Mobile and desktop applications".'],
  [/AADSTS65001|AADSTS90094|admin approval|consent/i, 'Your Microsoft 365 admin needs to approve the app: Entra > App registrations > GH Transfer > API permissions > "Grant admin consent".'],
  [/AADSTS700016|was not found in the directory/i, 'The Microsoft application (client) ID in Settings looks wrong. Copy it again from Entra.'],
];
function explainMs(err) {
  const hit = MS_HINTS.find(([re]) => re.test(err.message || ''));
  if (hit) err.message = `${err.message}\n\n${hit[1]}`;
  return err;
}

async function microsoftSignIn(opts) {
  try { return await microsoftSignIn_(opts); } catch (err) { throw explainMs(err); }
}

async function microsoftSignIn_({ clientId, openUrl, loginHint }) {
  if (!clientId) throw new Error('Add your Microsoft application (client) ID in Settings first.');
  const { verifier, challenge } = pkce();
  const { code, redirectUri } = await loopback({
    host: 'localhost',
    openUrl,
    buildUrl: ({ redirectUri, state }) => {
      const p = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        redirect_uri: redirectUri,
        response_mode: 'query',
        scope: MS_SCOPES.join(' '),
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        prompt: 'select_account',
      });
      if (loginHint) p.set('login_hint', loginHint);
      return `${ENDPOINTS.msAuthority}/common/oauth2/v2.0/authorize?${p}`;
    },
  });
  const tok = await postForm(`${ENDPOINTS.msAuthority}/common/oauth2/v2.0/token`, {
    client_id: clientId, grant_type: 'authorization_code', code, redirect_uri: redirectUri,
    code_verifier: verifier, scope: MS_SCOPES.join(' '),
  }, 'Microsoft sign-in');
  return microsoftAccountFrom(tok);
}

function microsoftAccountFrom(tok) {
  const claims = decodeJwt(tok.id_token || '');
  const personal = claims.tid === MS_PERSONAL_TENANT;
  return {
    id: `microsoft:${claims.tid}:${claims.oid || claims.sub}`,
    provider: 'microsoft',
    email: claims.preferred_username || claims.email || '',
    name: claims.name || claims.preferred_username || 'Microsoft account',
    kind: personal ? 'personal' : 'work',
    tenant: personal ? 'consumers' : claims.tid,
    tokens: {
      access: tok.access_token,
      refresh: tok.refresh_token,
      expiresAt: Date.now() + (tok.expires_in || 3600) * 1000,
    },
  };
}

async function microsoftRefresh({ clientId }, tokens, tenant) {
  const tok = await postForm(`${ENDPOINTS.msAuthority}/${tenant || 'common'}/oauth2/v2.0/token`, {
    client_id: clientId, grant_type: 'refresh_token', refresh_token: tokens.refresh, scope: MS_SCOPES.join(' '),
  }, 'Microsoft token refresh');
  return {
    access: tok.access_token,
    refresh: tok.refresh_token || tokens.refresh,
    expiresAt: Date.now() + (tok.expires_in || 3600) * 1000,
  };
}

module.exports = {
  ENDPOINTS, GOOGLE_SCOPES, MS_SCOPES, pkce, decodeJwt, loopback,
  googleSignIn, googleRefresh, microsoftSignIn, microsoftRefresh, HttpError,
};
