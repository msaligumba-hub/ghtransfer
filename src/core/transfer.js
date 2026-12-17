'use strict';
// Copies files and folders from one drive to another (OneDrive <-> Google Drive, or between two accounts).
// Copy only: the originals are never changed or deleted.
//
// Built for big copies (about 1 TB):
//  - a journal on disk records every finished file, so a copy carries on after the app closes,
//    the PC restarts or the copy is stopped, without copying anything twice;
//  - big uploads carry on from where they stopped, mid-file;
//  - Google's upload cap (about 750 GB a day) pauses the copy until the next day, then it carries on by itself;
//  - a dropped internet connection pauses the copy until it comes back;
//  - a full drive or an expired sign-in stops the copy with a clear message, and Resume carries on later.
const { EventEmitter } = require('events');
const F = require('./formats');
const { sleep, classify } = require('./http');
const { MemoryJournal } = require('./journal');

// Reads the next chunk while the current one uploads, so downloads and uploads overlap.
// A chunk that isn't the one expected next (after a retry) is simply read again.
function prefetching(reader, chunk) {
  let ahead = null; // { start, p }
  return {
    size: reader.size,
    read: async (start, end, signal) => {
      const hit = ahead && ahead.start === start ? ahead.p : null;
      ahead = null;
      const buf = await (hit || reader.read(start, end, signal));
      const ns = end + 1;
      if (ns < reader.size && !(signal && signal.aborted)) {
        const p = reader.read(ns, Math.min(ns + chunk, reader.size) - 1, signal);
        p.catch(() => {}); // a failure surfaces when that chunk is asked for
        ahead = { start: ns, p };
      }
      return buf;
    },
  };
}

// Runs fn over items, at most n at a time.
async function pool(items, n, fn) {
  let i = 0;
  const run = async () => { while (i < items.length) await fn(items[i++]); };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
}

const SCAN_PARALLEL = 8; // folder listings and folder creations at once

const KEEP = 100; // how many problems and skipped files a progress update carries (all are kept for Details)
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

let nextId = 1;

class StopError extends Error {
  constructor(kind, message) { super(message); this.stop = true; this.kind = kind; }
}

class TransferJob extends EventEmitter {
  constructor({ source, dest, options = {}, label = '', journal = null, budget = null, id = null, now = Date.now }) {
    super();
    this.id = id || `j${Date.now().toString(36)}${nextId++}`;
    this.src = source.drive;
    this.items = source.items || [];
    this.dst = dest.drive;
    this.destFolder = dest.folder;
    this.opts = {
      conflict: 'skip', convertOffice: false, concurrency: 8,
      busyRetries: 5, offlineRetries: 120, retryBaseMs: 2000, maxWaitMs: 5 * MIN, ...options,
    };
    this.label = label;
    this.journal = journal || new MemoryJournal();
    this.budget = this.dst.provider === 'google' ? budget : null;
    this.now = now;
    this.abort = new AbortController();
    this.stopInfo = null;
    this.problems = [];
    this.skipped = [];
    this.sessions = new Map();
    this.redo = new Set();
    this.doneMap = new Map();
    this.plan = null;
    this.checkNotes = new Map();
    this.samples = [];
    this.state = {
      id: this.id, label, status: 'waiting', filesTotal: 0, filesDone: 0, filesSkipped: 0, filesBefore: 0,
      bytesTotal: 0, bytesDone: 0, foldersMade: 0, current: [], problems: [], skipped: [],
      problemCount: 0, skippedCount: 0, pause: null, stopped: null, warning: null,
      speed: null, etaMs: null, startedAt: null, finishedAt: null,
    };
    this._lastEmit = 0;
    this._timer = null;
  }

  snapshot() {
    const s = this.state;
    s.problems = this.problems.slice(-KEEP);
    s.skipped = this.skipped.slice(-KEEP);
    s.problemCount = this.problems.length;
    s.skippedCount = this.skipped.length;
    this.updateSpeed();
    return JSON.parse(JSON.stringify(s));
  }

  details() { return { problems: this.problems.slice(), skipped: this.skipped.slice() }; }

  emitUpdate(force = false) {
    const now = Date.now();
    if (force || now - this._lastEmit > 250) {
      this._lastEmit = now;
      clearTimeout(this._timer); this._timer = null;
      this.emit('update', this.snapshot());
    } else if (!this._timer) {
      this._timer = setTimeout(() => { this._timer = null; this.emitUpdate(true); }, 260);
    }
  }

