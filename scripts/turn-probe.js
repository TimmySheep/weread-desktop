#!/usr/bin/env node
'use strict';
/**
 * turn-probe.js — find which page-turn strategy the current reader build honours.
 *
 *   ./node_modules/.bin/electron scripts/turn-probe.js
 *
 * Tries, in order: sendInputEvent ArrowRight, synthetic KeyboardEvent,
 * PageDown key, and clicking the 下一页 button. Prints what each one yielded.
 */

const { app, BrowserWindow } = require('electron');
const { applyUserData } = require('../src/core/app-paths');
applyUserData(app);
const { HOOK } = require('../src/core/hook');

const BOOK = '5f432b60813abb7acg012dbc';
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
  await wait(4000);
  await wc.executeJavaScript('window.__wr_drain()', true);

  const snap = async () => {
    const n = await wc.executeJavaScript('window.__wr_count ? window.__wr_count() : -1', true);
    const txt = await wc.executeJavaScript(
      `(() => { const el = document.querySelector('.readerChapterContent, .readerCatalog_list_item.isCurrent, [class*="chapterTitle"]'); return el ? el.innerText.slice(0, 40) : ''; })()`,
      true
    );
    return { glyphs: n, probe: txt };
  };

  const strategies = [
    [
      'sendInputEvent keyDown/Up Right',
      async () => {
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Right' });
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Right' });
      },
    ],
    [
      'sendInputEvent mouseDown+Right',
      async () => {
        wc.sendInputEvent({ type: 'mouseDown', x: 600, y: 450, button: 'left', clickCount: 1 });
        wc.sendInputEvent({ type: 'mouseUp', x: 600, y: 450, button: 'left', clickCount: 1 });
        await wait(200);
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Right' });
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Right' });
      },
    ],
    [
      'synthetic KeyboardEvent ArrowRight',
      async () => {
        await wc.executeJavaScript(
          `(() => { const ev = new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, which: 39, bubbles: true }); document.dispatchEvent(ev); window.dispatchEvent(ev); return true; })()`,
          true
        );
      },
    ],
    [
      'sendInputEvent PageDown',
      async () => {
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'PageDown' });
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'PageDown' });
      },
    ],
    [
      'click 下一页 element',
      async () => {
        const r = await wc.executeJavaScript(
          `(() => {
             const all = Array.from(document.querySelectorAll('button, div, span, a'));
             const hit = all.find((n) => (n.innerText || '').trim() === '下一页');
             if (hit) { hit.click(); return true; }
             const alt = document.querySelector('.readerNavButton_next, [class*="navButton"][class*="next"]');
             if (alt) { alt.click(); return true; }
             return false;
           })()`,
          true
        );
        if (!r) console.log('   (no 下一页 element)');
      },
    ],
  ];

  for (const [name, fn] of strategies) {
    const before = await snap();
    await fn();
    await wait(3000);
    const after = await snap();
    const chars = await wc.executeJavaScript('window.__wr_drain()', true);
    console.log(
      `${name.padEnd(38)} glyphs ${String(before.glyphs).padStart(4)} -> ${String(after.glyphs).padStart(4)}  drained=${chars.length}  first="${chars.slice(0, 8).map((c) => c.t).join('')}"`
    );
  }

  console.log('done');
  app.quit();
});
