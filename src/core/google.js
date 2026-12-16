'use strict';
// Google Drive (personal and Workspace, including shared drives).
const { fetchRetry, errorFromResponse, HttpError, CancelledError } = require('./http');
const { MIME } = require('./formats');

const CHUNK = 10 * 1024 * 1024; // multiple of 256 KiB, as Google requires
const FIELDS = 'id,name,mimeType,size,modifiedTime,driveId,capabilities(canDownload,canAddChildren)';

function q(s) { return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"); }

class GoogleDrive {
  constructor(account, opts = {}) {
    this.account = account;
    this.api = opts.apiBase || 'https://www.googleapis.com/drive/v3';
    this.upload_ = opts.uploadBase || 'https://www.googleapis.com/upload/drive/v3';
    this.chunk = opts.chunkSize || CHUNK;
  }

  get provider() { return 'google'; }

  norm(f) {
    return {
      id: f.id,
      name: f.name,
      isFolder: f.mimeType === MIME.folder,
      size: f.size != null ? Number(f.size) : null,
      mimeType: f.mimeType,
      modified: f.modifiedTime || null,
      driveId: f.driveId || null,
      canDownload: f.capabilities ? f.capabilities.canDownload !== false : true,
      canAdd: f.capabilities ? f.capabilities.canAddChildren !== false : true,
    };
  }

  async json(url, init, what) {
    const res = await this.account.fetch(url, init);
    if (!res.ok) throw await errorFromResponse(res, what);
    return res.json();
  }

  async roots() {
    const out = [{ id: 'root', name: 'My Drive', isFolder: true, driveId: null, writable: true }];
    let pageToken = '';
    do {
      const p = new URLSearchParams({ pageSize: '100', fields: 'nextPageToken,drives(id,name)' });
      if (pageToken) p.set('pageToken', pageToken);
      let r;
      try { r = await this.json(`${this.api}/drives?${p}`, {}, 'Listing shared drives'); } catch (_) { break; }
      for (const d of r.drives || []) out.push({ id: d.id, name: d.name, isFolder: true, driveId: d.id, writable: true, sharedDrive: true });
      pageToken = r.nextPageToken || '';
    } while (pageToken);
    out.push({ id: 'sharedWithMe', name: 'Shared with me', isFolder: true, driveId: null, writable: false, virtual: true });
    return out;
  }

  async list(folder, { signal } = {}) {
    const items = [];
    let pageToken = '';
    const p0 = {
      fields: `nextPageToken,files(${FIELDS})`,
      pageSize: '1000',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    };
    if (folder.id === 'sharedWithMe') {
      p0.q = 'sharedWithMe = true and trashed = false';
      p0.corpora = 'user';
    } else {
      p0.q = `'${q(folder.id)}' in parents and trashed = false`;
      if (folder.driveId) { p0.corpora = 'drive'; p0.driveId = folder.driveId; } else p0.corpora = 'user';
      p0.orderBy = 'folder,name';
    }
    do {
      const p = new URLSearchParams(p0);
      if (pageToken) p.set('pageToken', pageToken);
      const r = await this.json(`${this.api}/files?${p}`, { signal }, 'Listing Google Drive folder');
      for (const f of r.files || []) items.push(this.norm(f));
      pageToken = r.nextPageToken || '';
    } while (pageToken);
    return items;
  }

  async findByName(folder, name, { signal } = {}) {
    const p = {
      q: `'${q(folder.id)}' in parents and name = '${q(name)}' and trashed = false`,
      fields: `files(${FIELDS})`, pageSize: '10', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
    };
    if (folder.driveId) { p.corpora = 'drive'; p.driveId = folder.driveId; } else p.corpora = 'user';
    const r = await this.json(`${this.api}/files?${new URLSearchParams(p)}`, { signal }, 'Checking Google Drive folder');
    const hit = (r.files || []).find((f) => f.name === name);
    return hit ? this.norm(hit) : null;
  }

  async createFolder(parent, name, { signal } = {}) {
    const r = await this.json(`${this.api}/files?supportsAllDrives=true&fields=${encodeURIComponent(FIELDS)}`, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: MIME.folder, parents: [parent.id] }),
    }, 'Creating Google Drive folder');
    return this.norm(r);
  }

  // Returns { size, read(start, end) } for a file, or for a Google Doc exported to exportMime.
  async openReader(item, { exportMime, signal } = {}) {
    if (exportMime) {
      let res = await this.account.fetch(
        `${this.api}/files/${encodeURIComponent(item.id)}/export?mimeType=${encodeURIComponent(exportMime)}`, { signal });
      if (res.status === 403) {
        const body = await res.text();
        if (!/exportSizeLimitExceeded/.test(body)) throw new HttpError(403, 'Exporting Google file failed (403): ' + body.slice(0, 200), body);
        const meta = await this.json(`${this.api}/files/${encodeURIComponent(item.id)}?fields=exportLinks&supportsAllDrives=true`, { signal }, 'Reading export links');
        const link = meta.exportLinks && meta.exportLinks[exportMime];
        if (!link) throw new Error('This Google file is too large to export.');
        res = await this.account.fetch(link, { signal });
      }
      if (!res.ok) throw await errorFromResponse(res, 'Exporting Google file');
      const buf = Buffer.from(await res.arrayBuffer());
      return { size: buf.length, read: async (s, e) => buf.subarray(s, e + 1) };
    }
    const url = `${this.api}/files/${encodeURIComponent(item.id)}?alt=media&supportsAllDrives=true`;
    const size = item.size || 0;
    return {
      size,
      read: async (start, end) => {
        const res = await this.account.fetch(url, { signal, headers: { Range: `bytes=${start}-${end}` } });
        if (!res.ok) throw await errorFromResponse(res, 'Downloading from Google Drive');
        let buf = Buffer.from(await res.arrayBuffer());
        if (res.status === 200 && (start > 0 || buf.length > end - start + 1)) buf = buf.subarray(start, end + 1);
        if (buf.length !== end - start + 1) throw new HttpError(0, 'Download was cut short');
        return buf;
      },
    };
  }

  // Free space in bytes, or null when Google doesn't say (unlimited or pooled storage).
  async freeSpace() {
    try {
      const r = await this.json(`${this.api}/about?fields=storageQuota`, {}, 'Reading Google Drive storage');
      const q = r.storageQuota || {};
      if (!q.limit) return null;
      return Math.max(0, Number(q.limit) - Number(q.usage || 0));
    } catch (_) { return null; }
  }

  // spec: { name, size, mimeType, targetMime, replaceId, modified }
  // opts.session: an upload already started earlier (carries on from where it stopped).
  // opts.onSession(url): called when a new upload starts, so it can be saved.
  async upload(parent, spec, reader, { onProgress = () => {}, signal, session, onSession } = {}) {
    const size = spec.size;
    const put = (url, headers, body) => fetchRetry(url, {
      method: 'PUT', headers, body, signal, redirect: 'manual',
    }, { retries: 3 });
    const nextOffset = (res) => {
      const r = res.headers.get('range');
      const m = r && /bytes=0-(\d+)/.exec(r);
      return m ? Number(m[1]) + 1 : 0;
    };

    let url = null;
    let offset = 0;
    if (session && size > 0) {
      // Ask Google how much of the earlier upload it already has.
      try {
        const st = await put(session, { 'Content-Range': `bytes */${size}` }, Buffer.alloc(0));
        // `true`: these bytes were sent by an earlier run (already counted against Google's daily cap).
        if (st.status === 200 || st.status === 201) { onProgress(size, true); return this.norm(await st.json()); }
        if (st.status === 308) { url = session; offset = nextOffset(st); onProgress(offset, true); }
        else { try { await st.arrayBuffer(); } catch (_) { /* drain */ } }
      } catch (err) { if (err.cancelled) throw err; }
    }

    if (!url) {
      const meta = spec.replaceId ? {} : { name: spec.name, parents: [parent.id] };
      if (spec.targetMime && !spec.replaceId) meta.mimeType = spec.targetMime;
      if (spec.modified) meta.modifiedTime = spec.modified; // keep the original date
      const base = spec.replaceId
        ? `${this.upload_}/files/${encodeURIComponent(spec.replaceId)}`
        : `${this.upload_}/files`;
      const init = await this.account.fetch(
        `${base}?uploadType=resumable&supportsAllDrives=true&fields=${encodeURIComponent(FIELDS)}`, {
          method: spec.replaceId ? 'PATCH' : 'POST', signal,
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': spec.mimeType || 'application/octet-stream',
            'X-Upload-Content-Length': String(size),
          },
          body: JSON.stringify(meta),
        });
      if (!init.ok) throw await errorFromResponse(init, 'Starting Google Drive upload');
      url = init.headers.get('location');
      if (!url) throw new Error('Google Drive did not start the upload');
      if (onSession && size > this.chunk) onSession(url);
    }

    if (size === 0) {
      const res = await put(url, { 'Content-Range': 'bytes */0' }, Buffer.alloc(0));
      if (res.status === 200 || res.status === 201) return this.norm(await res.json());
      throw await errorFromResponse(res, 'Uploading to Google Drive');
    }

    let problems = 0;
    while (offset < size) {
      if (signal && signal.aborted) throw new CancelledError();
      const end = Math.min(offset + this.chunk, size) - 1;
      const data = await reader.read(offset, end, signal);
      let res = null;
      let netErr = null;
      try {
        res = await put(url, { 'Content-Range': `bytes ${offset}-${end}/${size}` }, data);
      } catch (err) {
        if (err.cancelled) throw err;
        netErr = err;
      }
      if (res && (res.status === 200 || res.status === 201)) { onProgress(size - offset); return this.norm(await res.json()); }
      if (res && res.status === 308) {
        const n = nextOffset(res); onProgress(n - offset); offset = n; problems = 0; continue;
      }
      if (res && (res.status === 404 || res.status === 410)) throw await errorFromResponse(res, 'Google Drive upload session ended');
      if (res && res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        throw await errorFromResponse(res, 'Uploading to Google Drive');
      }
      if (++problems > 6) throw netErr || await errorFromResponse(res, 'Uploading to Google Drive');
      // Ask Google how much it already has, then carry on from there.
      const st = await put(url, { 'Content-Range': `bytes */${size}` }, Buffer.alloc(0));
      if (st.status === 200 || st.status === 201) { onProgress(size - offset); return this.norm(await st.json()); }
      if (st.status === 308) { const n = nextOffset(st); onProgress(n - offset); offset = n; continue; }
      throw await errorFromResponse(st, 'Uploading to Google Drive');
    }
    throw new Error('Google Drive upload did not finish');
  }
}

module.exports = { GoogleDrive };