  // Speed over the last 2 minutes, and the time left (with the days Google's cap adds).
  updateSpeed() {
    const s = this.state;
    const now = this.now();
    if (s.status !== 'copying') { s.speed = null; s.etaMs = null; return; }
    const last = this.samples[this.samples.length - 1];
    if (!last || now - last[0] >= 1000) this.samples.push([now, s.bytesDone]);
    while (this.samples.length > 2 && now - this.samples[0][0] > 2 * MIN) this.samples.shift();
    const first = this.samples[0];
    const dt = now - first[0];
    if (!s.pause && dt >= 10000) {
      const sp = (s.bytesDone - first[1]) / (dt / 1000);
      if (sp > 0) s.speed = sp;
    }
    const left = Math.max(0, s.bytesTotal - s.bytesDone);
    if (!s.speed) { s.etaMs = null; return; }
    let eta = (left / s.speed) * 1000;
    if (this.budget) {
      const room = this.budget.remaining();
      if (left > room) {
        const days = Math.ceil((left - room) / this.budget.limit);
        const perDay = (this.budget.limit / s.speed) * 1000;
        eta += days * Math.max(0, DAY - perDay);
      }
    }
    if (s.pause && s.pause.until) eta += Math.max(0, s.pause.until - now);
    s.etaMs = Math.round(eta);
  }

  cancel() {
    if (!this.stopInfo) this.stopInfo = { kind: 'user', message: 'Stopped. Resume carries on where it left off.' };
    this.abort.abort();
  }

  get signal() { return this.abort.signal; }

  checkCancel() { if (this.signal.aborted) { const e = new Error('Cancelled'); e.cancelled = true; throw e; } }

  problem(path, err) {
    this.problems.push({ path, message: err && err.message ? err.message : String(err) });
  }

  skip(path, message) { this.skipped.push({ path, message }); }

  setPause(reason, until, message) {
    const p = this.state.pause;
    if (!p || p.reason !== reason || Math.abs((p.until || 0) - (until || 0)) > 30000) {
      this.state.pause = { reason, until: until || null, message };
      this.emitUpdate(true);
    }
  }

  clearPause(reason) {
    if (this.state.pause && (!reason || this.state.pause.reason === reason)) {
      this.state.pause = null;
      this.samples = [];
      this.emitUpdate(true);
    }
  }

  destNameForFolder(name) { return this.dst.provider === 'microsoft' ? F.oneDriveName(name) : name; }

  // Works out how one source file will be written at the destination.
  planFile(item) {
    if (item.isPackage) return { skip: 'OneNote notebooks can’t be copied as files' };
    if (item.canDownload === false) return { skip: 'The owner has turned off downloading for this file' };
    const toGoogle = this.dst.provider === 'google';
    let name = item.name;
    let exportMime = null;
    let targetMime = null;
    let mimeType = item.mimeType || 'application/octet-stream';
    if (this.src.provider === 'google' && F.isGoogleNative(item.mimeType)) {
      const exp = F.GOOGLE_EXPORT[item.mimeType];
      if (!exp) return { skip: F.GOOGLE_CANNOT_COPY[item.mimeType] || 'This kind of Google file can’t be copied' };
      exportMime = exp.mime;
      mimeType = exp.mime;
      if (toGoogle && item.mimeType !== F.MIME.gdraw) {
        targetMime = item.mimeType; // keeps it a Google Doc/Sheet/Slides in the other account
      } else if (!name.toLowerCase().endsWith(exp.ext)) {
        name += exp.ext;
      }
    } else if (toGoogle && this.opts.convertOffice) {
      const t = F.officeTarget(name);
      if (t) { targetMime = t; name = F.splitExt(name)[0]; }
    }
    if (!toGoogle) name = F.oneDriveName(name);
    return { name, exportMime, targetMime, mimeType };
  }

