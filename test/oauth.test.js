'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const oauth = require('../src/core/oauth');

const jwt = (claims) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`;

// A stand-in for Google's and Microsoft's sign-in servers that checks PKCE.
async function startIdp() {
  const codes = new Map();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.endsWith('/auth') || url.pathname.endsWith('/authorize')) {
      const p = url.searchParams;
      const code = crypto.randomBytes(8).toString('hex');
      codes.set(code, { challenge: p.get('code_challenge'), redirect: p.get('redirect_uri'), scope: p.get('scope') });
      res.writeHead(302, { Location: `${p.get('redirect_uri')}?code=${code}&state=${p.get('state')}` });
      return res.end();
    }
    let body = ''; for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    if (f.get('grant_type') === 'refresh_token') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ access_token: 'new', expires_in: 3600 }));
    }
    const c = codes.get(f.get('code'));
    const ok = c && c.redirect === f.get('redirect_uri')
      && crypto.createHash('sha256').update(f.get('code_verifier')).digest('base64url') === c.challenge;
    if (!ok) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":"invalid_grant"}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: c.scope,
      id_token: jwt(url.pathname.includes('microsoft')
        ? { tid: 'tenant-1', oid: 'o1', preferred_username: 'mark@church.example', name: 'Mark' }
        : { sub: 's1', email: 'mark@church.example', name: 'Mark', hd: 'church.example' }),
    }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

const browser = async (url) => { await fetch(url); }; // follows the redirect back to the app

test('Google and Microsoft sign-in with PKCE and loopback', async () => {
  const idp = await startIdp();
  try {
    oauth.ENDPOINTS.googleAuth = `${idp.base}/google/auth`;
    oauth.ENDPOINTS.googleToken = `${idp.base}/google/token`;
    oauth.ENDPOINTS.msAuthority = `${idp.base}/microsoft`;
    const g = await oauth.googleSignIn({ clientId: 'cid', clientSecret: 'sec', openUrl: browser });
    assert.strictEqual(g.email, 'mark@church.example');
    assert.strictEqual(g.kind, 'work');
    assert.strictEqual(g.tokens.refresh, 'rt');
    const ms = await oauth.microsoftSignIn({ clientId: 'cid', openUrl: browser });
    assert.strictEqual(ms.provider, 'microsoft');
    assert.strictEqual(ms.kind, 'work');
    assert.strictEqual(ms.tenant, 'tenant-1');
    const t = await oauth.microsoftRefresh({ clientId: 'cid' }, ms.tokens, ms.tenant);
    assert.strictEqual(t.access, 'new');
    assert.strictEqual(t.refresh, 'rt');
    await assert.rejects(oauth.googleSignIn({ clientId: '', openUrl: browser }), /Settings/);
  } finally { idp.server.close(); }
});
