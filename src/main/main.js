'use strict';
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, shell, safeStorage, dialog, powerSaveBlocker } = require('electron');
const { Account } = require('../core/accounts');
const { GoogleDrive } = require('../core/google');
const { OneDrive } = require('../core/onedrive');
const { TransferJob } = require('../core/transfer');
const { FileJournal } = require('../core/journal');
const { UploadBudget } = require('../core/limits');
const oauth = require('../core/oauth');
const { createUpdater } = require('./updater');

// Test mode (only when started with GHT_TEST_CONFIG): points the app at local stand-in servers.
const TEST = process.env.GHT_TEST_CONFIG ? JSON.parse(fs.readFileSync(process.env.GHT_TEST_CONFIG, 'utf8')) : null;
if (TEST && TEST.userData) app.setPath('userData', TEST.userData);

const HELP_LINKS = {
  googleConsole: 'https://console.cloud.google.com/apis/credentials',
  entra: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
};

let win = null;
const file = (n) => path.join(app.getPath('userData'), n);

// ---------- storage ----------
function enc(s) {
  if (!s) return '';
  if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(s).toString('base64');
  return 'raw:' + Buffer.from(s, 'utf8').toString('base64');
}
function dec(s) {
  if (!s) return '';
  try {
    if (s.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(s.slice(4), 'base64'));
    if (s.startsWith('raw:')) return Buffer.from(s.slice(4), 'base64').toString('utf8');
  } catch (_) { /* unreadable */ }
  return '';
}
function readJson(n, fallback) { try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch (_) { return fallback; } }
function writeJson(n, data) {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  const tmp = file(n) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file(n));
}

const DEFAULT_SETTINGS = { googleClientId: '', googleClientSecret: '', microsoftClientId: '', conflict: 'skip', convertOffice: false };
let settings = { ...DEFAULT_SETTINGS };
function loadSettings() {
  const s = readJson('settings.json', {});
  settings = { ...DEFAULT_SETTINGS, ...s, googleClientSecret: dec(s.googleClientSecret) };
}
function saveSettings() { writeJson('settings.json', { ...settings, googleClientSecret: enc(settings.googleClientSecret) }); }

const accounts = new Map();
function saveAccounts() {
  if (TEST) return;
  const list = [...accounts.values()].map((a) => ({
    ...a.info(), tenant: a.tenant || '',
    tokens: { refresh: enc(a.tokens.refresh), access: enc(a.tokens.access), expiresAt: a.tokens.expiresAt },
  }));
  writeJson('accounts.json', list);
}
function makeAccount(data) {
  const opts = { getSettings: () => settings, onTokens: () => saveAccounts() };
  if (TEST) opts.refreshers = { google: async (s, t) => t, microsoft: async (s, t) => t };
  return new Account(data, opts);
}
function loadAccounts() {
  if (TEST) {
    for (const a of TEST.accounts) accounts.set(a.id, makeAccount({ ...a, tokens: { access: 'tok-1', refresh: 'r', expiresAt: Date.now() + 864e5 } }));
    return;
  }
  for (const a of readJson('accounts.json', [])) {
    accounts.set(a.id, makeAccount({
      ...a, tokens: { refresh: dec(a.tokens.refresh), access: dec(a.tokens.access), expiresAt: a.tokens.expiresAt || 0 },
    }));
  }
}

const drives = new Map();
function driveFor(accountId) {
  const acc = accounts.get(accountId);
  if (!acc) throw new Error('That account is no longer signed in.');
  if (!drives.has(accountId)) {
    const d = acc.provider === 'google'
      ? new GoogleDrive(acc, TEST ? TEST.google : {})
      : new OneDrive(acc, TEST ? TEST.graph : {});
    drives.set(accountId, d);
  }
  return drives.get(accountId);
}

// ---------- transfers ----------
// Each copy keeps a journal in userData/jobs/<id>, so it carries on after the app closes or the PC restarts.
const jobs = new Map(); // id -> TransferJob
const queue = [];
let running = null;
let blocker = null;
let quitting = false;

