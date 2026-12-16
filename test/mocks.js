'use strict';
// In-memory stand-ins for the Google Drive and Microsoft Graph APIs, strict about the upload rules.
const http = require('http');
const crypto = require('crypto');

function readBody(req) {
  return new Promise((resolve) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => resolve(Buffer.concat(c))); });
}
function send(res, status, obj, headers = {}) {
  const body = obj == null ? '' : (Buffer.isBuffer(obj) ? obj : JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': Buffer.isBuffer(obj) ? 'application/octet-stream' : 'application/json', ...headers });
  res.end(body);
}
function rangeOf(req, size) {
  const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
  if (!m) return null;
  return [Number(m[1]), Math.min(Number(m[2]), size - 1)];
}
function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
}

class Auth {
  constructor() { this.valid = new Set(['tok-1']); this.n = 1; }
  ok(req) { const m = /^Bearer (.+)$/.exec(req.headers.authorization || ''); return m && this.valid.has(m[1]); }
  issue() { const t = `tok-${++this.n}`; this.valid.add(t); return t; }
  expireAll() { this.valid.clear(); }
}

// ---------------- Google Drive ----------------
async function startGoogle(opts = {}) {
  const auth = new Auth();
  const files = new Map();
  const sessions = new Map();
  const stats = { putFails: 0, puts: 0, dlFails: 0, sessionsStarted: 0, uploadedToday: 0, dailyHits: 0 };
  let reqCount = 0;
  const stored = () => [...files.values()].reduce((a, f) => a + (f.data ? f.data.length : 0), 0);
  const DAILY = { error: { code: 403, message: 'User rate limit exceeded.', errors: [{ reason: 'userRateLimitExceeded', message: 'User rate limit exceeded.' }] } };
  const dailyHit = (res) => {
    stats.dailyHits++;
    if (opts.dayMs && !stats.resetTimer) stats.resetTimer = setTimeout(() => { stats.uploadedToday = 0; stats.resetTimer = null; }, opts.dayMs);
    return send(res, 403, DAILY);
  };
  let base = '';
  const add = (f) => { const id = f.id || crypto.randomBytes(6).toString('hex'); const x = { trashed: false, parents: ['root'], ...f, id }; files.set(id, x); return x; };
  files.set('root', { id: 'root', name: 'My Drive', mimeType: 'application/vnd.google-apps.folder', parents: [] });
  const meta = (f) => {
    const o = { id: f.id, name: f.name, mimeType: f.mimeType, modifiedTime: '2026-12-01T00:00:00Z' };
    if (f.data && !f.mimeType.startsWith('application/vnd.google-apps.')) o.size = String(f.data.length);
    if (f.driveId) o.driveId = f.driveId;
    o.capabilities = { canDownload: f.canDownload !== false, canAddChildren: true };
    return o;
  };
  const unq = (s) => s.replace(/\\'/g, "'").replace(/\\\\/g, '\\');
  const server = http.createServer(async (req, res) => {
    reqCount++;
    if (opts.down) { req.socket.destroy(); return; }
    const url = new URL(req.url, base);
    const p = url.pathname;
    const body = await readBody(req);
    // Upload sessions don't need auth.
    let m;
    if ((m = /^\/upload-session\/(\w+)$/.exec(p)) && req.method === 'PUT') {
      const s = sessions.get(m[1]);
      if (!s) return send(res, 404, { error: { message: 'no session' } });
      stats.puts++;
      if (opts.onPut) opts.onPut(stats.puts, body.length);
      if (opts.dailyLimit && body.length && stats.uploadedToday >= opts.dailyLimit) return dailyHit(res);
      if (opts.failEvery && stats.puts % opts.failEvery === 0 && body.length) {
        // Pretend half the chunk arrived (Google commits 256 KiB multiples), then the connection broke.
        const keep = Math.floor(body.length / 2 / 262144) * 262144;
        const cr0 = /bytes (\d+)-(\d+)\/(\d+)/.exec(req.headers['content-range'] || '');
        if (cr0 && Number(cr0[1]) === s.data.length) s.data = Buffer.concat([s.data, body.subarray(0, keep)]);
        stats.putFails++;
        return send(res, 503, { error: { message: 'backendError' } });
      }
      const cr = req.headers['content-range'] || '';
      let mm;
      if ((mm = /^bytes \*\/(\d+)$/.exec(cr))) {
        if (s.data.length === s.total) return finish(s, res);
        return send(res, 308, null, s.data.length ? { Range: `bytes=0-${s.data.length - 1}` } : {});
      }
      if (!(mm = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr))) return send(res, 400, { error: { message: 'bad content-range' } });
      const [a, b, tot] = [Number(mm[1]), Number(mm[2]), Number(mm[3])];
      if (tot !== s.total || b - a + 1 !== body.length) return send(res, 400, { error: { message: 'range/length mismatch' } });
      if (b + 1 !== tot && body.length % 262144) return send(res, 400, { error: { message: 'chunk not multiple of 256KiB' } });
      if (a > s.data.length) return send(res, 400, { error: { message: 'gap in upload' } });
      s.data = Buffer.concat([s.data.subarray(0, a), body]);
      stats.uploadedToday += body.length;
      if (s.data.length === s.total) return finish(s, res);
      return send(res, 308, null, { Range: `bytes=0-${s.data.length - 1}` });
    }
    if (!auth.ok(req)) return send(res, 401, { error: { message: 'Invalid Credentials' } });
    if (p === '/drive/v3/about') {
      if (!opts.storageLimit) return send(res, 200, { storageQuota: { usage: String(stored()) } });
      return send(res, 200, { storageQuota: { limit: String(opts.storageLimit), usage: String(stored()) } });
    }
    if (p === '/drive/v3/drives') return send(res, 200, { drives: [{ id: 'SD1', name: 'Team Drive' }] });
    if (p === '/drive/v3/files' && req.method === 'GET') {
      const qs = url.searchParams.get('q') || '';
      let out;
      if (/sharedWithMe/.test(qs)) out = [...files.values()].filter((f) => f.shared);
      else {
        const pm = /'((?:[^'\\]|\\.)*)' in parents/.exec(qs);
        const parent = unq(pm[1]);
        out = [...files.values()].filter((f) => f.parents && f.parents.includes(parent) && !f.trashed);
        const nm = /name = '((?:[^'\\]|\\.)*)'/.exec(qs);
        if (nm) out = out.filter((f) => f.name === unq(nm[1]));
        if (url.searchParams.get('corpora') === 'drive' && url.searchParams.get('driveId') !== 'SD1') return send(res, 400, {});
      }
      const page = 3;
      const start = Number(url.searchParams.get('pageToken') || 0);
      const slice = out.slice(start, start + page);
      return send(res, 200, { files: slice.map(meta), nextPageToken: start + page < out.length ? String(start + page) : undefined });
    }
    if (p === '/drive/v3/files' && req.method === 'POST') {
      const j = JSON.parse(body.toString());
      const f = add({ name: j.name, mimeType: j.mimeType, parents: j.parents });
      return send(res, 200, meta(f));
    }
    if ((m = /^\/drive\/v3\/files\/([^/]+)\/export$/.exec(p))) {
      const f = files.get(decodeURIComponent(m[1]));
      if (!f) return send(res, 404, {});
      if (f.bigExport) return send(res, 403, { error: { errors: [{ reason: 'exportSizeLimitExceeded' }], message: 'too large' } });
      return send(res, 200, Buffer.from(`EXPORT:${f.name}:${url.searchParams.get('mimeType')}`));
    }
    if ((m = /^\/exportlink\/([^/]+)$/.exec(p))) {
      const f = files.get(m[1]);
      return send(res, 200, Buffer.from(`BIGEXPORT:${f.name}:${url.searchParams.get('mime')}`));
    }
    if ((m = /^\/drive\/v3\/files\/([^/]+)$/.exec(p)) && req.method === 'GET') {
      const f = files.get(decodeURIComponent(m[1]));
      if (!f) return send(res, 404, {});
      if (url.searchParams.get('fields') === 'exportLinks') {
        return send(res, 200, { exportLinks: Object.fromEntries(['application/vnd.openxmlformats-officedocument.wordprocessingml.document'].map((x) => [x, `${base}/exportlink/${f.id}?mime=${encodeURIComponent(x)}`])) });
      }
      if (url.searchParams.get('alt') === 'media') {
        if (opts.dlFailEvery && (++stats.dlFails % opts.dlFailEvery === 0)) return send(res, 500, { error: { message: 'backendError' } });
        const r = rangeOf(req, f.data.length);
        if (!r) return send(res, 200, f.data);
        return send(res, 206, f.data.subarray(r[0], r[1] + 1));
      }
      return send(res, 200, meta(f));
    }
    if ((m = /^\/upload\/drive\/v3\/files(?:\/([^/]+))?$/.exec(p))) {
      if (url.searchParams.get('uploadType') !== 'resumable') return send(res, 400, {});
      const j = JSON.parse(body.toString() || '{}');
      const total = Number(req.headers['x-upload-content-length']);
      if (opts.storageLimit && stored() + total > opts.storageLimit) {
        return send(res, 403, { error: { code: 403, message: 'The user’s Drive storage quota has been exceeded.', errors: [{ reason: 'storageQuotaExceeded' }] } });
      }
      if (opts.dailyLimit && stats.uploadedToday >= opts.dailyLimit) return dailyHit(res);
      stats.sessionsStarted++;
      const sid = crypto.randomBytes(6).toString('hex');
      sessions.set(sid, {
        replaceId: m[1] ? decodeURIComponent(m[1]) : null, meta: j, data: Buffer.alloc(0),
        total: Number(req.headers['x-upload-content-length']), type: req.headers['x-upload-content-type'],
      });
      return send(res, 200, {}, { Location: `${base}/upload-session/${sid}` });
    }
    send(res, 404, { error: { message: 'not found ' + p } });
  });
  function finish(s, res) {
    let f;
    if (s.replaceId) { f = files.get(s.replaceId); f.data = s.data; } else {
      f = add({ name: s.meta.name, parents: s.meta.parents, mimeType: s.meta.mimeType || s.type, data: s.data, uploadedType: s.type, modified: s.meta.modifiedTime });
    }
    return send(res, 200, meta(f));
  }
  base = await listen(server);
  return {
    base, server, files, auth, stats, add, reqs: () => reqCount, opts_: opts,
    opts: { apiBase: `${base}/drive/v3`, uploadBase: `${base}/upload/drive/v3` },
    childrenOf: (id) => [...files.values()].filter((f) => f.parents && f.parents.includes(id)),
    close: () => { clearTimeout(stats.resetTimer); return new Promise((r) => { server.closeAllConnections?.(); server.close(r); }); },
  };
}