  async scan() {
    const folders = []; // { key, parentKey, name, path }
    const files = []; // { id, src, pk, path }
    const seen = new Set();
    let busy = 0; const waiting = [];
    const slot = async () => { while (busy >= SCAN_PARALLEL) await new Promise((r) => waiting.push(r)); busy++; };
    const free = () => { busy--; const r = waiting.shift(); if (r) r(); };
    const walk = async (item, parentKey, path) => {
      this.checkCancel();
      if (seen.has(item.id)) return;
      seen.add(item.id);
      if (item.isFolder) {
        const key = `f${folders.length + 1}`;
        folders.push({ key, parentKey, name: this.destNameForFolder(item.name), path: path + item.name + '/' });
        let children;
        try {
          await slot();
          try { children = await this.withWaits(() => this.src.list(item, { signal: this.signal })); } finally { free(); }
        } catch (err) {
          if (err.cancelled || err.stop) throw err;
          this.problem(path + item.name, err);
          return;
        }
        await Promise.all(children.map((c) => walk(c, key, path + item.name + '/')));
      } else {
        // The source file's own id, so a later scan of the same folders matches what the journal recorded.
        files.push({ id: String(item.id), src: item, pk: parentKey, path: path + item.name });
        this.state.filesTotal++;
        this.state.bytesTotal += item.size || 0;
        this.emitUpdate();
      }
    };
    await Promise.all(this.items.map((it) => walk(it, 'ROOT', '')));
    return { folders, files };
  }

  async ensureFolder(parent, name) {
    const existing = await this.dst.findByName(parent, name, { signal: this.signal });
    if (existing && existing.isFolder) return existing;
    let n = name;
    if (existing && this.dst.provider === 'microsoft') {
      for (let i = 2; i < 200; i++) {
        n = F.numbered(name, i);
        if (!await this.dst.findByName(parent, n, { signal: this.signal })) break;
      }
    }
    const made = await this.dst.createFolder(parent, n, { signal: this.signal });
    this.state.foldersMade++;
    return made;
  }

  // Waits for Google's daily cap to leave room for `bytes`, then holds that room for this upload.
  async takeBudget(bytes) {
    if (!this.budget) return null;
    for (;;) {
      const w = this.budget.waitMs(bytes);
      if (!w) { this.clearPause('daily-limit'); return this.budget.reserve(bytes); } // no await in between, so two uploads can't both take the same room
      const until = this.now() + w;
      this.setPause('daily-limit', until, 'Google Drive’s daily upload limit (about 750 GB a day) was reached.');
      await sleep(Math.min(w, MIN), this.signal);
    }
  }

  // Runs fn, waiting out dropped connections and busy servers; stops the copy on a full drive or expired sign-in.
  async withWaits(fn, { onDailyLimit } = {}) {
    let busy = 0;
    let offline = 0;
    for (;;) {
      this.checkCancel();
      try {
        const out = await fn();
        if (offline) this.clearPause('offline');
        return out;
      } catch (err) {
        const kind = classify(err);
        if (kind === 'cancelled' || err.stop) throw err;
        if (kind === 'storage-full') {
          throw this.stopAll('storage-full', 'The destination drive is full. Free up space or add storage, then press Resume.');
        }
        if (kind === 'signin') {
          throw this.stopAll('signin', 'An account needs signing in again. Open Accounts, sign in again, then press Resume.');
        }
        if (kind === 'daily-limit' && onDailyLimit) { await onDailyLimit(); continue; }
        if (kind === 'offline' && offline < this.opts.offlineRetries) {
          const wait = Math.min(this.opts.retryBaseMs * 2 ** Math.min(offline, 8), this.opts.maxWaitMs);
          offline++;
          this.setPause('offline', null, 'Waiting for the internet to come back.');
          await sleep(wait, this.signal);
          continue;
        }
        if (kind === 'busy' && busy < this.opts.busyRetries) {
          await sleep(Math.min(this.opts.retryBaseMs * 2 ** busy, this.opts.maxWaitMs), this.signal);
          busy++;
          continue;
        }
        if (offline) this.clearPause('offline');
        throw err;
      }
    }
  }

  stopAll(kind, message) {
    if (!this.stopInfo) this.stopInfo = { kind, message };
    this.abort.abort();
    return new StopError(kind, message);
  }

