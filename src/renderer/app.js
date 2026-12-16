'use strict';
/* global ght */
const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

let accounts = [];
let settings = {};
const jobs = new Map();

function toast(msg, ms = 3500) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), ms);
}
function fmtSize(n) {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB']; let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
}
function fmtDate(s) {
  if (!s) return '';
  const d = new Date(s);
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
const provName = (p) => (p === 'google' ? 'Google Drive' : 'OneDrive');

const SVG = {
  folder: '<svg class="ico" viewBox="0 0 24 24"><path fill="#f59e0b" d="M10 4l2 2h8a2 2 0 012 2v10a2 2 0 01-2 2H4a2 2 0 01-2-2V6a2 2 0 012-2h6z"/></svg>',
  file: '<svg class="ico" viewBox="0 0 24 24"><path fill="#94a3b8" d="M6 2h8l6 6v12a2 2 0 01-2 2H6a2 2 0 01-2-2V4a2 2 0 012-2z"/><path fill="#cbd5e1" d="M14 2v6h6"/></svg>',
  gdoc: '<svg class="ico" viewBox="0 0 24 24"><rect x="4" y="2" width="16" height="20" rx="2" fill="#2563eb"/><path d="M8 8h8M8 12h8M8 16h5" stroke="#fff" stroke-width="1.6"/></svg>',
  gsheet: '<svg class="ico" viewBox="0 0 24 24"><rect x="4" y="2" width="16" height="20" rx="2" fill="#16a34a"/><path d="M8 8h8v9H8zM8 12.5h8M12 8v9" stroke="#fff" stroke-width="1.4" fill="none"/></svg>',
  gslides: '<svg class="ico" viewBox="0 0 24 24"><rect x="4" y="2" width="16" height="20" rx="2" fill="#f59e0b"/><rect x="7.5" y="8" width="9" height="7" fill="none" stroke="#fff" stroke-width="1.6"/></svg>',
};
function iconFor(it) {
  if (it.isFolder || it.isPackage) return SVG.folder;
  if (it.mimeType === 'application/vnd.google-apps.document') return SVG.gdoc;
  if (it.mimeType === 'application/vnd.google-apps.spreadsheet') return SVG.gsheet;
  if (it.mimeType === 'application/vnd.google-apps.presentation') return SVG.gslides;
  return SVG.file;
}

// ---------------- Panes ----------------
class Pane {
  constructor(root, side) {
    this.root = root; this.side = side;
    root.appendChild($('#paneTpl').content.cloneNode(true));
    this.acct = $('.acct', root); this.loc = $('.loc', root); this.crumbs = $('.crumbs', root);
    this.avatar = $('.avatar', root); this.prov = $('.prov', root);
    this.listEl = $('.list', root); this.all = $('.all', root); this.selinfo = $('.selinfo', root);
    this.accountId = ''; this.roots = []; this.stack = []; this.items = []; this.selected = new Set(); this.loadToken = 0;
    this.acct.addEventListener('change', () => {
      if (this.acct.value === '__add') { this.fillAccounts(); openAccounts(); return; }
      this.setAccount(this.acct.value);
    });
    this.loc.addEventListener('change', () => {
      const r = this.roots[Number(this.loc.value)];
      if (r) { this.stack = [r]; this.load(); }
    });
    $('.up', root).addEventListener('click', () => { if (this.stack.length > 1) { this.stack.pop(); this.load(); } });
    $('.refresh', root).addEventListener('click', () => this.load());
    $('.newfolder', root).addEventListener('click', () => this.newFolder());
    this.all.addEventListener('change', () => {
      this.selected = new Set(this.all.checked ? this.items.map((i) => i.id) : []);
      this.renderList(); updateButtons();
    });
  }

  get folder() { return this.stack[this.stack.length - 1] || null; }
  get account() { return accounts.find((a) => a.id === this.accountId) || null; }
  get writable() { return !!this.folder && !this.stack[0].virtual && !this.folder.virtual; }

  fillAccounts() {
    this.acct.textContent = '';
    if (!accounts.length) this.acct.appendChild(new Option('No accounts yet', ''));
    for (const a of accounts) this.acct.appendChild(new Option(`${a.email || a.name}${a.kind === 'work' ? ' (work)' : ''}`, a.id));
    this.acct.appendChild(new Option('+ Add an account…', '__add'));
    this.acct.value = this.accountId || '';
    const a = this.account;
    this.avatar.className = 'avatar' + (a ? ' ' + a.provider : '');
    this.avatar.textContent = a ? (a.provider === 'google' ? 'G' : 'M') : '?';
    this.prov.textContent = a ? provName(a.provider) : 'No account';
  }

  async setAccount(id) {
    this.accountId = id; this.roots = []; this.stack = []; this.items = []; this.selected.clear();
    this.fillAccounts(); this.loc.textContent = '';
    if (!id) { this.renderList(); updateButtons(); return; }
    this.status('loading', 'Opening…');
    try {
      this.roots = await ght.roots(id);
      this.roots.forEach((r, i) => this.loc.appendChild(new Option(r.name, String(i))));
      this.stack = [this.roots[0]];
      await this.load();
    } catch (err) { this.status('err', err.message); }
    updateButtons();
  }

  status(cls, text) { this.listEl.textContent = ''; this.listEl.appendChild(el('div', cls, text)); }

  async load() {
    const token = ++this.loadToken;
    this.selected.clear(); this.all.checked = false; this.renderCrumbs();
    if (!this.folder) return;
    this.status('loading', 'Loading…');
    updateButtons();
    try {
      const items = await ght.list(this.accountId, this.folder);
      if (token !== this.loadToken) return;
      this.items = items;
      this.renderList();
    } catch (err) {
      if (token === this.loadToken) { this.items = []; this.status('err', err.message); }
    }
    updateButtons();
  }

  renderCrumbs() {
    this.crumbs.textContent = '';
    this.stack.forEach((f, i) => {
      if (i) this.crumbs.appendChild(document.createTextNode(' › '));
      if (i < this.stack.length - 1) {
        const a = el('a', null, f.name); a.addEventListener('click', () => { this.stack = this.stack.slice(0, i + 1); this.load(); });
        this.crumbs.appendChild(a);
      } else this.crumbs.appendChild(el('span', null, f.name));
    });
    $('.up', this.root).disabled = this.stack.length <= 1;
    $('.newfolder', this.root).disabled = !this.writable;
  }

  pathText() { return this.stack.map((f) => f.name).join(' / '); }

  renderList() {
    this.listEl.textContent = '';
    if (!this.accountId) { this.listEl.appendChild(el('div', 'empty', 'Pick an account above.')); this.renderSel(); return; }
    if (!this.items.length) { this.listEl.appendChild(el('div', 'empty', 'This folder is empty.')); this.renderSel(); return; }
    for (const it of this.items) {
      const row = el('div', 'row-item' + (it.isFolder ? ' folder' : '') + (this.selected.has(it.id) ? ' sel' : ''));
      const nm = el('label', 'nm');
      const cb = el('input'); cb.type = 'checkbox'; cb.checked = this.selected.has(it.id);
      cb.addEventListener('click', (e) => e.stopPropagation());
      cb.addEventListener('change', () => { this.toggle(it.id, cb.checked); });
      nm.appendChild(cb);
      nm.insertAdjacentHTML('beforeend', iconFor(it));
      nm.appendChild(el('span', null, it.name));
      nm.title = it.name;
      row.appendChild(nm);
      row.appendChild(el('span', 'sz', it.isFolder ? '' : fmtSize(it.size)));
      row.appendChild(el('span', 'dt', fmtDate(it.modified)));
      row.addEventListener('click', (e) => { if (e.target.tagName !== 'INPUT') this.toggle(it.id, !this.selected.has(it.id)); });
      row.addEventListener('dblclick', () => { if (it.isFolder) { this.stack.push(it); this.load(); } });
      this.listEl.appendChild(row);
    }
    this.renderSel();
  }

  toggle(id, on) {
    if (on) this.selected.add(id); else this.selected.delete(id);
    this.renderList(); updateButtons();
  }

  renderSel() {
    const n = this.selected.size;
    const bytes = this.items.filter((i) => this.selected.has(i.id)).reduce((a, i) => a + (i.size || 0), 0);
    this.selinfo.textContent = n ? `${n} ticked${bytes ? ' · ' + fmtSize(bytes) : ''}` : 'Double-click a folder to open it';
    this.selinfo.classList.toggle('on', n > 0);
    this.all.checked = n > 0 && n === this.items.length;
  }

  selectedItems() { return this.items.filter((i) => this.selected.has(i.id)); }

  async newFolder() {
    const name = await prompt('New folder', '');
    if (!name) return;
    try { await ght.mkdir(this.accountId, this.folder, name); await this.load(); } catch (err) { toast(err.message, 6000); }
  }
}

const L = new Pane($('#paneL'), 'L');
const R = new Pane($('#paneR'), 'R');

function updateButtons() {
  $('#toR').disabled = !(L.selected.size && R.writable && R.accountId);
  $('#toL').disabled = !(R.selected.size && L.writable && L.accountId);
}

async function copy(from, to) {
  const items = from.selectedItems();
  if (!items.length) return;
  if (from.accountId === to.accountId && from.folder.id === to.folder.id) { toast('Those files are already in that folder.'); return; }
  try {
    await ght.startTransfer({
      srcAccountId: from.accountId, items, dstAccountId: to.accountId, folder: to.folder, folderPath: to.pathText(),
    });
    from.selected.clear(); from.renderList(); updateButtons();
    toast(`Copying ${items.length === 1 ? items[0].name : items.length + ' items'} to ${to.pathText()}`);
  } catch (err) { toast(err.message, 6000); }
}
$('#toR').addEventListener('click', () => copy(L, R));
$('#toL').addEventListener('click', () => copy(R, L));

// ---------------- Transfers ----------------
const LABEL = { waiting: 'Waiting', scanning: 'Counting files', copying: 'Copying', verifying: 'Final check', done: 'Done', problems: 'Finished with problems', stopped: 'Stopped', failed: 'Did not finish' };
const FINISHED = new Set(['done', 'problems', 'stopped', 'failed']);

function fmtDuration(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return 'less than a minute';
  if (m < 60) return `${m} minute${m > 1 ? 's' : ''}`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} hour${h > 1 ? 's' : ''}`;
  const d = Math.round((h / 24) * 2) / 2;
  return `${d} days`;
}
function fmtWhen(t) {
  const d = new Date(t);
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `today at ${time}`;
  const tom = new Date(now); tom.setDate(now.getDate() + 1);
  if (d.toDateString() === tom.toDateString()) return `tomorrow at ${time}`;
  return `${d.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })} at ${time}`;
}

ght.listTransfers().then((list) => {
  for (const s of list) if (!jobs.has(s.id)) jobs.set(s.id, s);
  renderJobs();
}).catch(() => {});

ght.onTransfer((s) => {
  const prev = jobs.get(s.id);
  jobs.set(s.id, s);
  renderJobs();
  if (prev && !FINISHED.has(prev.status) && FINISHED.has(s.status)) {
    for (const p of [L, R]) if (p.accountId === s.dstAccountId) p.load();
  }
});

function stat(label, value) {
  const d = el('div', 'stat'); d.appendChild(el('small', null, label)); const b = el('b', null, value); b.title = value; d.appendChild(b); return d;
}
const num = (n) => Number(n || 0).toLocaleString();

function renderJobs() {
  const box = $('#jobs');
  box.textContent = '';
  const cnt = $('#jobCount');
  cnt.textContent = String(jobs.size); cnt.classList.toggle('hidden', !jobs.size);
  if (!jobs.size) { box.appendChild(el('p', 'empty', 'Nothing copied yet. Tick files on one side, open a folder on the other, then press Copy.')); return; }
  for (const s of [...jobs.values()].reverse()) {
    const paused = !!(s.pause && !FINISHED.has(s.status));
    const card = el('div', 'job ' + s.status + (paused ? ' paused' : ''));
    const head = el('div'); head.style.minWidth = '0';
    const t = el('div', 't');
    t.appendChild(el('span', 'what', s.what));
    t.appendChild(el('span', 'badge ' + (paused ? 'paused' : s.status), paused ? 'Paused' : (LABEL[s.status] || s.status)));
    head.appendChild(t);
    const route = el('div', 's', `${s.from} → ${s.to}`); route.title = route.textContent;
    head.appendChild(route);
    card.appendChild(head);

    const acts = el('div', 'acts');
    const problemCount = s.problemCount ?? (s.problems || []).length;
    const skippedCount = s.skippedCount ?? (s.skipped || []).length;
    if (!FINISHED.has(s.status)) {
      const b = el('button', 'small danger', 'Stop'); b.addEventListener('click', () => ght.cancelTransfer(s.id)); acts.appendChild(b);
    }
    if (s.reportPath) {
      const b = el('button', 'small', 'Open report');
      b.title = 'A spreadsheet listing every file: copied, skipped or with a problem';
      b.addEventListener('click', async () => { try { if (!await ght.openReport(s.id)) toast('That report was moved or deleted, so the reports folder opened instead.', 6000); } catch (err) { toast(err.message, 6000); } });
      acts.appendChild(b);
    }
    if (problemCount || skippedCount) {
      const b = el('button', 'small', 'Details'); b.addEventListener('click', () => showDetails(s)); acts.appendChild(b);
    }
    const resumeLabel = s.status === 'problems' ? 'Try again' : (s.status === 'stopped' || s.status === 'failed') ? 'Resume' : '';
    if (resumeLabel) {
      const b = el('button', 'small primary', resumeLabel);
      b.addEventListener('click', async () => { try { await ght.resumeTransfer(s.id); } catch (err) { toast(err.message, 6000); } });
      acts.appendChild(b);
    }
    card.appendChild(acts);

    const pct = s.status === 'done' ? 100 : s.bytesTotal ? Math.min(100, (s.bytesDone / s.bytesTotal) * 100)
      : (s.filesTotal ? ((s.filesDone + s.filesSkipped) / s.filesTotal) * 100 : (FINISHED.has(s.status) ? 100 : 0));
    const prog = el('div', 'prog');
    const bar = el('div', 'bar'); const fill = el('div'); fill.style.width = `${pct}%`; bar.appendChild(fill);
    prog.appendChild(bar);
    prog.appendChild(el('span', 'pct', s.status === 'scanning' && !s.filesTotal ? '…' : `${Math.floor(pct)}%`));
    card.appendChild(prog);

    const stats = el('div', 'stats');
    const filesText = s.filesTotal ? `${num(s.filesDone)} of ${num(s.filesTotal)}` : (s.status === 'scanning' ? 'Counting…' : '0');
    stats.appendChild(stat('Files copied', filesText));
    stats.appendChild(stat('Data', s.bytesTotal ? `${fmtSize(s.bytesDone)} of ${fmtSize(s.bytesTotal)}` : '–'));
    const live = s.status === 'copying' && !paused;
    stats.appendChild(stat('Speed', live && s.speed ? `${fmtSize(s.speed)}/s` : '–'));
    let left = '–';
    if (live && s.etaMs != null) left = `about ${fmtDuration(s.etaMs)}`;
    else if (s.status === 'done' && s.startedAt && s.finishedAt) left = `took ${fmtDuration(s.finishedAt - s.startedAt)}`;
    stats.appendChild(stat(s.status === 'done' ? 'Time' : 'Time left', left));
    card.appendChild(stats);

    const extra = [];
    if (s.filesSkipped) extra.push(`${num(s.filesSkipped)} skipped`);
    if (s.filesBefore) extra.push(`${num(s.filesBefore)} finished in an earlier run`);
    if (problemCount) extra.push(`${num(problemCount)} problem${problemCount > 1 ? 's' : ''}`);
    if (extra.length) card.appendChild(el('div', 'cur', extra.join(' · ')));

    if (s.status === 'verifying') card.appendChild(el('div', 'note', 'Final check: making sure every copied file is at the destination with the right size.'));
    const c = s.check;
    if (c && FINISHED.has(s.status) && c.checked) {
      const bad = c.missing + c.different;
      const txt = bad
        ? `Final check: ${num(c.ok)} of ${num(c.checked)} copied files are fine. ${c.missing ? num(c.missing) + ' missing' : ''}${c.missing && c.different ? ', ' : ''}${c.different ? num(c.different) + ' a different size' : ''}. Try again copies them again.`
        : `Final check passed: all ${num(c.ok)} copied files are at the destination with the right size (${fmtSize(c.dstBytes)}).`;
      card.appendChild(el('div', 'note ' + (bad ? 'bad' : 'ok'), txt + (c.notChecked ? ` ${num(c.notChecked)} could not be checked.` : '')));
    }
    if (paused) {
      const when = s.pause.until ? ` It carries on by itself ${fmtWhen(s.pause.until)}.` : ' It carries on by itself.';
      card.appendChild(el('div', 'note', s.pause.message + when + ' Keep GH Transfer open.'));
    }
    if (s.status === 'stopped' && s.stopped && s.stopped.message) card.appendChild(el('div', 'note', s.stopped.message));
    if (s.warning && !['done'].includes(s.status)) card.appendChild(el('div', 'note warn', s.warning));
    if (s.current && s.current.length) card.appendChild(el('div', 'cur', 'Now copying: ' + s.current.join(', ')));
    box.appendChild(card);
  }
}

async function showDetails(s) {
  let full = { problems: s.problems || [], skipped: s.skipped || [] };
  try { const d = await ght.transferDetails(s.id); if (d.problems.length || d.skipped.length) full = d; } catch (_) { /* use what we have */ }
  const body = $('#detailsBody'); body.textContent = '';
  const section = (title, list) => {
    if (!list.length) return;
    body.appendChild(el('h4', null, `${title} (${list.length})`));
    const ul = el('ul');
    for (const p of list) {
      const li = el('li');
      li.appendChild(el('span', 'path', p.path || 'Whole copy'));
      li.appendChild(document.createTextNode(': ' + p.message));
      ul.appendChild(li);
    }
    body.appendChild(ul);
  };
  section('Problems', full.problems);
  section('Skipped', full.skipped);
  $('#dlgDetails').showModal();
}
$('#closeDetails').addEventListener('click', () => $('#dlgDetails').close());
$('#btnReports').addEventListener('click', () => ght.openReport(null).catch((err) => toast(err.message, 6000)));
$('#btnClear').addEventListener('click', async () => {
  await ght.clearTransfers();
  for (const [id, s] of jobs) if (s.status === 'done' || s.status === 'problems') jobs.delete(id);
  renderJobs();
});

// ---------------- Updates ----------------
let upd = { state: 'idle' };
let updDismissed = '';
function renderUpdate() {
  const u = upd;
  $('#appVersion').textContent = u.version ? `version ${u.version}` : '';
  const text = $('#updText'); const act = $('#btnUpdAct'); const pill = $('#updPill'); const ban = $('#updBanner');
  text.className = 'upd'; act.classList.add('hidden'); pill.classList.add('hidden'); pill.classList.remove('ready');
  $('#btnCheck').disabled = ['checking', 'downloading'].includes(u.state);
  $('#btnCheck').classList.toggle('hidden', u.state === 'ready');
  let bannerText = ''; let bannerBtn = '';
  switch (u.state) {
    case 'checking': text.textContent = 'Checking for updates…'; break;
    case 'current': text.textContent = 'You have the newest version.'; text.classList.add('ok'); break;
    case 'available':
      text.textContent = `Version ${u.newVersion} is available.`;
      act.textContent = 'Download'; act.classList.remove('hidden');
      pill.textContent = `Update to ${u.newVersion}`; pill.classList.remove('hidden');
      bannerText = `GH Transfer ${u.newVersion} is available.${u.notes ? ' ' + u.notes.split('\n')[0].slice(0, 140) : ''}`; bannerBtn = 'Download';
      break;
    case 'downloading':
      text.textContent = `Downloading the update… ${u.percent || 0}%`;
      pill.textContent = `Downloading ${u.percent || 0}%`; pill.classList.remove('hidden');
      break;
    case 'ready':
      text.textContent = u.waitingForCopies ? 'The update installs as soon as the running copies finish.' : `Version ${u.newVersion} is downloaded and ready.`;
      text.classList.add('ok');
      if (!u.waitingForCopies) { act.textContent = 'Restart to update'; act.classList.remove('hidden'); }
      pill.textContent = u.waitingForCopies ? 'Updates after copies finish' : 'Restart to update'; pill.classList.add('ready'); pill.classList.remove('hidden');
      if (!u.waitingForCopies) { bannerText = `GH Transfer ${u.newVersion} is ready. Restarting takes a few seconds, and your accounts, settings and copy progress stay as they are.`; bannerBtn = 'Restart to update'; }
      break;
    case 'error': text.textContent = u.error || 'Could not check for updates.'; text.classList.add('err'); break;
    case 'source': text.textContent = 'Updates work in the installed app.'; break;
    default: text.textContent = '';
  }
  ban.textContent = '';
  const key = u.state + (u.newVersion || '');
  if (bannerText && updDismissed !== key) {
    ban.appendChild(el('span', null, bannerText));
    ban.appendChild(el('div', 'spacer'));
    const later = el('button', 'small ghost', 'Later'); later.addEventListener('click', () => { updDismissed = key; renderUpdate(); });
    const go = el('button', 'small primary', bannerBtn); go.addEventListener('click', updAction);
    ban.appendChild(later); ban.appendChild(go);
    ban.classList.remove('hidden');
  } else ban.classList.add('hidden');
}
async function updAction() {
  try {
    if (upd.state === 'available') await ght.downloadUpdate();
    else if (upd.state === 'ready') {
      const r = await ght.installUpdate();
      if (r && r.waitingForCopies) toast('A copy is running. The update installs as soon as the copies finish.', 6000);
    }
  } catch (err) { toast(err.message, 6000); }
}
ght.onUpdate((u) => { upd = u; renderUpdate(); });
ght.updateStatus().then((u) => { upd = u; renderUpdate(); }).catch(() => {});
$('#btnCheck').addEventListener('click', () => ght.checkUpdate().catch((err) => toast(err.message, 6000)));
$('#btnUpdAct').addEventListener('click', updAction);
$('#updPill').addEventListener('click', () => { if (['available', 'ready'].includes(upd.state)) updAction(); else openSettings(); });

// ---------------- Prompt ----------------
function prompt(title, value) {
  return new Promise((resolve) => {
    const d = $('#dlgPrompt'); const f = $('form', d);
    $('.ptitle', d).textContent = title; f.value.value = value;
    d.onclose = () => resolve(d.returnValue === 'ok' ? f.value.value.trim() : '');
    d.returnValue = ''; d.showModal(); f.value.focus();
  });
}

// ---------------- Settings ----------------
const dlgS = $('#dlgSettings');
async function openSettings() {
  settings = await ght.getSettings();
  const f = $('form', dlgS);
  for (const k of ['googleClientId', 'googleClientSecret', 'microsoftClientId']) f[k].value = settings[k] || '';
  for (const r of f.querySelectorAll('input[name=conflict]')) r.checked = r.value === settings.conflict;
  f.convertOffice.checked = !!settings.convertOffice;
  dlgS.returnValue = ''; dlgS.showModal();
}
dlgS.addEventListener('close', async () => {
  if (dlgS.returnValue !== 'save') return;
  const f = $('form', dlgS);
  settings = await ght.saveSettings({
    googleClientId: f.googleClientId.value, googleClientSecret: f.googleClientSecret.value,
    microsoftClientId: f.microsoftClientId.value,
    conflict: (f.querySelector('input[name=conflict]:checked') || {}).value || 'skip',
    convertOffice: f.convertOffice.checked,
  });
  toast('Settings saved'); renderBanner();
});
for (const a of document.querySelectorAll('[data-help]')) a.addEventListener('click', (e) => { e.preventDefault(); ght.openHelp(a.dataset.help); });
$('#btnSettings').addEventListener('click', openSettings);

// ---------------- Accounts ----------------
const dlgA = $('#dlgAccounts');
function renderAccounts() {
  const box = $('#acctList'); box.textContent = '';
  if (!accounts.length) box.appendChild(el('p', 'muted', 'No accounts yet. Add your Microsoft account to copy from, and your Google account to copy to.'));
  for (const a of accounts) {
    const row = el('div', 'acct-row');
    row.appendChild(el('span', 'avatar ' + a.provider, a.provider === 'google' ? 'G' : 'M'));
    const who = el('div', 'who');
    who.appendChild(el('div', null, a.email || a.name));
    who.appendChild(el('div', 'muted small', `${provName(a.provider)} · ${a.name}${a.kind === 'work' ? ' · work account' + (a.domain ? ' (' + a.domain + ')' : '') : ' · personal account'}`));
    if (a.needsSignIn) who.appendChild(el('div', 'warn', 'Signed out. Press Sign in again.'));
    row.appendChild(who);
    if (a.needsSignIn) {
      const b = el('button', 'small primary', 'Sign in again'); b.addEventListener('click', () => addAccount(a.provider, a.email)); row.appendChild(b);
    }
    const rm = el('button', 'small danger', 'Remove');
    rm.addEventListener('click', async () => {
      try { await ght.removeAccount(a.id); await refreshAccounts(); } catch (err) { toast(err.message, 6000); }
    });
    row.appendChild(rm);
    box.appendChild(row);
  }
}
async function refreshAccounts() {
  accounts = await ght.listAccounts();
  renderAccounts();
  for (const p of [L, R]) {
    if (p.accountId && !accounts.find((a) => a.id === p.accountId)) await p.setAccount('');
    else p.fillAccounts();
  }
  pickDefaults();
  renderBanner();
}
function openAccounts() { renderAccounts(); dlgA.showModal(); }
async function addAccount(provider, hint) {
  const note = $('#signinNote'); note.classList.remove('hidden');
  $('#addMs').disabled = $('#addG').disabled = true;
  try {
    const a = await ght.addAccount(provider, hint);
    toast(`Signed in: ${a.email || a.name}`);
    await refreshAccounts();
  } catch (err) {
    toast(err.message, 8000);
  } finally {
    note.classList.add('hidden');
    $('#addMs').disabled = $('#addG').disabled = false;
  }
}
$('#addMs').addEventListener('click', () => addAccount('microsoft'));
$('#addG').addEventListener('click', () => addAccount('google'));
$('#closeAccounts').addEventListener('click', () => dlgA.close());
$('#btnAccounts').addEventListener('click', openAccounts);

// Left side starts on a Microsoft account, right side on a Google account.
function pickDefaults() {
  if (!L.accountId) { const a = accounts.find((x) => x.provider === 'microsoft') || accounts[0]; if (a && a.id !== R.accountId) L.setAccount(a.id); }
  if (!R.accountId) { const a = accounts.find((x) => x.provider === 'google' && x.id !== L.accountId); if (a) R.setAccount(a.id); }
}

function renderBanner() {
  const b = $('#banner'); b.textContent = '';
  const keysMissing = !settings.microsoftClientId || !settings.googleClientId || !settings.googleClientSecret;
  const hasMs = accounts.some((a) => a.provider === 'microsoft');
  const hasG = accounts.some((a) => a.provider === 'google');
  if (keysMissing && !(hasMs && hasG)) {
    b.appendChild(el('span', 'step', 'Step 1'));
    b.appendChild(el('span', null, 'Add your Google and Microsoft sign-in keys in Settings (the setup guide shows how).'));
    b.appendChild(el('div', 'spacer'));
    const btn = el('button', 'primary small', 'Open Settings'); btn.addEventListener('click', openSettings); b.appendChild(btn);
  } else if (!hasMs || !hasG) {
    b.appendChild(el('span', 'step', 'Step 2'));
    b.appendChild(el('span', null, `Add your ${!hasMs ? 'Microsoft' : 'Google'} account${!hasMs && !hasG ? 's' : ''}.`));
    b.appendChild(el('div', 'spacer'));
    const btn = el('button', 'primary small', 'Add accounts'); btn.addEventListener('click', openAccounts); b.appendChild(btn);
  } else { b.classList.add('hidden'); return; }
  b.classList.remove('hidden');
}

(async () => {
  settings = await ght.getSettings();
  L.fillAccounts(); R.fillAccounts(); L.renderList(); R.renderList();
  await refreshAccounts();
})();