// ---------------- Microsoft Graph (OneDrive) ----------------
async function startGraph(opts = {}) {
  const auth = new Auth();
  const items = new Map();
  const sessions = new Map();
  const stats = { putFails: 0, puts: 0, sessionsStarted: 0 };
  let base = '';
  const D = 'D1';
  items.set('R', { id: 'R', name: 'root', folder: true, parentId: null });
  const add = (x) => { const id = x.id || crypto.randomBytes(6).toString('hex'); const it = { parentId: 'R', ...x, id }; items.set(id, it); return it; };
  const meta = (it) => {
    const o = { id: it.id, name: it.name, lastModifiedDateTime: '2026-12-01T00:00:00Z', parentReference: { driveId: D, id: it.parentId } };
    if (it.folder) o.folder = { childCount: 0 }; else { o.file = { mimeType: it.mimeType || 'application/octet-stream' }; o.size = it.data ? it.data.length : 0; }
    if (it.package) { o.package = { type: 'oneNote' }; delete o.file; o.folder = undefined; }
    return o;
  };
  const child = (pid, name) => [...items.values()].find((i) => i.parentId === pid && i.name.toLowerCase() === name.toLowerCase());
  const badName = (n) => /["*:<>?/\\|]/.test(n) || /[\s.]$/.test(n);
  const uniq = (pid, name) => {
    if (!child(pid, name)) return name;
    const i = name.lastIndexOf('.');
    const [b, e] = i > 0 ? [name.slice(0, i), name.slice(i)] : [name, ''];
    for (let n = 1; ; n++) { const c = `${b} ${n}${e}`; if (!child(pid, c)) return c; }
  };
  const write = (pid, name, data, conflict, type) => {
    const ex = child(pid, name);
    if (ex && conflict === 'fail') return [409, { error: { code: 'nameAlreadyExists', message: 'exists' } }];
    if (ex && conflict === 'replace') { ex.data = data; return [200, meta(ex)]; }
    const it = add({ name: ex ? uniq(pid, name) : name, parentId: pid, data, mimeType: type });
    return [201, meta(it)];
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, base);
    const p = decodeURIComponent(url.pathname);
    const raw = url.pathname;
    const body = await readBody(req);
    let m;
    if ((m = /^\/ms-upload\/(\w+)$/.exec(p))) {
      const s = sessions.get(m[1]);
      if (!s) return send(res, 404, { error: { message: 'gone' } });
      if (req.headers.authorization) return send(res, 401, { error: { message: 'auth header not allowed on upload url' } });
      if (req.method === 'DELETE') { sessions.delete(m[1]); return send(res, 204, null); }
      if (req.method === 'GET') return send(res, 200, { nextExpectedRanges: [`${s.data.length}-`] });
      stats.puts++;
      if (opts.onPut) opts.onPut(stats.puts, body.length);
      if (opts.failEvery && stats.puts % opts.failEvery === 0) { stats.putFails++; return send(res, 503, { error: { message: 'busy' } }, { 'Retry-After': '0' }); }
      const mm = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.headers['content-range'] || '');
      if (!mm) return send(res, 400, { error: { message: 'bad range' } });
      const [a, b, tot] = [Number(mm[1]), Number(mm[2]), Number(mm[3])];
      if (a !== s.data.length) return send(res, 416, { error: { message: 'unexpected range' } });
      if (b - a + 1 !== body.length) return send(res, 400, { error: { message: 'length mismatch' } });
      if (body.length > 60 * 1024 * 1024) return send(res, 400, { error: { message: 'chunk too big' } });
      if (b + 1 !== tot && body.length % 327680) return send(res, 400, { error: { message: 'chunk not multiple of 320KiB' } });
      s.data = Buffer.concat([s.data, body]);
      if (s.data.length < tot) return send(res, 202, { nextExpectedRanges: [`${s.data.length}-`] });
      sessions.delete(m[1]);
      const [st, j] = write(s.pid, s.name, s.data, s.conflict);
      if (items.get(j.id)) items.get(j.id).modified = s.modified;
      return send(res, st, j);
    }
    if ((m = /^\/dl\/(\w+)$/.exec(p))) {
      const it = items.get(m[1]);
      if (url.searchParams.get('t') !== 'ok') return send(res, 401, {});
      const r = rangeOf(req, it.data.length);
      if (!r) return send(res, 200, it.data);
      return send(res, 206, it.data.subarray(r[0], r[1] + 1));
    }
    if (!auth.ok(req)) return send(res, 401, { error: { code: 'InvalidAuthenticationToken', message: 'expired' } });
    if (p === '/v1.0/me/drive') return send(res, 200, { id: D, driveType: 'business', quota: { remaining: opts.remaining ?? 1e12 } });
    if (p === '/v1.0/me/drive/root') return send(res, 200, meta(items.get('R')));
    // Path-addressed: /v1.0/drives/D1/items/{id}:/{name}:(/content|/createUploadSession)?
    if ((m = /^\/v1\.0\/drives\/D1\/items\/([^/:]+):\/(.+):(\/content|\/createUploadSession)?$/.exec(p))) {
      const [, pid, name, op] = m;
      if (!op) { const c = child(pid, name); return c ? send(res, 200, meta(c)) : send(res, 404, { error: { code: 'itemNotFound' } }); }
      if (badName(name)) return send(res, 400, { error: { code: 'invalidRequest', message: 'bad name' } });
      if (op === '/content') {
        if (body.length > 4 * 1024 * 1024) return send(res, 413, {});
        const [st, j] = write(pid, name, body, url.searchParams.get('@microsoft.graph.conflictBehavior') || 'replace', req.headers['content-type']);
        return send(res, st, j);
      }
      const j = JSON.parse(body.toString() || '{}');
      const conflict = j.item?.['@microsoft.graph.conflictBehavior'] || 'replace';
      if (conflict === 'fail' && child(pid, name)) return send(res, 409, { error: { code: 'nameAlreadyExists' } });
      stats.sessionsStarted++;
      const sid = crypto.randomBytes(6).toString('hex');
      sessions.set(sid, { pid, name, conflict, data: Buffer.alloc(0), modified: j.item?.fileSystemInfo?.lastModifiedDateTime });
      return send(res, 200, { uploadUrl: `${base}/ms-upload/${sid}` });
    }
    if ((m = /^\/v1\.0\/drives\/D1\/items\/([^/]+)\/children$/.exec(p))) {
      const pid = m[1];
      if (req.method === 'POST') {
        const j = JSON.parse(body.toString());
        if (badName(j.name)) return send(res, 400, { error: { message: 'bad name' } });
        if (child(pid, j.name)) return send(res, 409, { error: { code: 'nameAlreadyExists' } });
        return send(res, 201, meta(add({ name: j.name, folder: true, parentId: pid })));
      }
      const all = [...items.values()].filter((i) => i.parentId === pid);
      const skip = Number(url.searchParams.get('skip') || 0);
      const slice = all.slice(skip, skip + 2);
      return send(res, 200, { value: slice.map(meta), '@odata.nextLink': skip + 2 < all.length ? `${base}${raw}?skip=${skip + 2}` : undefined });
    }
    if ((m = /^\/v1\.0\/drives\/D1\/items\/([^/]+)$/.exec(p))) {
      const it = items.get(m[1]);
      if (!it) return send(res, 404, {});
      if (req.method === 'PATCH') { it.modified = JSON.parse(body.toString()).fileSystemInfo?.lastModifiedDateTime; return send(res, 200, meta(it)); }
      const o = meta(it);
      if (!it.folder) o['@microsoft.graph.downloadUrl'] = `${base}/dl/${it.id}?t=ok`;
      return send(res, 200, o);
    }
    send(res, 404, { error: { message: 'not found ' + p } });
  });
  base = await listen(server);
  return {
    base, server, items, auth, stats, add, opts_: opts,
    opts: { graphBase: `${base}/v1.0` },
    childrenOf: (id) => [...items.values()].filter((i) => i.parentId === id),
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

// A test account wired to a mock's token list.
function fakeAccount(provider, mock) {
  const { Account } = require('../src/core/accounts');
  return new Account({
    id: `${provider}:test`, provider, email: `${provider}@example.test`, name: provider,
    tokens: { access: 'tok-1', refresh: 'r', expiresAt: Date.now() + 3600e3 },
  }, { refreshers: { [provider]: async () => ({ access: mock.auth.issue(), refresh: 'r', expiresAt: Date.now() + 3600e3 }) } });
}

module.exports = { startGoogle, startGraph, fakeAccount };