  async copyFile(entry, destParent) {
    const { src, path } = entry;
    const plan = this.planFile(src);
    if (plan.skip) return { skipped: plan.skip };
    let name = plan.name;
    let replaceId = null;
    let conflict = 'fail';
    const session = this.sessions.get(entry.id);
    if (!session) {
      const existing = await this.dst.findByName(destParent, name, { signal: this.signal });
      if (existing) {
        // A file the final check found missing or wrong is replaced on the next try.
        const mode = existing.isFolder ? 'rename' : (this.redo.has(entry.id) ? 'replace' : this.opts.conflict);
        if (mode === 'skip') {
          const same = !plan.exportMime && !plan.targetMime && src.size != null && existing.size != null;
          if (same && existing.size !== src.size) {
            return { skipped: `A file with this name is already there but its size is different (${fmtBytes(existing.size)} there, ${fmtBytes(src.size)} here). It was left as it is.` };
          }
          return { skipped: 'Already in the destination folder' };
        }
        const googleNativeInvolved = F.isGoogleNative(existing.mimeType) || !!plan.targetMime;
        if (mode === 'replace' && this.dst.provider === 'microsoft') conflict = 'replace';
        else if (mode === 'replace' && !googleNativeInvolved) replaceId = existing.id;
        else if (this.dst.provider === 'microsoft') conflict = 'rename';
        else {
          for (let i = 2; i < 500; i++) {
            const cand = F.numbered(name, i);
            if (!await this.dst.findByName(destParent, cand, { signal: this.signal })) { name = cand; break; }
          }
        }
      }
    }
    const hold = await this.takeBudget(src.size || 0);
    let sent = 0;
    let made = null;
    try {
      const reader = await this.src.openReader(src, { exportMime: plan.exportMime, signal: this.signal });
      if ((src.size || 0) !== reader.size) {
        this.state.bytesTotal += reader.size - (src.size || 0);
        src.size = reader.size;
      }
      made = await this.dst.upload(destParent, {
        name, size: reader.size, mimeType: plan.mimeType, targetMime: plan.targetMime, replaceId, conflict,
        modified: src.modified || null,
      }, prefetching(reader, this.dst.chunk || 10 * 1024 * 1024), {
        signal: this.signal,
        session,
        onSession: (url) => { this.sessions.set(entry.id, url); this.journal.session(entry.id, url); },
        onProgress: (d, earlier) => {
          sent += d; this.state.bytesDone += d;
          if (hold && !earlier) hold.use(d);
          this.emitUpdate();
        },
      });
    } catch (err) {
      this.state.bytesDone -= sent;
      throw err;
    } finally {
      if (hold) hold.release();
    }
    this.sessions.delete(entry.id);
    const converted = !!(plan.exportMime || plan.targetMime);
    return { copied: true, info: { n: (made && made.name) || name, s: converted ? null : (src.size || 0), d: made && made.id ? String(made.id) : null, x: converted ? 1 : 0 } };
  }

  async copyOne(entry, destParent) {
    const result = await this.withWaits(() => this.copyFile(entry, destParent), {
      onDailyLimit: async () => {
        if (this.budget) this.budget.hitLimit(); // takeBudget then waits before the next try
        else {
          // No budget to track: wait an hour and try again.
          this.setPause('daily-limit', this.now() + 60 * MIN, 'Google Drive’s daily upload limit was reached.');
          await sleep(60 * MIN, this.signal);
        }
      },
    });
    if (result.skipped) {
      this.skip(entry.path, result.skipped);
      this.state.filesSkipped++;
      this.state.bytesDone += entry.src.size || 0;
      this.journal.done(entry.id, 's', { m: result.skipped });
      this.doneMap.set(entry.id, { k: 's', m: result.skipped });
    } else {
      this.state.filesDone++;
      this.journal.done(entry.id, 'c', result.info);
      this.doneMap.set(entry.id, { k: 'c', ...result.info });
    }
    this.redo.delete(entry.id);
  }

  // Scans and makes the destination folders, or picks up the list saved by an earlier run.
  async prepare() {
    const saved = this.journal.load();
    for (const [id, url] of saved.sessions) this.sessions.set(id, url);
    this.redo = saved.redo || new Set();
    if (saved.files) return { ...saved.files, done: saved.done };

    this.state.status = 'scanning';
    this.emitUpdate(true);
    const scan = await this.scan();

    if (this.dst.freeSpace) {
      const free = await this.dst.freeSpace({ signal: this.signal });
      if (free != null && free < this.state.bytesTotal) {
        this.state.warning = `The destination has ${fmtBytes(free)} free and this copy is ${fmtBytes(this.state.bytesTotal)}. ` +
          'Files already there are skipped, but if it fills up the copy stops until you free up space.';
      }
    }

    this.state.status = 'copying';
    this.emitUpdate(true);
    const refs = { ROOT: this.destFolder };
    const depth = new Map([['ROOT', -1]]);
    const levels = [];
    for (const f of scan.folders) { // parents come before their children in scan.folders
      const d = (depth.get(f.parentKey) ?? 0) + 1;
      depth.set(f.key, d);
      (levels[d] = levels[d] || []).push(f);
    }
    for (const level of levels) {
      await pool(level || [], SCAN_PARALLEL, async (f) => {
        this.checkCancel();
        if (!refs[f.parentKey]) return;
        try {
          refs[f.key] = await this.withWaits(() => this.ensureFolder(refs[f.parentKey], f.name));
        } catch (err) {
          if (err.cancelled || err.stop) throw err;
          this.problem(f.path, err);
        }
        this.emitUpdate();
      });
    }
    const files = [];
    for (const f of scan.files) {
      if (!refs[f.pk]) {
        this.problem(f.path, new Error('Its folder could not be made at the destination'));
        continue;
      }
      files.push(f);
    }
    const folders = {};
    for (const k of new Set(files.map((f) => f.pk))) folders[k] = refs[k];
    const out = { folders, files };
    if (!this.problems.length) this.journal.saveFiles(out); // with problems, the next run scans again
    return { ...out, done: new Map() };
  }

