'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { startGoogle, startGraph, fakeAccount } = require('./mocks');
const { GoogleDrive } = require('../src/core/google');
const { OneDrive } = require('../src/core/onedrive');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { TransferJob } = require('../src/core/transfer');
const { FileJournal, MemoryJournal } = require('../src/core/journal');
const { UploadBudget } = require('../src/core/limits');
const { timing } = require('../src/core/http');
const F = require('../src/core/formats');

timing.scale = 0.01; // short waits between retries in tests
const FAST = { retryBaseMs: 50, maxWaitMs: 200 };

const MB = 1024 * 1024;
const rnd = (n) => crypto.randomBytes(n);

async function setup(gOpts, mOpts) {
  const g = await startGoogle(gOpts);
  const m = await startGraph(mOpts);
  const gd = new GoogleDrive(fakeAccount('google', g), g.opts);
  const od = new OneDrive(fakeAccount('microsoft', m), m.opts);
  return { g, m, gd, od, close: async () => { await g.close(); await m.close(); } };
}

async function run(job) {
  const updates = [];
  job.on('update', (s) => updates.push(s));
  const r = await job.run();
  return { r, updates };
}

test('OneDrive to Google Drive: folders, big file, empty file, OneNote skipped', async () => {
  const t = await setup();
  try {
    const big = rnd(25 * MB + 12345);
    const small = rnd(1000);
    const docx = rnd(3000);
    const photos = t.m.add({ name: 'Photos 2026', folder: true });
    const inner = t.m.add({ name: 'Inner', folder: true, parentId: photos.id });
    t.m.add({ name: 'video.mp4', data: big, parentId: photos.id, mimeType: 'video/mp4' });
    t.m.add({ name: 'note.txt', data: small, parentId: inner.id, mimeType: 'text/plain' });
    t.m.add({ name: 'empty.txt', data: Buffer.alloc(0), parentId: inner.id });
    t.m.add({ name: 'Report.docx', data: docx, parentId: photos.id, mimeType: F.MIME.docx });
    t.m.add({ name: 'More 1', folder: true, parentId: photos.id });
    t.m.add({ name: 'Notebook', package: true, parentId: photos.id });
    const [odRoot] = await t.od.roots();
    const src = (await t.od.list(odRoot)).filter((i) => i.name === 'Photos 2026');
    const job = new TransferJob({ source: { drive: t.od, items: src }, dest: { drive: t.gd, folder: { id: 'root' } }, options: { conflict: 'skip', convertOffice: true } });
    const { r } = await run(job);
    assert.strictEqual(r.status, 'done', JSON.stringify(r.problems));
    assert.strictEqual(r.filesDone, 4);
    assert.strictEqual(r.filesSkipped, 1);
    assert.match(r.skipped[0].message, /OneNote/);
    const top = t.g.childrenOf('root').find((f) => f.name === 'Photos 2026');
    assert.ok(top);
    const kids = t.g.childrenOf(top.id);
    const vid = kids.find((f) => f.name === 'video.mp4');
    assert.ok(vid.data.equals(big), 'big file bytes match');
    assert.strictEqual(vid.uploadedType, 'video/mp4');
    assert.strictEqual(vid.modified, '2026-12-01T00:00:00Z', 'original date kept');
    const rep = kids.find((f) => f.name === 'Report');
    assert.strictEqual(rep.mimeType, F.MIME.gdoc, 'Word file became a Google Doc');
    assert.ok(kids.find((f) => f.name === 'More 1' && f.mimeType === F.MIME.folder));
    const innerG = kids.find((f) => f.name === 'Inner');
    const ik = t.g.childrenOf(innerG.id);
    assert.ok(ik.find((f) => f.name === 'note.txt').data.equals(small));
    assert.strictEqual(ik.find((f) => f.name === 'empty.txt').data.length, 0);
    assert.strictEqual(r.bytesDone, r.bytesTotal);
  } finally { await t.close(); }
});

