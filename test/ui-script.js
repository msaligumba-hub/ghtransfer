'use strict';
// Runs inside the app (test mode only): clicks through a copy and saves screenshots.
const fs = require('fs');
const path = require('path');

module.exports = async ({ win, app }) => {
  const cfg = JSON.parse(fs.readFileSync(process.env.GHT_TEST_CONFIG, 'utf8'));
  const js = (code) => win.webContents.executeJavaScript(code);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (code, ms = 30000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await js(code)) return true; await wait(200); }
    throw new Error('Timed out waiting for: ' + code);
  };
  const shot = async (name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(cfg.out, name), img.toPNG());
  };
  try {
    if (cfg.phase === 2) {
      // Opened again after closing mid-copy: the copy should carry on by itself.
      await until(`!!document.querySelector('.job .badge')`);
      await wait(800);
      await shot('4-reopened.png');
      await until(`document.querySelector('.job .badge') && document.querySelector('.job .badge').textContent === 'Done'`, 90000);
      await until(`document.querySelectorAll('#paneR .row-item').length >= 2`);
      await wait(500);
      await until(`!!document.querySelector('.job .note.ok')`, 15000);
      await until(`[...document.querySelectorAll('.job .acts button')].some(b => b.textContent === 'Open report')`, 15000);
      const reports = fs.readdirSync(cfg.reportsDir).filter((f) => f.endsWith('.csv'));
      if (!reports.length) throw new Error('No finish report was saved');
      fs.copyFileSync(path.join(cfg.reportsDir, reports[0]), path.join(cfg.out, 'finish-report.csv'));
      await wait(300);
      await shot('5-done.png');
      // An update is waiting on the stand-in update server.
      await until(`!document.querySelector('#updBanner').classList.contains('hidden')`, 20000);
      await wait(300);
      await shot('6-update-available.png');
      await js(`document.querySelector('#updBanner .primary').click()`);
      await until(`document.querySelector('#updPill').textContent === 'Restart to update'`, 30000);
      await wait(300);
      await shot('7-update-ready.png');
      await js(`document.querySelector('#btnSettings').click()`);
      await wait(500); await shot('8-settings.png');
      await js(`document.querySelector('#dlgSettings').close()`);
      console.log('UI script phase 2 finished');
      app.exit(0);
      return;
    }
    await until(`document.querySelectorAll('#paneL .row-item').length >= 4 && document.querySelectorAll('#paneR .row-item').length >= 2`);
    await wait(300);
    await shot('1-start.png');
    // Right side: open "Backup from OneDrive".
    await js(`[...document.querySelectorAll('#paneR .row-item')].find(r => r.textContent.includes('Backup from OneDrive')).dispatchEvent(new MouseEvent('dblclick', {bubbles:true}))`);
    await until(`document.querySelector('#paneR .crumbs').textContent.includes('Backup from OneDrive')`);
    // Left side: tick Photos 2026 and Budget 2027.xlsx.
    for (const n of ['Photos 2026', 'Budget 2027.xlsx']) {
      await js(`[...document.querySelectorAll('#paneL .row-item')].find(r => r.textContent.includes(${JSON.stringify(n)})).click()`);
    }
    await wait(200);
    await shot('2-ticked.png');
    await js(`document.querySelector('#toR').click()`);
    await until(`!!document.querySelector('.job .badge')`);
    await until(`document.querySelector('.job .badge') && document.querySelector('.job .badge').textContent === 'Paused'`, 60000);
    await wait(500);
    await shot('3-paused.png');
    console.log('UI script phase 1 finished: closing mid-copy');
    app.exit(0);
  } catch (err) {
    console.error('UI script failed:', err.message);
    try { console.error('update state:', await js('JSON.stringify(upd)')); } catch (_) { /* ignore */ }
    try { await shot('error.png'); } catch (_) { /* ignore */ }
    app.exit(2);
  }
};
