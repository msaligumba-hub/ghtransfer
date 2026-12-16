'use strict';
// OneDrive (personal and OneDrive for work or school) through Microsoft Graph.
const { fetchRetry, errorFromResponse, HttpError, CancelledError } = require('./http');

const CHUNK = 10 * 1024 * 1024; // multiple of 320 KiB, as OneDrive requires
const SIMPLE_MAX = 4 * 1024 * 1024;

class OneDrive {
  constructor(account, opts = {}) {
    this.account = account;
    this.api = opts.graphBase || 'https://graph.microsoft.com/v1.0';
    this.chunk = opts.chunkSize || CHUNK;
    this.simpleMax = opts.simpleMax ?? SIMPLE_MAX;
    this.drive = null;
  }

  get provider() { return 'microsoft'; }

  norm(it, driveId) {
    return {
      id: it.id,
      name: it.name,
      isFolder: !!it.folder,
      size: it.size != null ? Number(it.size) : null,
      mimeType: it.file ? it.file.mimeType || 'application/octet-stream' : null,
      modified: it.lastModifiedDateTime || null,
      driveId: (it.parentReference && it.parentReference.driveId) || driveId || this.drive?.id || null,
      isPackage: !!it.package,
      canDownload: true,
      canAdd: true,
    };
  }

  async json(url, init, what) {
    const res = await this.account.fetch(url, init);
    if (!res.ok) throw await errorFromResponse(res, what);
    return res.json();
  }

  async init() {
    if (!this.drive) {
      const d = await this.json(`${this.api}/me/drive?$select=id,driveType,name`, {}, 'Opening OneDrive');
      const root = await this.json(`${this.api}/me/drive/root?$select=id,name`, {}, 'Opening OneDrive');
      this.drive = { id: d.id, rootId: root.id, type: d.driveType };
    }
    return this.drive;
  }

  itemUrl(driveId, id) { return `${this.api}/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(id)}`; }
  childPath(folder, name) {
    return `${this.itemUrl(folder.driveId || this.drive.id, folder.id)}:/${encodeURIComponent(name)}:`;
  }

  async roots() {
    const d = await this.init();
    return [{ id: d.rootId, name: 'OneDrive', isFolder: true, driveId: d.id, writable: true }];
  }

  async list(folder, { signal } = {}) {
    await this.init();
    const items = [];
    let url = `${this.itemUrl(folder.driveId || this.drive.id, folder.id)}/children?$top=200`;
    while (url) {
      const r = await this.json(url, { signal }, 'Listing OneDrive folder');
      for (const it of r.value || []) items.push(this.norm(it, folder.driveId));
      url = r['@odata.nextLink'] || '';
    }
    items.sort((a, b) => (b.isFolder - a.isFolder) || a.name.localeCompare(b.name));
    return items;
  }

  async findByName(folder, name, { signal } = {}) {
    await this.init();
    const res = await this.account.fetch(this.childPath(folder, name), { signal });
    if (res.status === 404) { try { await res.arrayBuffer(); } catch (_) { /* drain */ } return null; }
    if (!res.ok) throw await errorFromResponse(res, 'Checking OneDrive folder');
    return this.norm(await res.json(), folder.driveId);
  }

