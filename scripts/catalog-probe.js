#!/usr/bin/env node
'use strict';
/**
 * catalog-probe.js — inspect the reader's table of contents DOM.
 *
 *   ./node_modules/.bin/electron scripts/catalog-probe.js [--book=<id>]
 */
const { app, BrowserWindow } = require('electron');
const { applyUserData } = require('../src/core/app-paths');
applyUserData(app);
const { HOOK } = require('../src/core/hook');

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.split('=')[1] : fallback;
};
const BOOK = arg('book', '5f432b60813abb7acg012dbc');
const URL = 'https://weread.qq.com/web/reader/' + BOOK;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1220, height: 920, show: true, webPreferences: { partition: 'persist:weread', sandbox: true, contextIsolation: true } });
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
  await wait(4000);

  const info = await wc.executeJavaScript(
    `(() => { const st = window.__INITIAL_STATE__ || {}; const b = (st.reader && st.reader.bookInfo) || {}; return { title: b.title, cover: b.cover, chapters: (st.reader && st.reader.chapterInfos) ? 1 : 0 }; })()`,
    true
  );
  console.log('bookInfo', JSON.stringify(info));

  const clicked = await wc.executeJavaScript(
    `(() => { const b = document.querySelector('button.readerControls_item.catalog, .readerControls_item.catalog'); if (b) { b.click(); return true; } return false; })()`,
    true
  );
  console.log('catalog button clicked:', clicked);
  await wait(2500);

  const dump = await wc.executeJavaScript(
    `(() => {
      const q = (s) => document.querySelectorAll(s).length;
      const texts = (s) => Array.from(document.querySelectorAll(s)).map((n) => (n.innerText || '').replace(/\\n/g, ' ').trim()).filter(Boolean);
      const a = texts('.readerCatalog_list_item');
      const b = texts('.outline_section_item_content_text_content');
      const c = texts('.readerCatalog_list_item_wrapper');
      return {
        counts: {
          readerCatalog_list_item: q('.readerCatalog_list_item'),
          outline_section_item_content_text_content: q('.outline_section_item_content_text_content'),
          readerCatalog_list_item_wrapper: q('.readerCatalog_list_item_wrapper'),
          anyCatalog: q('[class*="Catalog"]')
        },
        catalogItems: a.slice(0, 12),
        outlineItems: b.slice(0, 12),
        wrapperItems: c.slice(0, 12),
        catalogTotal: a.length, outlineTotal: b.length, wrapperTotal: c.length
      };
    })()`,
    true
  );
  console.log(JSON.stringify(dump, null, 1).slice(0, 3000));
  app.quit();
});
