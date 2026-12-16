'use strict';
// A copy's notebook on disk, so it can carry on after the app closes, the PC restarts or a stop.
//   plan.json  - what was asked (accounts, items, destination, settings)
//   files.json - every file to copy and its destination folder (written once folders are made)
//   log.jsonl  - one line per finished file and per started upload
const fs = require('fs');
const path = require('path');

class FileJournal {
  constructor(dir) { this.dir = dir; fs.mkdirSync(dir, { recursive: true }); }
  p(n) { return path.join(this.dir, n); }

  readPlan() { try { return JSON.parse(fs.readFileSync(this.p('plan.json'), 'utf8')); } catch (_) { return null; } }
  writePlan(plan) {
    const tmp = this.p('plan.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify(plan));
    fs.renameSync(tmp, this.p('plan.json'));
  }
  setStatus(status, extra = {}) {
    const plan = this.readPlan() || {};
    this.writePlan({ ...plan, ...extra, status, updatedAt: Date.now() });
  }

  load() {
    let files = null;
    try { files = JSON.parse(fs.readFileSync(this.p('files.json'), 'utf8')); } catch (_) { files = null; }
    const done = new Map(); // id -> { k: 'c' (copied) or 's' (skipped), m: why skipped, n/s/d: name, size, id at the destination }
    const redo = new Set(); // copied files the final check found missing or a different size
    const sessions = new Map();
    let text = '';
    try { text = fs.readFileSync(this.p('log.jsonl'), 'utf8'); } catch (_) { /* new */ }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch (_) { continue; } // a half-written last line
      if (e.t === 'done') { done.set(e.id, { k: e.k || 'c', m: e.m, n: e.n, s: e.s, d: e.d }); sessions.delete(e.id); redo.delete(e.id); }
      else if (e.t === 'redo') { done.delete(e.id); redo.add(e.id); } else if (e.t === 'session') sessions.set(e.id, e.url);
    }
    return { files, done, sessions, redo };
  }

  saveFiles(files) {
    const tmp = this.p('files.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify(files));
    fs.renameSync(tmp, this.p('files.json'));
  }
  log(e) { fs.appendFileSync(this.p('log.jsonl'), JSON.stringify(e) + '\n'); }
  done(id, k = 'c', info = {}) { this.log({ t: 'done', id, k, ...info }); }
  redo(id) { this.log({ t: 'redo', id }); }
  session(id, url) { this.log({ t: 'session', id, url }); }
  remove() { fs.rmSync(this.dir, { recursive: true, force: true }); }
}

// Same interface, kept in memory (used when nothing should be saved, and in tests).
class MemoryJournal {
  constructor() { this.files = null; this.done_ = new Map(); this.sessions = new Map(); this.redo_ = new Set(); }
  load() { return { files: this.files, done: new Map(this.done_), sessions: new Map(this.sessions), redo: new Set(this.redo_) }; }
  saveFiles(f) { this.files = JSON.parse(JSON.stringify(f)); }
  done(id, k = 'c', info = {}) { this.done_.set(id, { k, ...info }); this.sessions.delete(id); this.redo_.delete(id); }
  redo(id) { this.done_.delete(id); this.redo_.add(id); }
  session(id, url) { this.sessions.set(id, url); }
  setStatus() {}
  remove() {}
}

module.exports = { FileJournal, MemoryJournal };
