#!/usr/bin/env node
'use strict';
/** cover-probe.js — which cover URLs does the live page actually contain? */
const { app, BrowserWindow, net } = require('electron');
const { applyUserData } = require('../src/core/app-paths');
applyUserData(app);
const { HOOK } = require('../src/core/hook');

const BOOK = process.argv.find((a) => a.startsWith('--book='))?.split('=')[1] || '5f432b60813abb7acg012dbc';
const URL = 'https://weread.qq.com/web/reader/' + BOOK;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1220, height: 920, show: true, webPreferences: { partition: 'persist:weread', sandbox: true, contextIsolation: true } });
  const wc = win.webContents;
  wc.debugger.attach('1.3');
  const load = async () => {
    await new Promise((r) => {
      wc.once('did-finish-load', r);
      win.loadURL(URL).catch(() => {});
      setTimeout(r, 30000);
    });
  };
  await load();
  await wc.debugger.sendCommand('Page.enable');
  await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: HOOK });
  await load();
  win.focus();
  await wait(4000);

  const data = await wc.executeJavaScript(
    `(() => {
       const st = window.__INITIAL_STATE__ || {};
       const info = (st.reader && st.reader.bookInfo) || st.bookInfo || {};
       const out = [];
       document.querySelectorAll('img').forEach((img) => {
         const src = img.currentSrc || img.src || '';
         if (!src || src.indexOf('data:') === 0) return;
         if (!/cover/i.test(src) && !/cover/i.test(String(img.className || ''))) return;
         const r = img.getBoundingClientRect();
         let ctx = '';
         let el = img;
         for (let i = 0; i < 5 && el; i += 1, el = el.parentElement) ctx = ' ' + (el.innerText || '').slice(0, 120) + ctx;
         out.push({ src, cls: String(img.className || ''), w: Math.round(r.width), h: Math.round(r.height), ctx: ctx.replace(/\\s+/g, ' ').slice(0, 160) });
       });
       const meta = Array.from(document.querySelectorAll('meta[property="og:image"], meta[name="og:image"]')).map((m) => m.content);
       return { title: info.title || '', bookId: info.bookId || '', infoCover: info.cover || '', imgs: out, meta };
     })()`,
    true
  );
  console.log(JSON.stringify(data, null, 1).slice(0, 2500));

  for (const cand of (data.imgs || []).slice(0, 4)) {
    for (const variant of [cand.src, cand.src.replace('/t6_', '/t9_').replace('/s_', '/t9_')]) {
      try {
        const res = await net.fetch(variant, { headers: { Referer: 'https://weread.qq.com/' } });
        const buf = Buffer.from(await res.arrayBuffer());
        console.log('fetch', res.status, buf.length, 'jpeg=' + (buf[0] === 0xff && buf[1] === 0xd8), variant.slice(0, 120));
      } catch (err) {
        console.log('fetch err', variant.slice(0, 80), err.message);
      }
    }
  }
  app.quit();
});