test('Google Drive to OneDrive: Docs become Office files, bad names fixed, Forms skipped, big export', async () => {
  const t = await setup();
  try {
    const big = rnd(23 * MB);
    const folder = t.g.add({ name: 'Church: 2026?', mimeType: F.MIME.folder });
    t.g.add({ name: 'Minutes', mimeType: F.MIME.gdoc, parents: [folder.id] });
    t.g.add({ name: 'Budget', mimeType: F.MIME.gsheet, parents: [folder.id] });
    t.g.add({ name: 'Big doc', mimeType: F.MIME.gdoc, parents: [folder.id], bigExport: true });
    t.g.add({ name: 'Sign-up', mimeType: 'application/vnd.google-apps.form', parents: [folder.id] });
    t.g.add({ name: 'raw.bin', mimeType: 'application/octet-stream', parents: [folder.id], data: big });
    t.g.add({ name: 'a/b|c.txt ', mimeType: 'text/plain', parents: [folder.id], data: Buffer.from('hi') });
    const src = (await t.gd.list({ id: 'root' })).filter((f) => f.isFolder);
    const [dst] = await t.od.roots();
    const job = new TransferJob({ source: { drive: t.gd, items: src }, dest: { drive: t.od, folder: dst } });
    const { r } = await run(job);
    assert.strictEqual(r.status, 'done', JSON.stringify(r.problems));
    const top = t.m.childrenOf('R').find((i) => i.name === 'Church_ 2026_');
    assert.ok(top, 'folder name made safe for OneDrive');
    const names = t.m.childrenOf(top.id).map((i) => i.name).sort();
    assert.deepStrictEqual(names, ['Big doc.docx', 'Budget.xlsx', 'Minutes.docx', 'a_b_c.txt', 'raw.bin']);
    assert.match(t.m.childrenOf(top.id).find((i) => i.name === 'Big doc.docx').data.toString(), /^BIGEXPORT/);
    assert.ok(t.m.childrenOf(top.id).find((i) => i.name === 'raw.bin').data.equals(big));
    assert.strictEqual(t.m.childrenOf(top.id).find((i) => i.name === 'raw.bin').modified, '2026-12-01T00:00:00Z');
    assert.strictEqual(t.m.childrenOf(top.id).find((i) => i.name === 'a_b_c.txt').modified, '2026-12-01T00:00:00Z');
    assert.strictEqual(r.filesSkipped, 1);
    assert.match(r.skipped[0].message, /Forms/);
  } finally { await t.close(); }
});

test('Same name already there: skip, keep both, replace', async () => {
  const t = await setup();
  try {
    t.m.add({ name: 'a.txt', data: Buffer.from('new content') });
    const [odRoot] = await t.od.roots();
    const src = await t.od.list(odRoot);
    const old = t.g.add({ name: 'a.txt', mimeType: 'text/plain', data: Buffer.from('old') });
    const go = async (conflict) => (await run(new TransferJob({ source: { drive: t.od, items: src }, dest: { drive: t.gd, folder: { id: 'root' } }, options: { conflict } }))).r;
    let r = await go('skip');
    assert.strictEqual(r.filesSkipped, 1);
    assert.strictEqual(old.data.toString(), 'old');
    r = await go('rename');
    assert.strictEqual(r.filesDone, 1);
    assert.ok(t.g.childrenOf('root').find((f) => f.name === 'a (2).txt'));
    r = await go('replace');
    assert.strictEqual(old.data.toString(), 'new content');
    // And the other way, OneDrive renames itself.
    const gsrc = (await t.gd.list({ id: 'root' })).filter((f) => f.name === 'a.txt');
    const r2 = (await run(new TransferJob({ source: { drive: t.gd, items: gsrc }, dest: { drive: t.od, folder: odRoot }, options: { conflict: 'rename' } }))).r;
    assert.strictEqual(r2.filesDone, 1);
    assert.ok(t.m.childrenOf('R').find((i) => i.name === 'a 1.txt'));
  } finally { await t.close(); }
});