function send(channel, payload) { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); }
const jobsDir = () => file('jobs');
const journalFor = (id) => new FileJournal(path.join(jobsDir(), id));

// Google's upload cap, counted per Google account, kept across restarts.
const budgets = new Map();
function budgetFor(accountId) {
  if (!budgets.has(accountId)) {
    const opts = TEST && TEST.budget ? TEST.budget : {};
    budgets.set(accountId, new UploadBudget({
      ...opts,
      load: () => readJson('upload-ledger.json', {})[accountId],
      save: (d) => { const all = readJson('upload-ledger.json', {}); all[accountId] = d; writeJson('upload-ledger.json', all); },
    }));
  }
  return budgets.get(accountId);
}

let updater = null;
const busy = () => !!running || queue.length > 0;

function startNext() {
  if (running || !queue.length) {
    if (!running && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
    if (!running && updater) updater.maybeInstall(); // an update waiting for copies to finish
    return;
  }
  running = queue.shift();
  // Keeps Windows from sleeping while a copy runs (closing the lid can still sleep a laptop).
  if (blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
  const job = running;
  job.run().then((r) => {
    if (quitting) return;
    if (job.plan) {
      try { r.reportPath = job.state.reportPath = writeReport(job); } catch (err) { console.error('report', err); }
      push(job);
    }
    const { problems, skipped, current, ...last } = r;
    job.journal.setStatus(r.status, { last });
  }).finally(() => { running = null; startNext(); });
}

// Saves the finish report (a spreadsheet of every file) in Documents\GH Transfer reports.
function reportsDir() { return (TEST && TEST.reportsDir) || path.join(app.getPath('documents'), 'GH Transfer reports'); }
function writeReport(job) {
  const dir = reportsDir();
  fs.mkdirSync(dir, { recursive: true });
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
  const what = String((job.meta && job.meta.what) || 'copy').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 60).trim();
  const out = path.join(dir, `${stamp} ${what}.csv`);
  fs.writeFileSync(out, job.reportCsv());
  return out;
}

function push(job) { send('transfer:update', { ...job.snapshot(), ...job.meta }); }

// Builds a copy from its saved plan. Throws if an account is no longer signed in.
function jobFromPlan(plan) {
  const job = new TransferJob({
    id: plan.id,
    source: { drive: driveFor(plan.srcAccountId), items: plan.items },
    dest: { drive: driveFor(plan.dstAccountId), folder: plan.folder },
    options: plan.options,
    journal: journalFor(plan.id),
    budget: accounts.get(plan.dstAccountId).provider === 'google' ? budgetFor(plan.dstAccountId) : null,
  });
  job.meta = plan.meta;
  job.label = plan.meta.what;
  job.route = { from: plan.meta.from, to: plan.meta.to };
  job.on('update', (snap) => send('transfer:update', { ...snap, ...job.meta }));
  return job;
}

function enqueue(job) {
  job.journal.setStatus('queued');
  jobs.set(job.id, job);
  queue.push(job);
  push(job);
  startNext();
}

// A copy that can't run now (for example its account was removed) still shows, with what it last did.
function placeholder(plan, message) {
  const job = new TransferJob({ id: plan.id, source: { drive: { provider: '' } }, dest: { drive: { provider: '' } }, journal: journalFor(plan.id) });
  job.meta = plan.meta;
  Object.assign(job.state, plan.last || {}, { id: plan.id, status: plan.status === 'done' ? 'done' : 'stopped', pause: null, current: [] });
  if (message) job.state.stopped = { kind: 'account', message };
  job.placeholder = true;
  return job;
}

function loadSavedJobs() {
  let ids = [];
  try { ids = fs.readdirSync(jobsDir()); } catch (_) { return; }
  const plans = ids.map((id) => journalFor(id).readPlan()).filter((p) => p && p.id && p.meta);
  plans.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  for (const plan of plans) {
    const unfinished = ['queued', 'running'].includes(plan.status);
    let job;
    try { job = jobFromPlan(plan); } catch (err) {
      jobs.set(plan.id, placeholder(plan, 'An account this copy uses is no longer signed in. Add it again, then press Resume.'));
      continue;
    }
    if (unfinished) { enqueue(job); continue; } // the app closed or the PC restarted mid-copy: carry on
    Object.assign(job.state, plan.last || {}, { id: plan.id, status: plan.status, pause: null, current: [] });
    jobs.set(plan.id, job);
  }
}

function describe(acc) {
  return `${acc.provider === 'google' ? 'Google Drive' : 'OneDrive'} (${acc.email || acc.name})`;
}

// ---------- IPC ----------
function handle(name, fn) {
  ipcMain.handle(name, async (_e, ...args) => {
    try { return { ok: true, value: await fn(...args) }; } catch (err) { return { ok: false, error: err.message || String(err) }; }
  });
}

function registerIpc() {
  handle('app:info', () => ({ version: app.getVersion(), test: !!TEST, packaged: app.isPackaged }));
  handle('update:status', () => updater.status());
  handle('update:check', () => updater.check());
  handle('update:download', () => updater.download());
  handle('update:install', () => updater.install());
  handle('app:openHelp', (key) => { if (HELP_LINKS[key]) shell.openExternal(HELP_LINKS[key]); });
  handle('settings:get', () => ({ ...settings }));
  handle('settings:save', (s) => {
    const keys = Object.keys(DEFAULT_SETTINGS);
    for (const k of keys) if (k in s) settings[k] = typeof s[k] === 'string' ? s[k].trim() : s[k];
    if (!['skip', 'rename', 'replace'].includes(settings.conflict)) settings.conflict = 'skip';
    saveSettings();
    return { ...settings };
  });
  handle('accounts:list', () => [...accounts.values()].map((a) => a.info()));
  handle('accounts:add', async (provider, loginHint) => {
    const openUrl = (u) => shell.openExternal(u);
    const data = provider === 'google'
      ? await oauth.googleSignIn({ clientId: settings.googleClientId, clientSecret: settings.googleClientSecret, openUrl, loginHint })
      : await oauth.microsoftSignIn({ clientId: settings.microsoftClientId, openUrl, loginHint });
    const existing = accounts.get(data.id);
    if (existing) {
      if (!data.tokens.refresh) data.tokens.refresh = existing.tokens.refresh;
      existing.tokens = data.tokens; existing.needsSignIn = false; Object.assign(existing, { email: data.email, name: data.name });
    } else {
      accounts.set(data.id, makeAccount(data));
    }
    drives.delete(data.id);
    saveAccounts();
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
    return accounts.get(data.id).info();
  });
  handle('accounts:remove', (id) => {
    const busy = [running, ...queue].filter(Boolean).some((j) => j.meta.srcAccountId === id || j.meta.dstAccountId === id);
    if (busy) throw new Error('This account is in use by a copy that is running or waiting. Stop that copy first.');
    accounts.delete(id); drives.delete(id); saveAccounts();
    return true;
  });
  handle('drive:roots', (accountId) => driveFor(accountId).roots());
  handle('drive:list', (accountId, folder) => driveFor(accountId).list(folder));
  handle('drive:mkdir', (accountId, parent, name) => driveFor(accountId).createFolder(parent, name));
  handle('transfer:start', ({ srcAccountId, items, dstAccountId, folder, folderPath }) => {
    const src = accounts.get(srcAccountId); const dst = accounts.get(dstAccountId);
    if (!src || !dst) throw new Error('Please pick an account on both sides.');
    if (!items || !items.length) throw new Error('Pick at least one file or folder to copy.');
    const first = items[0].name;
    const what = items.length === 1 ? first : `${first} and ${items.length - 1} more`;
    const id = `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const plan = {
      id, createdAt: Date.now(), srcAccountId, dstAccountId, items, folder,
      options: { conflict: settings.conflict, convertOffice: settings.convertOffice },
      meta: { srcAccountId, dstAccountId, what, from: describe(src), to: `${describe(dst)} › ${folderPath || folder.name || 'My files'}` },
      status: 'queued',
    };
    journalFor(id).writePlan(plan);
    enqueue(jobFromPlan(plan));
    return id;
  });
  handle('transfer:list', () => [...jobs.values()].map((j) => ({ ...j.snapshot(), ...j.meta })));
  handle('transfer:details', (id) => {
    const job = jobs.get(id);
    return job ? job.details() : { problems: [], skipped: [] };
  });
  handle('transfer:openReport', async (id) => {
    const job = jobs.get(id);
    const p = job && job.state.reportPath;
    if (p && fs.existsSync(p)) { const err = await shell.openPath(p); if (err) throw new Error(err); return true; }
    fs.mkdirSync(reportsDir(), { recursive: true });
    await shell.openPath(reportsDir());
    return false;
  });
  handle('transfer:cancel', (id) => {
    const job = jobs.get(id);
    if (!job) return false;
    const qi = queue.indexOf(job);
    if (qi >= 0) {
      queue.splice(qi, 1);
      job.state.status = 'stopped';
      job.state.stopped = { kind: 'user', message: 'Stopped before it started. Resume starts it.' };
      job.journal.setStatus('stopped');
      push(job);
    } else job.cancel();
    return true;
  });
  // Resume a stopped copy, or try again the files that had problems. Finished files are not copied again.
  handle('transfer:resume', (id) => {
    const old = jobs.get(id);
    if (!old) throw new Error('That copy is no longer listed.');
    if (running === old || queue.includes(old)) return id;
    const plan = old.journal.readPlan();
    if (!plan) throw new Error('This copy’s saved progress is missing. Start it again; files already copied are skipped.');
    const job = jobFromPlan(plan);
    enqueue(job);
    return id;
  });
  handle('transfer:clear', () => {
    // Removes finished copies from the list. Stopped copies stay, so they can still be resumed.
    for (const [id, j] of jobs) {
      if (!['done', 'problems'].includes(j.state.status) || running === j || queue.includes(j)) continue;
      jobs.delete(id);
      try { j.journal.remove(); } catch (_) { /* ignore */ }
    }
    return true;
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: TEST?.width || 1320, height: TEST?.height || 820, minWidth: 980, minHeight: 600,
    title: 'GH Transfer', icon: path.join(__dirname, '../renderer/icon.png'), autoHideMenuBar: true,
    backgroundColor: '#f4f6fb', show: !TEST?.hidden,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    if (!running || TEST) return;
    const pick = dialog.showMessageBoxSync(win, {
      type: 'warning', buttons: ['Keep copying', 'Close'], defaultId: 0, cancelId: 0,
      message: 'A copy is still running.',
      detail: 'If you close GH Transfer, the copy pauses. It carries on where it left off the next time you open GH Transfer. Files already copied stay where they are.',
    });
    if (pick === 0) e.preventDefault();
    else quitting = true; // the journal still says "running", so it carries on next time
  });
  if (TEST && TEST.script) win.webContents.once('did-finish-load', () => require(TEST.script)({ win, app }));
}

const single = app.requestSingleInstanceLock();
if (!single) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    loadSettings();
    loadAccounts();
    updater = createUpdater({
      app, send, isBusy: busy, test: TEST && TEST.updates,
      onInstall: () => { quitting = true; for (const b of budgets.values()) b.flush(); },
    });
    registerIpc();
    loadSavedJobs();
    createWindow();
    if (!TEST || TEST.updates) updater.start();
  });
  app.on('before-quit', () => { for (const b of budgets.values()) b.flush(); });
  app.on('window-all-closed', () => app.quit());
}