  // Final check: lists each destination folder once and makes sure every copied file is there,
  // with the same size unless it was converted between formats.
  async verify() {
    const s = this.state;
    const { folders, files } = this.plan;
    s.status = 'verifying';
    s.current = [];
    const check = { checked: 0, ok: 0, missing: 0, different: 0, notChecked: 0,
      srcFiles: files.length, srcBytes: 0, dstFiles: 0, dstBytes: 0 };
    s.check = check;
    this.emitUpdate(true);
    const byFolder = new Map();
    for (const f of files) {
      check.srcBytes += f.src.size || 0;
      const d = this.doneMap.get(f.id);
      if (!d || d.k !== 'c') continue;
      if (!byFolder.has(f.pk)) byFolder.set(f.pk, []);
      byFolder.get(f.pk).push(f);
    }
    for (const [pk, list] of byFolder) {
      this.checkCancel();
      let items;
      try {
        items = await this.withWaits(() => this.dst.list(folders[pk], { signal: this.signal }));
      } catch (err) {
        if (err.cancelled || err.stop) throw err;
        check.notChecked += list.length;
        for (const f of list) this.checkNotes.set(f.id, 'Could not be checked: ' + (err.message || err));
        continue;
      }
      const byId = new Map(); const byName = new Map();
      for (const it of items) { if (it.isFolder) continue; byId.set(String(it.id), it); byName.set(it.name, it); }
      for (const f of list) {
        const d = this.doneMap.get(f.id);
        const hit = (d.d && byId.get(d.d)) || byName.get(d.n || this.planFile(f.src).name);
        check.checked++;
        if (!hit) {
          check.missing++;
          this.problem(f.path, new Error('The final check could not find this file at the destination. Try again copies it again.'));
          this.markRedo(f.id);
          continue;
        }
        check.dstFiles++;
        check.dstBytes += hit.size || 0;
        if (!d.x && d.s != null && hit.size != null && hit.size !== (f.src.size || 0)) {
          check.different++;
          this.problem(f.path, new Error(`The final check found a different size at the destination (${fmtBytes(hit.size)} there, ${fmtBytes(f.src.size || 0)} here). Try again copies it again.`));
          this.markRedo(f.id);
          continue;
        }
        check.ok++;
      }
      this.emitUpdate();
    }
    this.emitUpdate(true);
  }

  markRedo(id) {
    this.journal.redo(id);
    this.doneMap.delete(id);
    this.redo.add(id);
    this.state.filesDone = Math.max(0, this.state.filesDone - 1);
  }

  // Everything this copy knows, one row per file, for the finish report.
  reportRows() {
    const rows = [];
    const problemByPath = new Map(this.problems.map((p) => [p.path, p.message]));
    const files = this.plan ? this.plan.files : [];
    const seen = new Set();
    for (const f of files) {
      seen.add(f.path);
      const d = this.doneMap.get(f.id);
      const size = f.src.size || 0;
      if (problemByPath.has(f.path)) rows.push({ status: 'Problem', path: f.path, size, note: problemByPath.get(f.path) });
      else if (d && d.k === 'c') rows.push({ status: 'Copied', path: f.path, size, note: this.checkNotes.get(f.id) || (d.x ? 'Converted, so the size can differ' : '') });
      else if (d && d.k === 's') rows.push({ status: 'Skipped', path: f.path, size, note: d.m || 'Skipped' });
      else rows.push({ status: 'Not copied yet', path: f.path, size, note: '' });
    }
    for (const p of this.problems) if (!seen.has(p.path)) rows.push({ status: 'Problem', path: p.path || '(whole copy)', size: null, note: p.message });
    for (const sk of this.skipped) if (!seen.has(sk.path)) rows.push({ status: 'Skipped', path: sk.path, size: null, note: sk.message });
    return rows;
  }