test('Keeps going through dropped connections, busy servers and expired sign-ins', async () => {
  const t = await setup({ failEvery: 3, dlFailEvery: 4 }, { failEvery: 3 });
  try {
    const big = rnd(31 * MB + 7);
    t.m.add({ name: 'big.iso', data: big });
    const [odRoot] = await t.od.roots();
    const src = await t.od.list(odRoot);
    t.g.auth.expireAll(); // Google token expires before the copy starts
    const r = (await run(new TransferJob({ source: { drive: t.od, items: src }, dest: { drive: t.gd, folder: { id: 'root' } } }))).r;
    assert.strictEqual(r.status, 'done', JSON.stringify(r.problems));
    assert.ok(t.g.childrenOf('root').find((f) => f.name === 'big.iso').data.equals(big));
    assert.ok(t.g.stats.putFails > 0, 'Google upload failures were injected');
    // And back to OneDrive with its own failures and an expired Microsoft token.
    const gsrc = (await t.gd.list({ id: 'root' })).filter((f) => f.name === 'big.iso');
    const sub = t.m.add({ name: 'back', folder: true });
    t.m.auth.expireAll();
    const r2 = (await run(new TransferJob({ source: { drive: t.gd, items: gsrc }, dest: { drive: t.od, folder: { id: sub.id, driveId: 'D1' } } }))).r;
    assert.strictEqual(r2.status, 'done', JSON.stringify(r2.problems));
    assert.ok(t.m.childrenOf(sub.id).find((i) => i.name === 'big.iso').data.equals(big));
    assert.ok(t.m.stats.putFails > 0);
  } finally { await t.close(); }
});

test('Cancel stops the copy', async () => {
  const t = await setup();
  try {
    for (let i = 0; i < 6; i++) t.m.add({ name: `f${i}.bin`, data: rnd(15 * MB) });
    const [odRoot] = await t.od.roots();
    const src = await t.od.list(odRoot);
    const job = new TransferJob({ source: { drive: t.od, items: src }, dest: { drive: t.gd, folder: { id: 'root' } }, options: { concurrency: 4 } });
    job.on('update', (s) => { if (s.bytesDone > 5 * MB) job.cancel(); });
    const r = await job.run();
    assert.strictEqual(r.status, 'stopped');
    assert.strictEqual(r.stopped.kind, 'user');
    assert.ok(r.filesDone < 6);
  } finally { await t.close(); }
});

test('Failed files can be tried again', async () => {
  const t = await setup();
  try {
    t.m.add({ name: 'x.txt', data: Buffer.from('x') });
    const [odRoot] = await t.od.roots();
    const realUpload = t.gd.upload.bind(t.gd);
    t.gd.upload = async () => { throw new Error('boom'); };
    t.m.add({ name: 'y.txt', data: Buffer.from('y') });
    const src = await t.od.list(odRoot);
    const journal = new MemoryJournal();
    const mk = () => new TransferJob({ source: { drive: t.od, items: src }, dest: { drive: t.gd, folder: { id: 'root' } }, journal });
    let calls = 0;
    t.gd.upload = async (...a) => { calls++; if (a[1].name === 'x.txt') throw new Error('boom'); return realUpload(...a); };
    const r = await mk().run();
    assert.strictEqual(r.status, 'problems');
    assert.strictEqual(r.problemCount, 1);
    t.gd.upload = realUpload;
    const r2 = await mk().run();
    assert.strictEqual(r2.status, 'done');
    assert.strictEqual(r2.filesBefore, 1, 'y.txt was not copied twice');
    assert.strictEqual(t.g.childrenOf('root').filter((f) => f.name === 'y.txt').length, 1);
    assert.ok(t.g.childrenOf('root').find((f) => f.name === 'x.txt'));
  } finally { await t.close(); }
});

