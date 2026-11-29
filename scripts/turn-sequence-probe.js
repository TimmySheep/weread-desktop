#!/usr/bin/env node
'use strict';
/**
 * turn-sequence-probe.js — is PageDown advancing exactly one screen each time?
 *
 *   ./node_modules/.bin/electron scripts/turn-sequence-probe.js [--turns=10] [--delay=4000]
 *
 * Prints the first and last visual line of every drained frame so skipped or
 * repeated pages are obvious. Read-only.
 */

const { app, BrowserWindow } = require('electron');
const { applyUserData } = require('../src/core/app-paths');
applyUserData(app);
const { HOOK } = require('../src/core/hook');
const { splitPages, pageLines } = require('../src/core/parser');

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.split('=')[1] : fallback;
};
const BOOK = arg('book', '5f432b60813abb7acg012dbc');
const TURNS = parseInt(arg('turns', '8'), 10);
const DELAY = parseInt(arg('delay', '4000'), 10);
const KEY = arg('key', 'PageDown');
const URL = 'https://weread.qq.com/web/reader/' + BOOK;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1220,
    height: 920,
    show: true,
    webPreferences: { partition: 'persist:weread', contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  const wc = win.webContents;
  wc.debugger.attach('1.3');
  await new Promise((r) => {
    wc.once('did-finish-load', r);
    win.loadURL(URL).catch(() => {});
    setTimeout(r, 30000);
  });
  await wc.debugger.sendCommand('Page.enable');
  await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: HOOK });
  await new Promise((r) => {
    wc.once('did-finish-load', r);
    win.loadURL(URL).catch(() => {});
    setTimeout(r, 30000);
  });
  win.focus();
  wc.focus();
  await wait(5000);

  for (let turn = 0; turn <= TURNS; turn += 1) {
    if (turn) {
      wc.sendInputEvent({ type: 'keyDown', keyCode: KEY });
      wc.sendInputEvent({ type: 'keyUp', keyCode: KEY });
      await wait(DELAY);
    }
    const chars = await wc.executeJavaScript('window.__wr_drain ? window.__wr_drain() : []', true);
    const pages = splitPages(chars);
    const cols = pages.map((p) => {
      const lines = pageLines(p.chars);
      const clean = lines.filter((l) => l.cls !== 'title' || l.text.length > 1);
      return {
        side: p.side,
        n: lines.map((l) => l.text).join('').length,
        first: clean.length ? clean[0].text.slice(0, 22) : '',
        last: clean.length ? clean[clean.length - 1].text.slice(-22) : '',
      };
    });
    const prog = await wc.executeJavaScript(
      `(() => { const el = document.querySelector('.readerFooter_button, [class*="progress"], [class*="percent"]'); return el ? (el.innerText || '').trim().slice(0, 12) : ''; })()`,
      true
    );
    console.log(
      `turn ${String(turn).padStart(2)} glyphs=${String(chars.length).padStart(4)} cols=${cols.length} ` +
        `[${cols.map((c) => `${c.side}:${c.n}`).join(' ')}] prog="${prog}"`
    );
    for (const c of cols) console.log(`        side${c.side} "${c.first} … ${c.last}"`);
  }
  console.log('done');
  app.quit();
});