  reportCsv() {
    const esc = (v) => {
      const t = v == null ? '' : String(v);
      const safe = /^[=+\-@\t\r]/.test(t) ? "'" + t : t; // keep Excel from treating names as formulas
      return /[",\r\n]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
    };
    const s = this.state; const c = s.check;
    const lines = [
      ['GH Transfer finish report'],
      ['Copy', this.label || ''],
      ['From', this.route ? this.route.from : ''],
      ['To', this.route ? this.route.to : ''],
      ['Finished', new Date(s.finishedAt || this.now()).toLocaleString()],
      ['Result', { done: 'Done', problems: 'Finished with problems', stopped: 'Stopped', failed: 'Failed' }[s.status] || s.status],
      ['Files copied', s.filesDone], ['Files skipped', s.filesSkipped], ['Problems', this.problems.length],
    ];
    if (c) {
      lines.push(['Source', `${c.srcFiles} files, ${fmtBytes(c.srcBytes)}`]);
      lines.push(['Final check', `${c.ok} of ${c.checked} copied files found with the right size, ${c.missing} missing, ${c.different} different, ${c.notChecked} not checked`]);
      lines.push(['Destination (copied files)', `${c.dstFiles} files, ${fmtBytes(c.dstBytes)}`]);
    }
    lines.push([]);
    lines.push(['Status', 'Path', 'Size', 'Bytes', 'Note']);
    for (const r of this.reportRows()) lines.push([r.status, r.path, r.size == null ? '' : fmtBytes(r.size), r.size == null ? '' : r.size, r.note]);
    return '﻿' + lines.map((l) => l.map(esc).join(',')).join('\r\n') + '\r\n';
  }

  async run() {
    this.state.startedAt = this.now();
    this.state.finishedAt = null;
    this.state.status = 'copying';
    this.journal.setStatus('running', { startedAt: this.state.startedAt });
    this.emitUpdate(true);
    try {
      const { folders, files, done } = await this.prepare();
      this.doneMap = done;
      this.plan = { folders, files };
      this.state.check = null;
      // Count what earlier runs already finished.
      const s = this.state;
      s.filesTotal = files.length;
      s.bytesTotal = files.reduce((a, f) => a + (f.src.size || 0), 0);
      s.bytesDone = 0; s.filesDone = 0; s.filesSkipped = 0; s.filesBefore = 0;
      const todo = [];
      for (const f of files) {
        if (done.has(f.id)) {
          s.filesBefore++;
          if (done.get(f.id).k === 's') s.filesSkipped++; else s.filesDone++;
          s.bytesDone += f.src.size || 0;
        } else todo.push(f);
      }
      s.status = 'copying';
      this.samples = [];
      this.emitUpdate(true);

      let i = 0;
      const worker = async () => {
        while (i < todo.length) {
          if (this.signal.aborted) return;
          const entry = todo[i++];
          s.current.push(entry.path);
          this.emitUpdate();
          try {
            await this.copyOne(entry, folders[entry.pk]);
          } catch (err) {
            if (err.cancelled || err.stop || this.signal.aborted) return;
            this.problem(entry.path, err);
          } finally {
            s.current = s.current.filter((p) => p !== entry.path);
            this.emitUpdate();
          }
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, this.opts.concurrency) }, worker));
      if (!this.signal.aborted && this.opts.verify !== false) await this.verify();
      if (this.signal.aborted) s.status = 'stopped';
      else s.status = this.problems.length ? 'problems' : 'done';
    } catch (err) {
      if (err.cancelled || err.stop || this.signal.aborted) this.state.status = 'stopped';
      else { this.state.status = 'failed'; this.problem('', err); }
    }
    if (this.budget) this.budget.flush();
    if (this.state.status === 'stopped') this.state.stopped = this.stopInfo || { kind: 'user', message: 'Stopped.' };
    this.state.pause = null;
    this.state.current = [];
    this.state.finishedAt = this.now();
    this.journal.setStatus(this.state.status, { stopped: this.state.stopped, finishedAt: this.state.finishedAt });
    this.emitUpdate(true);
    return this.snapshot();
  }
}

// Sizes the way Windows shows them (1 KB = 1024 bytes), so they match File Explorer and the app window.
function fmtBytes(n) {
  const u = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(n < 10 ? 1 : 0) : n} ${u[i]}`;
}

module.exports = { TransferJob, fmtBytes };