  async createFolder(parent, name, { signal } = {}) {
    await this.init();
    const r = await this.json(`${this.itemUrl(parent.driveId || this.drive.id, parent.id)}/children`, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
    }, 'Creating OneDrive folder');
    return this.norm(r, parent.driveId);
  }

  async openReader(item, { signal } = {}) {
    await this.init();
    const driveId = item.driveId || this.drive.id;
    let link = null;
    const fresh = async () => {
      const it = await this.json(this.itemUrl(driveId, item.id), { signal }, 'Reading OneDrive file');
      link = it['@microsoft.graph.downloadUrl'];
      if (!link) throw new Error('OneDrive did not give a download link for this file');
      return it;
    };
    const it = await fresh();
    const size = Number(it.size || 0);
    return {
      size,
      read: async (start, end) => {
        for (let tries = 0; ; tries++) {
          const res = await fetchRetry(link, { signal, headers: { Range: `bytes=${start}-${end}` } });
          if ((res.status === 401 || res.status === 403 || res.status === 410) && tries < 2) {
            try { await res.arrayBuffer(); } catch (_) { /* drain */ }
            await fresh(); // download links expire after about an hour
            continue;
          }
          if (!res.ok) throw await errorFromResponse(res, 'Downloading from OneDrive');
          let buf = Buffer.from(await res.arrayBuffer());
          if (res.status === 200 && (start > 0 || buf.length > end - start + 1)) buf = buf.subarray(start, end + 1);
          if (buf.length !== end - start + 1) throw new HttpError(0, 'Download was cut short');
          return buf;
        }
      },
    };
  }

  // Keeps the original file date (best effort).
  async setModified(item, when, signal) {
    try {
      const res = await this.account.fetch(this.itemUrl(item.driveId || this.drive.id, item.id), {
        method: 'PATCH', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileSystemInfo: { lastModifiedDateTime: when } }),
      });
      try { await res.arrayBuffer(); } catch (_) { /* drain */ }
    } catch (err) { if (err.cancelled) throw err; }
  }

  async freeSpace() {
    try {
      const d = await this.json(`${this.api}/me/drive?$select=quota`, {}, 'Reading OneDrive storage');
      return d.quota && d.quota.remaining != null ? Number(d.quota.remaining) : null;
    } catch (_) { return null; }
  }

  // spec: { name, size, mimeType, modified, conflict: 'fail' | 'replace' | 'rename' }
  async upload(parent, spec, reader, { onProgress = () => {}, signal, session, onSession } = {}) {
    await this.init();
    const size = spec.size;
    const conflict = spec.conflict || 'fail';
    if (size <= this.simpleMax) {
      const body = size ? await reader.read(0, size - 1, signal) : Buffer.alloc(0);
      const res = await this.account.fetch(
        `${this.childPath(parent, spec.name)}/content?@microsoft.graph.conflictBehavior=${conflict}`, {
          method: 'PUT', signal,
          headers: { 'Content-Type': spec.mimeType || 'application/octet-stream' },
          body,
        });
      if (!res.ok) throw await errorFromResponse(res, 'Uploading to OneDrive');
      onProgress(size);
      const made = this.norm(await res.json(), parent.driveId);
      if (spec.modified) await this.setModified(made, spec.modified, signal);
      return made;
    }
    const fromRanges = (ranges) => {
      const r = (ranges || [])[0];
      return r ? Number(String(r).split('-')[0]) : size;
    };
    let uploadUrl = null;
    let offset = 0;
    if (session) {
      try {
        const st = await fetchRetry(session, { signal }, { retries: 3 });
        if (st.ok) { const j = await st.json(); uploadUrl = session; offset = fromRanges(j.nextExpectedRanges); onProgress(offset, true); }
        else { try { await st.arrayBuffer(); } catch (_) { /* drain */ } }
      } catch (err) { if (err.cancelled) throw err; }
    }
    if (!uploadUrl) {
      const sess = await this.json(`${this.childPath(parent, spec.name)}/createUploadSession`, {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ item: {
          '@microsoft.graph.conflictBehavior': conflict,
          ...(spec.modified ? { fileSystemInfo: { lastModifiedDateTime: spec.modified } } : {}),
        } }),
      }, 'Starting OneDrive upload');
      uploadUrl = sess.uploadUrl;
      if (onSession) onSession(uploadUrl);
    }
    let problems = 0;
    while (offset < size) {
      if (signal && signal.aborted) throw new CancelledError(); // the upload can carry on later
      const end = Math.min(offset + this.chunk, size) - 1;
      const data = await reader.read(offset, end, signal);
      let res = null;
      let netErr = null;
      try {
        // No Authorization header: the upload URL carries its own permission.
        res = await fetchRetry(uploadUrl, {
          method: 'PUT', signal, body: data,
          headers: { 'Content-Range': `bytes ${offset}-${end}/${size}` },
        }, { retries: 3 });
      } catch (err) {
        if (err.cancelled) throw err;
        netErr = err;
      }
      if (res && (res.status === 200 || res.status === 201)) { onProgress(size - offset); return this.norm(await res.json(), parent.driveId); }
      if (res && res.status === 202) {
        const j = await res.json();
        const n = fromRanges(j.nextExpectedRanges);
        onProgress(n - offset); offset = n; problems = 0; continue;
      }
      if (res && res.status === 404) throw await errorFromResponse(res, 'OneDrive upload session ended');
      if (res && res.status === 409) throw await errorFromResponse(res, 'Uploading to OneDrive');
      if (res && res.status === 507) throw await errorFromResponse(res, 'Uploading to OneDrive');
      if (++problems > 6) throw netErr || await errorFromResponse(res, 'Uploading to OneDrive');
      if (res) { try { await res.arrayBuffer(); } catch (_) { /* drain */ } }
      const st = await fetchRetry(uploadUrl, { signal }, { retries: 3 });
      if (!st.ok) throw await errorFromResponse(st, 'Uploading to OneDrive');
      const j = await st.json();
      const n = fromRanges(j.nextExpectedRanges);
      onProgress(n - offset); offset = n;
    }
    throw new Error('OneDrive upload did not finish');
  }
}

module.exports = { OneDrive };
