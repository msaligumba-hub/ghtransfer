'use strict';
// Starts the stand-in servers, opens the real app window against them and checks a copy end to end.
// Run: xvfb-run -a node test/ui-run.js <out-dir>
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { startGoogle, startGraph } = require('./mocks');
const F = require('../src/core/formats');

(async () => {
  const out = path.resolve(process.argv[2] || '/tmp/ght-ui');
  fs.mkdirSync(out, { recursive: true });
  const g = await startGoogle();
  const m = await startGraph();
  const big = crypto.randomBytes(9 * 1024 * 1024);
  const big2 = crypto.randomBytes(9 * 1024 * 1024);
  const photos = m.add({ name: 'Photos 2026', folder: true });
  m.add({ name: 'Christmas service.mp4', data: big, parentId: photos.id, mimeType: 'video/mp4' });
  m.add({ name: 'Easter service.mp4', data: big2, parentId: photos.id, mimeType: 'video/mp4' });
  m.add({ name: 'Choir.jpg', data: crypto.randomBytes(300000), parentId: photos.id, mimeType: 'image/jpeg' });
  m.add({ name: 'Budget 2027.xlsx', data: crypto.randomBytes(40000), mimeType: F.MIME.xlsx });
  m.add({ name: 'Sermon notes.docx', data: crypto.randomBytes(20000), mimeType: F.MIME.docx });
  m.add({ name: 'Documents', folder: true });
  g.add({ name: 'Backup from OneDrive', mimeType: F.MIME.folder });
  g.add({ name: 'Weekly schedule', mimeType: F.MIME.gdoc });
  // A stand-in update server offering version 9.9.9.
  const http = require('http');
  const setup = crypto.randomBytes(2 * 1024 * 1024);
  const sha512 = crypto.createHash('sha512').update(setup).digest('base64');
  const yml = `version: 9.9.9\nfiles:\n  - url: GH-Transfer-Setup-9.9.9.exe\n    sha512: ${sha512}\n    size: ${setup.length}\npath: GH-Transfer-Setup-9.9.9.exe\nsha512: ${sha512}\nreleaseDate: '2026-12-16T00:00:00.000Z'\nreleaseNotes: Faster copying and a new look.\n`;
  const updSrv = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (/\.yml$/.test(u)) { res.writeHead(200, { 'content-type': 'text/yaml' }); return res.end(yml); }
    if (u.endsWith('.exe')) { res.writeHead(200, { 'content-length': setup.length }); return res.end(setup); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => updSrv.listen(0, '127.0.0.1', r));
  const updUrl = `http://127.0.0.1:${updSrv.address().port}/`;
  const cfg = {
    userData: path.join(out, 'userdata'),
    google: g.opts, graph: m.opts, width: 1320, height: 820,
    script: path.join(__dirname, 'ui-script.js'), out, phase: 1,
    // A tiny daily upload budget, so the copy pauses the way it does at Google's 750 GB a day.
    budget: { limitBytes: 10 * 1024 * 1024, windowMs: 8000, probeMs: 2000 },
    accounts: [
      { id: 'microsoft:t', provider: 'microsoft', email: 'mark@greaterheights.example', name: 'Mark', kind: 'work' },
      { id: 'google:t', provider: 'google', email: 'mark@greaterheights.example', name: 'Mark', kind: 'work', domain: 'greaterheights.example' },
    ],
  };
  fs.rmSync(cfg.userData, { recursive: true, force: true });
  const electron = require('electron');
  const launch = async (phase) => {
    const extra = phase === 2 ? { updates: { url: updUrl }, reportsDir: path.join(out, 'reports') } : {};
    fs.writeFileSync(path.join(out, 'cfg.json'), JSON.stringify({ ...cfg, ...extra, phase }));
    const child = spawn(electron, ['--no-sandbox', '--disable-gpu', path.join(__dirname, '..')], {
      env: { ...process.env, GHT_TEST_CONFIG: path.join(out, 'cfg.json') }, stdio: 'inherit',
    });
    return new Promise((r) => child.on('exit', r));
  };
  // 1: start a copy, see it pause, close the app. 2: open the app again; the copy carries on by itself.
  const code1 = await launch(1);
  const sessionsAfter1 = g.stats.sessionsStarted;
  const code2 = code1 === 0 ? await launch(2) : -1;
  const code = code1 || code2;
  // Check what reached the Google side.
  const backup = [...g.files.values()].find((f) => f.name === 'Backup from OneDrive');
  const inBackup = g.childrenOf(backup.id).map((f) => f.name).sort();
  const ph = g.childrenOf(backup.id).find((f) => f.name === 'Photos 2026');
  const vid = ph && g.childrenOf(ph.id).find((f) => f.name === 'Christmas service.mp4');
  const vid2 = ph && g.childrenOf(ph.id).find((f) => f.name === 'Easter service.mp4');
  const okBytes = !!vid && vid.data.equals(big) && !!vid2 && vid2.data.equals(big2);
  const all = [...g.files.values()].map((f) => f.name);
  const dupes = all.filter((n, i) => all.indexOf(n) !== i);
  console.log(JSON.stringify({ code1, code2, sessionsAfter1, sessionsTotal: g.stats.sessionsStarted, inBackup, photosFolder: ph ? g.childrenOf(ph.id).map((f) => f.name) : null, videoBytesMatch: okBytes, dupes }));
  await g.close(); await m.close(); updSrv.close();
  process.exit(code === 0 && okBytes && !dupes.length ? 0 : 1);
})();
