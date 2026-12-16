'use strict';
// Automatic updates from GitHub Releases (msaligumba-hub/ghtransfer).
// Checks when the app opens and every 6 hours. Downloads only when Mark presses Download,
// and installs only when he presses Restart, never while a copy is running.
// Keys, accounts and copy progress live in the user data folder, which updates don't touch.

const HOURS6 = 6 * 3600 * 1000;

function createUpdater({ app, send, isBusy, onInstall, test }) {
  let updater = null;
  let state = { state: 'idle', version: app.getVersion() };
  let installWhenIdle = false;

  const set = (s) => { state = { ...state, ...s }; send('update:status', state); };

  function get() {
    if (updater) return updater;
    if (!app.isPackaged && !(test && test.url)) return null; // running from source: nothing to update
    if (test && test.url) {
      const { NsisUpdater } = require('electron-updater');
      updater = new NsisUpdater({ provider: 'generic', url: test.url });
      updater.forceDevUpdateConfig = true;
      // The installed app gets this file from the installer; tests write their own.
      const cfgFile = require('path').join(app.getPath('userData'), 'test-app-update.yml');
      require('fs').writeFileSync(cfgFile, `provider: generic\nurl: ${test.url}\nupdaterCacheDirName: gh-transfer-updater-test\n`);
      updater.updateConfigPath = cfgFile;
    } else {
      updater = require('electron-updater').autoUpdater;
    }
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = !test; // only after Mark pressed Download
    updater.allowPrerelease = false;
    updater.logger = null;
    updater.on('checking-for-update', () => set({ state: 'checking', error: null }));
    updater.on('update-not-available', () => set({ state: 'current', checkedAt: Date.now() }));
    updater.on('update-available', (info) => set({ state: 'available', newVersion: info.version, notes: plainNotes(info.releaseNotes), checkedAt: Date.now() }));
    updater.on('download-progress', (p) => set({ state: 'downloading', percent: Math.round(p.percent || 0) }));
    updater.on('update-downloaded', (info) => {
      set({ state: 'ready', newVersion: info.version, percent: 100 });
      if (installWhenIdle) maybeInstall();
    });
    updater.on('error', (err) => set({ state: 'error', error: friendly(err) }));
    return updater;
  }

  async function check() {
    const u = get();
    if (!u) { set({ state: 'source' }); return state; }
    if (state.state === 'downloading' || state.state === 'ready') return state;
    try { await u.checkForUpdates(); } catch (err) { set({ state: 'error', error: friendly(err) }); }
    return state;
  }

  async function download() {
    const u = get();
    if (!u) return state;
    set({ state: 'downloading', percent: 0 });
    try { await u.downloadUpdate(); } catch (err) { set({ state: 'error', error: friendly(err) }); }
    return state;
  }

  // Restart and install now, or as soon as running copies finish.
  function install() {
    if (state.state !== 'ready') return state;
    if (isBusy()) { installWhenIdle = true; set({ waitingForCopies: true }); return state; }
    doInstall();
    return state;
  }

  function maybeInstall() { if (installWhenIdle && state.state === 'ready' && !isBusy()) doInstall(); }

  function doInstall() {
    installWhenIdle = false;
    if (onInstall) onInstall();
    setImmediate(() => get().quitAndInstall(false, true));
  }

  function start() {
    setTimeout(() => { check(); }, test ? 500 : 8000);
    setInterval(() => { if (state.state !== 'downloading' && state.state !== 'ready') check(); }, HOURS6).unref?.();
  }

  return { start, check, download, install, maybeInstall, status: () => state };
}

function plainNotes(n) {
  if (!n) return '';
  const text = Array.isArray(n) ? n.map((x) => x.note || '').join('\n') : String(n);
  return text.replace(/<[^>]+>/g, ' ').replace(/\s+\n/g, '\n').replace(/[ \t]+/g, ' ').trim().slice(0, 1200);
}

function friendly(err) {
  const m = (err && err.message) || String(err);
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|net::ERR|ECONNRESET/.test(m)) return 'Could not reach GitHub to check for updates. Check the internet connection.';
  if (/404/.test(m)) return 'No published version was found on GitHub yet.';
  return 'Could not check for updates: ' + m.split('\n')[0].slice(0, 200);
}

module.exports = { createUpdater };
