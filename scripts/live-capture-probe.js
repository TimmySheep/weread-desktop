#!/usr/bin/env node
'use strict';
/**
 * live-capture-probe.js — verify the live capture layer against weread.qq.com.
 *
 *   ./node_modules/.bin/electron scripts/live-capture-probe.js [--book=<id>] [--turns=6]
 *
 * Opens the real reader page, installs the canvas hook through the same CDP path
 * the app uses, then turns a few pages with the same key the app sends and feeds
 * every frame into the real collector/assembler. Prints what the parser extracted.
 * Read-only: never writes a book, never needs a login (guest preview is enough to
 * prove the capture path; a full book still needs the user's own login).
 */

const { app, BrowserWindow, net } = require('electron');
const { applyUserData } = require('../src/core/app-paths');
applyUserData(app);
const { HOOK } = require('../src/core/hook');
const { ChapterAssembler } = require('../src/core/assembler');
const { upgradeCoverUrl } = require('../src/core/images');

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.split('=')[1] : fallback;
};
const BOOK = arg('book', '5f432b60813abb7acg012dbc');
const TURNS = parseInt(arg('turns', '6'), 10);
const URL = 'https://weread.qq.com/web/reader/' + BOOK;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1220,
    height: 920,
    show: true,
    webPreferences: { partition: 'persist:weread', contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  const wc = win.webContents;
  try {
    wc.debugger.attach('1.3');
  } catch (e) {
    log('debugger attach failed:', e.message);
  }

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

  const state = await wc.executeJavaScript(
    `({ hooked: !!window.__wr_hooked, canvases: document.querySelectorAll('canvas').length, title: document.title })`,
    true
  );
  log('state ', JSON.stringify(state));

  // cover: the reader reports the 84x120 thumbnail (s_xxx.jpg); swap to t9_xxx.jpg
  const coverUrl = await wc
    .executeJavaScript(
      `(() => { const st = window.__INITIAL_STATE__ || {}; const info = (st.reader && st.reader.bookInfo) || st.bookInfo || {}; return info.cover || ''; })()`,
      true
    )
    .catch(() => '');
  if (coverUrl) {
    const large = upgradeCoverUrl(coverUrl);
    try {
      const res = await net.fetch(large, { headers: { Referer: 'https://weread.qq.com/' } });
      const buf = Buffer.from(await res.arrayBuffer());
      log(
        'cover', JSON.stringify({ original: coverUrl, large, status: res.status, bytes: buf.length, jpeg: buf[0] === 0xff && buf[1] === 0xd8 })
      );
    } catch (err) {
      log('cover fetch failed:', err.message);
    }
  }

  const catalog = await wc
    .executeJavaScript(
      `(() => { const b = document.querySelector('button.readerControls_item.catalog, .readerControls_item.catalog'); if (b) b.click(); return true; })()`,
      true
    )
    .catch(() => false);
  if (catalog) await wait(1500);
  const catalogItems = await wc.executeJavaScript(
    `Array.from(document.querySelectorAll('.readerCatalog_list_item')).map((n) => (n.innerText || '').replace(/\\n/g, ' ').trim()).filter(Boolean)`,
    true
  );
  log('catalog', JSON.stringify(catalogItems.slice(0, 6)), 'items=' + catalogItems.length);

  const assembler = new ChapterAssembler({ catalog: catalogItems, startTitle: catalogItems[0] || '扉页' });

  for (let turn = 0; turn <= TURNS; turn += 1) {
    if (turn) {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'PageDown' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'PageDown' });
      await wait(4000);
    }
    const chars = await wc.executeJavaScript('window.__wr_drain ? window.__wr_drain() : []', true);
    const frame = assembler.pushFrame({ chars, images: [] });
    log(
      `turn ${turn}: glyphs=${String(chars.length).padStart(4)} lines=${String(frame.lines).padStart(3)} gotAny=${frame.gotAny} chars=${String(assembler.liveChars).padStart(5)} 《${frame.title.slice(0, 16)}》`
    );
    if (frame.gotAny) {
      const lastChapter = assembler.chapters[assembler.chapters.length - 1];
      if (lastChapter) log('   closed chapter: 《' + lastChapter.title + '》 ' + lastChapter.textLen + ' 字');
    }
  }

  const count = assembler.chapterCount + 1;
  log('--- result: closed chapters =', assembler.chapterCount, '| live chars =', assembler.liveChars, '| closed chars =', assembler.totalChars);
  log('done');
  app.quit();
});