test('Carries on after the app closes, mid-file, without copying anything twice', async () => {
  const t = await setup();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ght-j-'));
  try {
    const big = rnd(25 * MB + 5);
    t.m.add({ name: 'big.mov', data: big });
    t.m.add({ name: 'a.txt', data: Buffer.from('a') });
    t.m.add({ name: 'b.txt', data: Buffer.from('b') });
    const [odRoot] = await t.od.roots();
    const src = await t.od.list(odRoot);
    const mk = () => new TransferJob({ source: { drive: t.od, items: src }, dest: { drive: t.gd, folder: { id: 'root' } }, journal: new FileJournal(dir) });
    const job = mk();
    t.g.opts_.onPut = (n, len) => { if (len > MB) { t.g.opts_.onPut = null; job.cancel(); } }; // stop while the big file is half sent
    const r = await job.run();
    assert.strictEqual(r.status, 'stopped');
    assert.ok(!t.g.childrenOf('root').find((f) => f.name === 'big.mov'), 'big file not finished yet');
    assert.ok(fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').includes('"session"'), 'upload address saved');
    // The app is opened again: a new job reads the same journal.
    const r2 = await mk().run();
    assert.strictEqual(r2.status, 'done', JSON.stringify(r2.problems));
    assert.strictEqual(r2.filesBefore, 2);
    assert.strictEqual(r2.bytesDone, r2.bytesTotal);
    assert.ok(t.g.childrenOf('root').find((f) => f.name === 'big.mov').data.equals(big));
    for (const n of ['big.mov', 'a.txt', 'b.txt']) assert.strictEqual(t.g.childrenOf('root').filter((f) => f.name === n).length, 1, n);
    assert.strictEqual(t.g.stats.sessionsStarted, 3, 'the big upload carried on instead of starting over');
    // And OneDrive as the destination carries on mid-file too.
    const gsrc = (await t.gd.list({ id: 'root' })).filter((f) => f.name === 'big.mov');
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ght-j-'));
    const mk2 = () => new TransferJob({ source: { drive: t.gd, items: gsrc }, dest: { drive: t.od, folder: odRoot }, journal: new FileJournal(dir2), options: { conflict: 'rename' } });
    const j3 = mk2();
    t.m.opts_.onPut = () => { t.m.opts_.onPut = null; j3.cancel(); };
    assert.strictEqual((await j3.run()).status, 'stopped');
    const before = t.m.stats.sessionsStarted;
    assert.strictEqual((await mk2().run()).status, 'done');
    assert.strictEqual(t.m.stats.sessionsStarted, before, 'OneDrive upload carried on');
    assert.ok(t.m.childrenOf('R').find((i) => i.name === 'big 1.mov').data.equals(big));
    fs.rmSync(dir2, { recursive: true, force: true });
  } finally { await t.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Pauses at the daily upload budget and carries on by itself', async () => {
  const t = await setup();
  try {
    const datas = [];
    for (let i = 0; i < 5; i++) { const d = rnd(8 * MB); datas.push(d); t.m.add({ name: `p${i}.jpg`, data: d }); }
    const [odRoot] = await t.od.roots();
    const src = await t.od.list(odRoot);
    const budget = new UploadBudget({ limitBytes: 20 * MB, windowMs: 1500, probeMs: 300 });
    const job = new TransferJob({ source: { drive: t.od, items: src }, dest: { drive: t.gd, folder: { id: 'root' } }, budget, options: FAST });
    const { r, updates } = await run(job);
    assert.strictEqual(r.status, 'done', JSON.stringify(r.problems));
    const paused = updates.find((u) => u.pause && u.pause.reason === 'daily-limit');
    assert.ok(paused, 'showed a pause');
    assert.ok(paused.pause.until > Date.now() - 5000);
    for (let i = 0; i < 5; i++) assert.ok(t.g.childrenOf('root').find((f) => f.name === `p${i}.jpg`).data.equals(datas[i]));
  } finally { await t.close(); }
});

test('When Google says the daily limit is reached mid-file, waits and carries on from there', async () => {
  const t = await setup({ dailyLimit: 5 * MB, dayMs: 400 });
  try {
    const big = rnd(22 * MB);
    t.m.add({ name: 'long.mp4', data: big });
    const [odRoot] = await t.od.roots();
    const src = await t.od.list(odRoot);
    const budget = new UploadBudget({ probeMs: 250 });
    const job = new TransferJob({ source: { drive: t.od, items: src }, dest: { drive: t.gd, folder: { id: 'root' } }, budget, options: FAST });
    const { r, updates } = await run(job);
    assert.strictEqual(r.status, 'done', JSON.stringify(r.problems));
    assert.ok(t.g.stats.dailyHits > 0, 'Google refused for a while');
    assert.ok(updates.some((u) => u.pause && u.pause.reason === 'daily-limit'));
    assert.strictEqual(t.g.stats.sessionsStarted, 1, 'carried on in the same upload');
    assert.ok(t.g.childrenOf('root').find((f) => f.name === 'long.mp4').data.equals(big));
  } finally { await t.close(); }
});

test('Waits for the internet to come back', async () => {
  const t = await setup();
  try {
    const d = rnd(12 * MB);
    t.m.add({ name: 'w.bin', data: d });
    const [odRoot] = await t.od.roots();
    const src = await t.od.list(odRoot);
    const job = new TransferJob({ source: { drive: t.od, items: src }, dest: { drive: t.gd, folder: { id: 'root' } }, options: FAST });
    t.g.opts_.onPut = () => { t.g.opts_.onPut = null; t.g.opts_.down = true; setTimeout(() => { t.g.opts_.down = false; }, 1500); };
    const { r, updates } = await run(job);
    assert.strictEqual(r.status, 'done', JSON.stringify(r.problems));
    assert.ok(updates.some((u) => u.pause && u.pause.reason === 'offline'), 'showed waiting for the internet');
    assert.ok(t.g.childrenOf('root').find((f) => f.name === 'w.bin').data.equals(d));
  } finally { t.g.opts_.down = false; await t.close(); }
});

test('Full destination: warns first, stops cleanly, Resume finishes after space is freed', async () => {
  const t = await setup({ storageLimit: 3 * MB });
  try {
    for (let i = 0; i < 3; i++) t.m.add({ name: `s${i}.bin`, data: rnd(2 * MB) });
    const [odRoot] = await t.od.roots();
    const src = await t.od.list(odRoot);
    const journal = new MemoryJournal();
    const mk = () => new TransferJob({ source: { drive: t.od, items: src }, dest: { drive: t.gd, folder: { id: 'root' } }, journal, options: { ...FAST, concurrency: 1 } });
    const r = await mk().run();
    assert.match(r.warning || '', /free/);
    assert.strictEqual(r.status, 'stopped');
    assert.strictEqual(r.stopped.kind, 'storage-full');
    assert.strictEqual(r.filesDone, 1);
    t.g.opts_.storageLimit = 0; // more storage added
    const r2 = await mk().run();
    assert.strictEqual(r2.status, 'done', JSON.stringify(r2.problems));
    assert.strictEqual(t.g.childrenOf('root').filter((f) => /^s\d\.bin$/.test(f.name)).length, 3);
  } finally { await t.close(); }
});

test('Upload budget counts the last 24 hours and survives a restart', () => {
  let now = 1e12;
  let saved = null;
  const mk = () => new UploadBudget({ limitBytes: 100, now: () => now, load: () => saved, save: (d) => { saved = d; } });
  const b = mk();
  b.record(60); b.flush();
  assert.strictEqual(b.waitMs(30), 0);
  const h = b.reserve(30);
  assert.ok(b.waitMs(20) > 0, 'reserved room counts');
  h.use(30); h.release();
  const b2 = mk(); // app restarted
  assert.strictEqual(b2.used(), 90);
  const w = b2.waitMs(20);
  assert.ok(w > 23 * 3600e3 && w < 25 * 3600e3, 'waits about a day');
  now += w;
  assert.strictEqual(b2.waitMs(20), 0);
  b2.hitLimit();
  assert.ok(b2.waitMs(1) > 0 && b2.waitMs(1) <= 3600e3);
});

test('Name rules for OneDrive', () => {
  assert.strictEqual(F.oneDriveName('CON.txt'), 'CON_.txt');
  assert.strictEqual(F.oneDriveName('  hello.  '), 'hello');
  assert.strictEqual(F.oneDriveName('a<b>c'), 'a_b_c');
  assert.strictEqual(F.oneDriveName('~$temp.docx'), '_$temp.docx');
  assert.strictEqual(F.officeTarget('Sheet.XLSX'), F.MIME.gsheet);
});

test('Final check finds missing or changed files, Try again fixes them, and the finish report lists everything', async () => {
  const t = await setup();
  try {
    const folder = t.m.add({ name: 'Check', folder: true });
    const files = {};
    for (const n of ['a.bin', 'b.bin', 'c.bin', '=sum.bin']) files[n] = rnd(5000 + n.length);
    for (const [n, d] of Object.entries(files)) t.m.add({ name: n, data: d, parentId: folder.id });
    t.m.add({ name: 'Notebook', package: true, parentId: folder.id });
    const [odRoot] = await t.od.roots();
    const src = (await t.od.list(odRoot)).filter((i) => i.name === 'Check');
    const journal = new MemoryJournal();
    const mk = () => new TransferJob({ source: { drive: t.od, items: src }, dest: { drive: t.gd, folder: { id: 'root' } }, options: { conflict: 'skip', ...FAST }, journal });

    // A clean copy passes the check.
    const job1 = mk();
    const { r: r1, updates } = await run(job1);
    assert.strictEqual(r1.status, 'done', JSON.stringify(r1.problems));
    assert.ok(updates.some((u) => u.status === 'verifying'), 'shows the final check');
    assert.deepStrictEqual(
      { ok: r1.check.ok, checked: r1.check.checked, missing: r1.check.missing, different: r1.check.different },
      { ok: 4, checked: 4, missing: 0, different: 0 });
    assert.strictEqual(r1.check.srcFiles, 5);
    assert.strictEqual(r1.check.dstBytes, Object.values(files).reduce((a, d) => a + d.length, 0));
    const csv = job1.reportCsv();
    assert.ok(csv.startsWith('﻿'), 'Excel-friendly');
    assert.match(csv, /Copied,Check\/a\.bin,/);
    assert.match(csv, /Skipped,Check\/Notebook,.*OneNote/);
    assert.match(csv, /Copied,'=sum\.bin|Copied,Check\/=sum/);
    assert.ok(!/,=sum/.test(csv.replace(/Check\/=sum/g, '')), 'no cell starts with =');

    // Someone removes one copy and another one ends up a different size.
    const top = t.g.childrenOf('root').find((f) => f.name === 'Check');
    const kids = t.g.childrenOf(top.id);
    kids.find((f) => f.name === 'a.bin').trashed = true;
    kids.find((f) => f.name === 'b.bin').data = rnd(10);
    const job2 = mk();
    const { r: r2 } = await run(job2);
    assert.strictEqual(r2.status, 'problems');
    assert.strictEqual(r2.check.missing, 1);
    assert.strictEqual(r2.check.different, 1);
    assert.match(job2.reportCsv(), /Problem,Check\/a\.bin,.*could not find/);
    assert.match(job2.reportCsv(), /Problem,Check\/b\.bin,.*different size/);

    // Trying again copies a.bin again and replaces b.bin.
    const job3 = mk();
    const { r: r3 } = await run(job3);
    assert.strictEqual(r3.status, 'done', JSON.stringify(r3.problems));
    assert.strictEqual(r3.check.ok, 4);
    const after = t.g.childrenOf(top.id).filter((f) => !f.trashed);
    assert.ok(after.find((f) => f.name === 'a.bin').data.equals(files['a.bin']));
    assert.ok(after.find((f) => f.name === 'b.bin').data.equals(files['b.bin']));
    assert.strictEqual(after.filter((f) => f.name === 'b.bin').length, 1, 'replaced, not doubled');
  } finally { await t.close(); }
});

test('A same-name file with a different size is skipped with a clear note', async () => {
  const t = await setup();
  try {
    const folder = t.m.add({ name: 'Mix', folder: true });
    t.m.add({ name: 'x.bin', data: rnd(4000), parentId: folder.id });
    const gTop = t.g.add({ name: 'Mix', mimeType: F.MIME.folder, parents: ['root'] });
    t.g.add({ name: 'x.bin', data: rnd(100), parents: [gTop.id], mimeType: 'application/octet-stream' });
    const [odRoot] = await t.od.roots();
    const src = (await t.od.list(odRoot)).filter((i) => i.name === 'Mix');
    const job = new TransferJob({ source: { drive: t.od, items: src }, dest: { drive: t.gd, folder: { id: 'root' } }, options: { conflict: 'skip', ...FAST } });
    const { r } = await run(job);
    assert.strictEqual(r.filesSkipped, 1);
    assert.match(r.skipped[0].message, /size is different/);
  } finally { await t.close(); }
});
