'use strict';
/**
 * main.js — Electron main process.
 *
 * Responsibilities
 *  1. UI window (renderer/) — dark, framework-free.
 *  2. Reader window on the `persist:weread` partition so one QR login survives
 *     app restarts.
 *  3. Canvas hook injection through the stable CDP API
 *     (debugger.attach + Page.addScriptToEvaluateOnNewDocument).
 *  4. Page turning (sendInputEvent), chapter assembly, image download, EPUB.
 */

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, shell, session, net, dialog, nativeTheme } = require('electron');

const { HOOK, IMAGES_SNIPPET } = require('./core/hook');
const { extractBookId, isValidBookId, readerUrl } = require('./core/bookid');
const { ensureDir } = require('./core/book');
const { runExportJob } = require('./core/pipeline');

// Deterministic storage location shared with the maintenance scripts.
const { applyUserData, partitionStorageDir } = require('./core/app-paths');
applyUserData(app);
nativeTheme.themeSource = 'dark'; // the UI is dark-only by design

const PARTITION = 'persist:weread';
const OUTPUT_ROOT = path.join(app.getPath('documents'), '微信读书导出');
const APP_ICON = path.join(__dirname, '..', 'build', 'icon.png');

let uiWin = null;
let readerWin = null;
let job = null; // current export job

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function send(channel, payload) {
  if (uiWin && !uiWin.isDestroyed()) uiWin.webContents.send(channel, payload);
}
function log(msg, level = 'info') {
  const line = String(msg);
  console.log('[weread:' + level + '] ' + line);
  send('export:log', { msg: line, level, ts: Date.now() });
}
function progress(p) {
  send('export:progress', p);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function readerSession() {
  return session.fromPartition(PARTITION);
}

async function isLoggedIn() {
  try {
    const ses = readerSession();
    const [vid] = await ses.cookies.get({ name: 'wr_vid' });
    return !!vid;
  } catch (_) {
    return false;
  }
}

/** Login state + nickname, for the UI badge. */
async function getLoginState() {
  const ses = readerSession();
  let vid = null;
  try {
    [vid] = await ses.cookies.get({ name: 'wr_vid' });
  } catch (_) {
    return { loggedIn: false };
  }
  if (!vid) return { loggedIn: false };

  let name = '';
  let avatar = '';
  try {
    const res = await ses.fetch('https://weread.qq.com/web/user/info', { headers: { Accept: 'application/json' } });
    if (res.ok) {
      const body = await res.json();
      const user = body.user || body.data || body;
      name = user.name || user.nickname || user.userName || '';
      avatar = user.avatar || user.avatarUrl || '';
    }
  } catch (_) {
    /* offline or endpoint changed — fall back to the cookie */
  }
  if (!name) {
    try {
      const [c] = await ses.cookies.get({ name: 'wr_name' });
      if (c && c.value) name = decodeURIComponent(c.value);
    } catch (_) {
      /* ignore */
    }
  }
  return { loggedIn: true, name, avatar, vid: vid.value };
}

/** Electron net.fetch keeps the app's proxy/DNS behaviour and lets us set Referer. */
async function fetchImpl(url, opts = {}) {
  return net.fetch(url, { headers: opts.headers || {}, bypassCustomProtocolHandlers: true });
}

/* ------------------------------------------------------------------ *
 * Login (persist:weread partition)
 * ------------------------------------------------------------------ */

let loginWin = null;

function broadcastLogin(state) {
  send('login:state', state);
}

/**
 * Open weread.qq.com in the persistent partition and wait for `wr_vid`.
 * The window is closed automatically once the QR scan lands.
 */
async function openLoginWindow(timeoutMs = 5 * 60 * 1000) {
  if (loginWin && !loginWin.isDestroyed()) {
    loginWin.focus();
  } else {
    loginWin = new BrowserWindow({
      width: 1020,
      height: 830,
      title: '微信读书登录（用手机微信扫码）',
      icon: APP_ICON,
      backgroundColor: '#ffffff',
      webPreferences: { partition: PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    loginWin.loadURL('https://weread.qq.com/').catch((e) => log('登录页加载失败: ' + e.message, 'warn'));
    loginWin.on('closed', () => {
      loginWin = null;
    });
    log('已打开登录窗口：请在窗口中用微信扫码');
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isLoggedIn()) {
      const state = await getLoginState();
      log('登录成功' + (state.name ? '：' + state.name : ''), 'ok');
      broadcastLogin(state);
      if (loginWin && !loginWin.isDestroyed()) loginWin.close();
      return state;
    }
    if (!loginWin || loginWin.isDestroyed()) return { loggedIn: false, cancelled: true };
    await wait(1500);
  }
  if (loginWin && !loginWin.isDestroyed()) loginWin.close();
  return { loggedIn: false, timedOut: true };
}

/** Clear cookies + site storage of the reader partition. */
async function logout() {
  const ses = readerSession();
  const cookies = await ses.cookies.get({}).catch(() => []);
  for (const c of cookies) {
    const host = String(c.domain || '').replace(/^\./, '');
    const url = (c.secure === false ? 'http://' : 'https://') + host + (c.path || '/');
    await ses.cookies.remove(url, c.name).catch(() => {});
  }
  await ses.clearStorageData().catch(() => {});
  await ses.clearCache().catch(() => {});
  log('已退出登录：清除 cookies 与站点存储', 'warn');
  const state = { loggedIn: false };
  broadcastLogin(state);
  return state;
}

/** Import a Playwright storageState dump (avoids a second QR scan). */
async function importStorageState(stateOrPath) {
  const { storageStateToCookies } = require('./core/cookies');
  let state = stateOrPath;
  if (typeof stateOrPath === 'string') {
    state = JSON.parse(fs.readFileSync(stateOrPath, 'utf8'));
  }
  const cookies = storageStateToCookies(state);
  const ses = readerSession();
  let imported = 0;
  for (const c of cookies) {
    try {
      await ses.cookies.set(c);
      imported += 1;
    } catch (err) {
      log('cookie 写入失败 ' + c.name + ': ' + err.message, 'warn');
    }
  }
  log('已导入 ' + imported + '/' + cookies.length + ' 条 cookie');
  const result = { imported, total: cookies.length, state: await getLoginState() };
  broadcastLogin(result.state);
  return result;
}

/** Zip the partition storage + plain cookies so another install can log in. */
async function exportLoginState() {
  const { packLoginState } = require('./core/login-state');
  const win = uiWin && !uiWin.isDestroyed() ? uiWin : null;
  const suggested = path.join(app.getPath('downloads'), 'weread-login-state.zip');
  const res = await dialog.showSaveDialog(win, {
    title: '导出登录态（含登录凭证，勿分享）',
    defaultPath: suggested,
    filters: [{ name: 'Zip', extensions: ['zip'] }],
  });
  if (res.canceled || !res.filePath) return { cancelled: true };

  const ses = readerSession();
  const cookies = await ses.cookies.get({}).catch(() => []);
  const packed = await packLoginState({ storageDir: partitionStorageDir(app), cookies });
  fs.writeFileSync(res.filePath, packed.buffer);
  log('登录态已导出：' + res.filePath + '（' + Math.round(packed.buffer.length / 1024) + ' KB，含凭证请勿上传）', 'warn');
  return { filePath: res.filePath, bytes: packed.buffer.length, files: packed.files, cookies: packed.cookies };
}

/** Restore a zip produced by exportLoginState() and replay its cookies. */
async function importLoginState() {
  const { unpackLoginState } = require('./core/login-state');
  const win = uiWin && !uiWin.isDestroyed() ? uiWin : null;
  const res = await dialog.showOpenDialog(win, {
    title: '导入登录态',
    properties: ['openFile'],
    filters: [{ name: 'Zip', extensions: ['zip'] }],
  });
  if (res.canceled || !res.filePaths.length) return { cancelled: true };
  const file = res.filePaths[0];

  const { normalizeElectronCookie } = require('./core/cookies');
  const unpacked = await unpackLoginState(fs.readFileSync(file), partitionStorageDir(app));
  const ses = readerSession();
  let applied = 0;
  for (const raw of unpacked.cookies) {
    const c = normalizeElectronCookie(raw);
    if (!c) continue;
    try {
      await ses.cookies.set(c);
      applied += 1;
    } catch (err) {
      log('恢复 cookie 失败 ' + c.name + ': ' + err.message, 'warn');
    }
  }
  log('登录态已导入：' + unpacked.files + ' 个文件，' + applied + '/' + unpacked.cookies.length + ' 条 cookie', 'ok');
  const state = await getLoginState();
  broadcastLogin(state);
  if (!state.loggedIn) log('导入的登录态里没有可用的 wr_vid，请改用扫码登录', 'warn');
  return { file, files: unpacked.files, applied, cookies: unpacked.cookies.length, state };
}

/* ------------------------------------------------------------------ *
 * Windows
 * ------------------------------------------------------------------ */

function createUiWindow() {
  uiWin = new BrowserWindow({
    width: 940,
    height: 720,
    minWidth: 780,
    minHeight: 560,
    title: '微信读书导出',
    icon: APP_ICON,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    backgroundColor: '#14161a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  uiWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  uiWin.on('closed', () => {
    uiWin = null;
    if (job) job.cancel = true;
  });
}

async function createReaderWindow(bookId) {
  if (readerWin && !readerWin.isDestroyed()) {
    try {
      readerWin.close();
    } catch (_) {
      /* ignore */
    }
  }
  log('创建阅读窗口…');
  readerWin = new BrowserWindow({
    width: 1220,
    height: 920,
    title: '微信读书（登录 / 抓取中，请勿关闭）',
    icon: APP_ICON,
    backgroundColor: '#ffffff',
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  const hooked = attachDebugger(readerWin);

  readerWin.on('closed', () => {
    readerWin = null;
    if (job) job.cancel = true;
  });

  const url = readerUrl(bookId);
  log('打开阅读页 ' + url);
  await loadWithTimeout(readerWin, url, 45000);
  log('阅读页加载完成');

  // CDP commands only answer once a document exists, so the hook is installed
  // after the first load and then the page is reloaded once: the script is
  // registered for new documents, so from now on every navigation has it.
  if (hooked) await installHookAndReload(readerWin, url);
  else fallbackHook(readerWin);

  return readerWin;
}

const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error(label + ' 超时')), ms)),
  ]);

/**
 * loadURL never resolves for SPAs that keep a socket open in some builds;
 * cap the wait so the export flow can still proceed (the user sees the page).
 */
function loadWithTimeout(win, url, ms) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      log('页面加载超过 ' + Math.round(ms / 1000) + ' 秒，继续（不阻塞导出）', 'warn');
      resolve('timeout');
    }, ms);
  });
  return Promise.race([win.loadURL(url).catch((err) => log('页面加载告警: ' + err.message, 'warn')), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Attach the debugger; returns true when the channel is usable. */
function attachDebugger(win) {
  try {
    win.webContents.debugger.attach('1.3');
    win.webContents.debugger.on('detach', (_e, reason) => log('调试器断开: ' + reason, 'warn'));
    win.__hookVia = 'cdp';
    return true;
  } catch (err) {
    log('调试器附加失败: ' + err.message, 'warn');
    win.__hookVia = 'fallback';
    return false;
  }
}

async function installHookAndReload(win, url) {
  const wc = win.webContents;
  try {
    await withTimeout(wc.debugger.sendCommand('Page.enable'), 5000, 'Page.enable');
    await withTimeout(wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: HOOK }), 5000, 'addScript');
    log('Canvas 钩子已注入（Page.addScriptToEvaluateOnNewDocument），重载页面使其对新文档生效…');
    const current = wc.getURL() || url;
    await loadWithTimeout(win, current, 45000);
    const ok = await wc.executeJavaScript('!!window.__wr_hooked', true).catch(() => false);
    log(ok ? '钩子已就绪（__wr_hooked = true）' : '钩子未生效，改走兜底注入', ok ? 'info' : 'warn');
    if (!ok) fallbackHook(win);
  } catch (err) {
    log('CDP 注入失败，改用 executeJavaScript 兜底: ' + err.message, 'warn');
    win.__hookVia = 'fallback';
    fallbackHook(win);
  }
}

/** Inject on every navigation; used when the debugger channel is unavailable. */
function fallbackHook(win) {
  const wc = win.webContents;
  const inject = () =>
    wc
      .executeJavaScript(HOOK, true)
      .then(() => log('Canvas 钩子已通过 executeJavaScript 注入（兜底）'))
      .catch(() => {});
  wc.on('dom-ready', inject);
  wc.on('did-navigate-in-page', inject);
}

/* ------------------------------------------------------------------ *
 * Reader page control
 * ------------------------------------------------------------------ */

const run = (code, userGesture = true) => {
  if (!readerWin || readerWin.isDestroyed()) throw new Error('阅读窗口已关闭');
  return readerWin.webContents.executeJavaScript(code, userGesture);
};

/** Horizontal two-column mode: removes the virtual-scroll shard gaps. */
async function ensureDoubleColumn() {
  try {
    const probe = () =>
      run(`(() => ({
        canvases: document.querySelectorAll('canvas').length,
        horizontalBtn: !!document.querySelector('.readerControls_item.isHorizontalReader'),
        normalBtn: !!document.querySelector('button.readerControls_item.isNormalReader, .readerControls_item.isNormalReader')
      }))()`);

    let state = await probe();
    if (state.canvases >= 2) {
      log('阅读器已是双栏模式（' + state.canvases + ' 块画布），无需切换');
      return;
    }
    if (state.horizontalBtn) {
      await run(`(() => { const b = document.querySelector('.readerControls_item.isHorizontalReader'); if (b) b.click(); return true; })()`);
      log('已点击「横向翻页」按钮');
      await wait(2500);
      state = await probe();
      if (state.canvases >= 2) {
        log('已切换到双栏翻页模式');
        return;
      }
    }
    if (state.normalBtn) {
      await run(`(() => { const b = document.querySelector('button.readerControls_item.isNormalReader, .readerControls_item.isNormalReader'); if (b) b.click(); return true; })()`);
      await wait(2500);
      state = await probe();
      if (state.canvases >= 2) {
        log('已切换到双栏翻页模式（旧版按钮）');
        return;
      }
    }
    log('未能确认双栏模式（画布 ' + state.canvases + ' 块），沿用当前排版', 'warn');
  } catch (err) {
    log('切换双栏失败: ' + err.message, 'warn');
  }
}

async function readBookMeta(bookId) {
  const meta = await run(`(() => {
    const st = window.__INITIAL_STATE__ || {};
    const info = (st.reader && st.reader.bookInfo) || st.bookInfo || {};
    // Collect every cover-looking <img> with the text of its surrounding panel:
    // bookInfo.cover is unreliable, the DOM is the source of truth.
    const candidates = [];
    document.querySelectorAll('img').forEach((img) => {
      const src = img.currentSrc || img.src || '';
      if (!src || src.indexOf('data:') === 0) return;
      if (!/cover/i.test(src) && !/cover/i.test(String(img.className || ''))) return;
      let ctx = '';
      let el = img;
      for (let i = 0; i < 5 && el; i += 1, el = el.parentElement) ctx = ' ' + (el.innerText || '').slice(0, 160) + ctx;
      candidates.push({ src, cls: String(img.className || ''), ctx: ctx.replace(/\\s+/g, ' ').slice(0, 400) });
    });
    const og = Array.from(document.querySelectorAll('meta[property="og:image"], meta[name="og:image"]')).map((m) => m.content).filter(Boolean);
    for (const src of og) candidates.push({ src, cls: 'og:image', ctx: document.title });
    return {
      title: info.title || (document.title || '').replace(/\\s*-\\s*微信读书.*$/, '').trim(),
      author: info.author || '',
      cover: info.cover || '',
      coverCandidates: candidates,
      intro: info.intro || '',
      publisher: info.publisher || '',
      pageBookId: info.bookId || ''
    };
  })()`).catch(() => ({}));
  return Object.assign({ bookId }, meta, { title: meta.title || bookId, coverCandidates: meta.coverCandidates || [] });
}

/**
 * The reader ignores synthetic `element.click()` on its control bar (the panel
 * simply stays display:none), so every UI interaction goes through a real
 * mouse event at the element's centre, exactly like a user click.
 */
async function clickAt(x, y) {
  if (!readerWin || readerWin.isDestroyed()) return false;
  const wc = readerWin.webContents;
  wc.sendInputEvent({ type: 'mouseMove', x, y });
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  return true;
}

/** Centre point of the first visible element matching `sel`. */
async function pointOf(sel) {
  return run(
    `(() => {
       const n = document.querySelector(${JSON.stringify(sel)});
       if (!n) return null;
       const r = n.getBoundingClientRect();
       if (!r.width || !r.height) return null;
       return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
     })()`,
    false
  ).catch(() => null);
}

async function clickSelector(sel) {
  const p = await pointOf(sel);
  if (!p) return false;
  return clickAt(p.x, p.y);
}

async function catalogPanelOpen() {
  return run(
    `(() => { const n = document.querySelector('.readerCatalog'); return !!n && n.getBoundingClientRect().width > 0; })()`,
    false
  ).catch(() => false);
}

/** Open / close the TOC panel (same button toggles it). */
async function toggleCatalogPanel(open) {
  const isOpen = await catalogPanelOpen();
  if (isOpen === !!open) return isOpen;
  const clicked = await clickSelector('button.readerControls_item.catalog') || (await clickSelector('.readerControls_item.catalog'));
  if (!clicked) return isOpen;
  await wait(open ? 1400 : 700);
  return catalogPanelOpen();
}

/**
 * The TOC panel exposes two lists:
 *   .readerCatalog_list_item                  coarse chapters (6 for a 30-section book)
 *   [class*="outline_section_item_wrapper"]   full outline, with level_N classes
 * Level 1-3 of the outline are real headings; level 4 entries are body snippets
 * that must NOT become chapters. Coarse chapters are kept because they include
 * front matter (扉页), which is the best "start of book" jump target.
 */
async function readCatalog() {
  await toggleCatalogPanel(true);
  const data = await run(`(() => {
    const clean = (t) => (t || '').replace(/\\s+/g, ' ').trim();
    const outline = Array.from(document.querySelectorAll('[class*="outline_section_item_wrapper"]')).map((n) => {
      const lv = /outline_section_item_level_(\\d)/.exec(n.className || '');
      const span = n.querySelector('.outline_section_item_content_text_content');
      return { level: lv ? parseInt(lv[1], 10) : 4, text: clean(span ? span.innerText : n.innerText) };
    }).filter((o) => o.text);
    const cats = Array.from(document.querySelectorAll('.readerCatalog_list_item'))
      .map((n) => clean(n.innerText)).filter(Boolean);
    return { outline, cats };
  })()`).catch(() => ({ outline: [], cats: [] }));
  await toggleCatalogPanel(false);

  const strip = (t) => t.replace(/\s*当前读到.*$/, '').replace(/\s+/g, ' ').trim();
  const outline = (data.outline || []).map((o) => ({ level: o.level, text: strip(o.text) })).filter((o) => o.text);
  const headings = outline.filter((o) => o.level <= 3).map((o) => o.text);
  const cats = (data.cats || []).map(strip).filter(Boolean);

  let list = cats.concat(headings.length >= 3 ? headings : []);
  if (!list.length) list = outline.map((o) => o.text);

  const seen = new Set();
  const deduped = [];
  for (const item of list) {
    if (seen.has(item)) continue;
    seen.add(item);
    deduped.push(item);
  }
  log('目录解析：outline ' + outline.length + ' 条（标题 ' + headings.length + '），章节列表 ' + cats.length + ' 项 → 采用 ' + deduped.length + ' 项');
  return deduped;
}

/** Click a TOC entry by its visible label (real mouse event). */
async function jumpToChapter(label) {
  if (!label) return false;
  await toggleCatalogPanel(true);
  const want = String(label).replace(/\s/g, '');
  const point = await run(
    `(() => {
       const want = ${JSON.stringify(want)};
       const nodes = Array.from(document.querySelectorAll('.readerCatalog_list_item'));
       let hit = nodes.find((n) => (n.innerText || '').replace(/\\s/g, '').indexOf(want) === 0);
       if (!hit) hit = nodes.find((n) => (n.innerText || '').replace(/\\s/g, '').indexOf(want.slice(0, 6)) === 0);
       if (!hit) return null;
       hit.scrollIntoView({ block: 'center' });
       const r = hit.getBoundingClientRect();
       if (!r.width) return null;
       return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
     })()`,
    false
  ).catch(() => null);

  let ok = false;
  if (point) {
    await clickAt(point.x, point.y);
    await wait(2200);
    ok = true;
  }
  await toggleCatalogPanel(false);
  log(ok ? '已跳转到《' + label + '》' : '未能定位目录项《' + label + '》', ok ? 'info' : 'warn');
  return ok;
}

/* ------------------------------------------------------------------ *
 * Crawl driver bound to the reader window
 * ------------------------------------------------------------------ */

function createDriver() {
  // Which key turns a page depends on the reader build: current builds honour
  // PageDown, older ones only ArrowRight. Start with PageDown (verified live)
  // and flip strategy after two consecutive pages with no new glyphs.
  let mode = 'pagedown';
  let emptyTurns = 0;
  const press = (keyCode) => {
    const wc = readerWin.webContents;
    wc.sendInputEvent({ type: 'keyDown', keyCode });
    wc.sendInputEvent({ type: 'keyUp', keyCode });
  };
  return {
    async waitStable(timeoutMs) {
      // The reader animates the column swap: sampling immediately after the key
      // press catches half-drawn pages. Give it ~0.9s, then wait for the glyph
      // count to hold still for three consecutive samples.
      await wait(1200);
      const t0 = Date.now();
      let last = -1;
      let stable = 0;
      while (Date.now() - t0 < timeoutMs) {
        let n = 0;
        try {
          n = await run('window.__wr_count ? window.__wr_count() : 0', false);
        } catch (_) {
          n = 0;
        }
        if (n > 0) {
          if (n === last) {
            stable += 1;
            if (stable >= 4) return n;
          } else {
            last = n;
            stable = 0;
          }
        }
        await wait(180);
      }
      return Math.max(last, 0);
    },
    async drainChars() {
      const first = await run('window.__wr_drain ? window.__wr_drain() : []', false);
      // the reader sometimes keeps drawing after the count looked stable; pick
      // up a late partial page so paragraphs are not cut mid-sentence
      await wait(260);
      const more = await run('window.__wr_count ? window.__wr_count() : 0', false).catch(() => 0);
      if (more > 0) {
        const extra = await run('window.__wr_drain()', false).catch(() => []);
        return first.concat(extra || []);
      }
      return first;
    },
    async getImages() {
      return run(IMAGES_SNIPPET, false);
    },
    async turnPage() {
      if (!readerWin || readerWin.isDestroyed()) throw new Error('阅读窗口已关闭');
      readerWin.webContents.focus();
      press(mode === 'pagedown' ? 'PageDown' : 'Right');
    },
    /** collector hint: adapt when a turn produced nothing */
    noteFrame(gotAny) {
      if (gotAny) {
        emptyTurns = 0;
        return;
      }
      emptyTurns += 1;
      // an empty turn usually means the page did not move: restore focus and
      // nudge the reader before deciding the book is over
      try {
        readerWin.webContents.focus();
        clickAt(640, 450);
      } catch (_) {
        /* window may be closing */
      }
      if (emptyTurns >= 4) {
        mode = mode === 'pagedown' ? 'right' : 'pagedown';
        emptyTurns = 0;
        log('翻页键切换为 ' + (mode === 'pagedown' ? 'PageDown' : '→'));
      }
    },
    get mode() {
      return mode;
    },
  };
}

/* ------------------------------------------------------------------ *
 * Export job
 * ------------------------------------------------------------------ */

async function waitForLogin(timeoutSec = 300) {
  const state = await getLoginState();
  if (state.loggedIn) {
    broadcastLogin(state);
    return true;
  }
  log('尚未登录：请在弹出的登录窗口中用微信扫码', 'warn');
  progress({ phase: 'login', needLogin: true });
  const res = await openLoginWindow(timeoutSec * 1000);
  if (!res.loggedIn) return false;
  progress({ phase: 'login', needLogin: false });
  return true;
}

async function startExport(input, options = {}) {
  const bookId = extractBookId(input);
  if (!isValidBookId(bookId)) throw new Error('无法识别书籍 ID：' + input);

  job = { cancel: false, bookId };
  ensureDir(OUTPUT_ROOT);
  progress({ phase: 'opening', chapters: 0, chars: 0, pages: 0 });

  // Login gate first: a logged-in session goes straight to the reader window,
  // a guest gets the QR window instead of a silent dead end.
  if (!(await waitForLogin())) {
    progress({ phase: 'login', needLogin: true });
    throw new Error('未登录：请点右上角「登录」用微信扫码后再导出');
  }

  await createReaderWindow(bookId);
  await ensureDoubleColumn();
  await wait(1200);

  // The Electron side is only a reader adapter; all export logic lives in
  // src/core/pipeline.js so it can be tested without a window or a login.
  const reader = {
    readMeta: () => readBookMeta(bookId),
    readCatalog: () => readCatalog(),
    jumpTo: async (title) => {
      await jumpToChapter(title);
      await wait(2500);
    },
    driver: createDriver(),
    // discard glyphs drawn by the page we landed on before the crawl started
    reset: async () => {
      await wait(1500);
      await run('window.__wr_drain ? window.__wr_drain() : []', false).catch(() => []);
    },
  };

  try {
    const res = await runExportJob({
      reader,
      bookId,
      outputRoot: OUTPUT_ROOT,
      speed: options.speed,
      onLog: (m) => log(m),
      onProgress: (p) => progress(p),
      shouldStop: () => !job || job.cancel,
      fetchImpl,
    });
    log('EPUB 已生成: ' + res.epubPath + ' (' + Math.round(res.bytes / 1024) + ' KB)', 'ok');
    return res;
  } finally {
    if (readerWin && !readerWin.isDestroyed()) readerWin.close();
  }
}

/* ------------------------------------------------------------------ *
 * IPC
 * ------------------------------------------------------------------ */

ipcMain.handle('export:start', async (_e, payload) => {
  if (job) throw new Error('已有任务在进行中');
  try {
    return await startExport(payload.input, payload.options || {});
  } catch (err) {
    log('导出失败: ' + err.message, 'error');
    progress({ phase: 'error', message: err.message });
    throw err;
  } finally {
    job = null;
  }
});

ipcMain.handle('export:stop', async () => {
  if (!job) return false;
  job.cancel = true;
  log('已请求停止，正在收尾…', 'warn');
  return true;
});

ipcMain.handle('app:outputDir', async () => {
  ensureDir(OUTPUT_ROOT);
  return OUTPUT_ROOT;
});

ipcMain.handle('app:openOutput', async () => {
  ensureDir(OUTPUT_ROOT);
  return shell.openPath(OUTPUT_ROOT);
});

ipcMain.handle('app:reveal', async (_e, p) => {
  if (p && fs.existsSync(p)) return shell.showItemInFolder(p);
  return shell.openPath(OUTPUT_ROOT);
});

ipcMain.handle('app:openReader', async (_e, bookId) => {
  const id = extractBookId(bookId);
  if (!isValidBookId(id)) throw new Error('无效书籍 ID');
  await createReaderWindow(id);
  return true;
});

ipcMain.handle('app:loginStatus', async () => getLoginState());

ipcMain.handle('login:status', async () => getLoginState());

ipcMain.handle('login:open', async () => {
  const state = await openLoginWindow();
  return state;
});

ipcMain.handle('login:logout', async () => logout());

ipcMain.handle('login:exportState', async () => exportLoginState());

ipcMain.handle('login:importState', async () => importLoginState());

ipcMain.handle('login:import', async (_e, filePath) => {
  const defaultPath = path.join(app.getPath('home'), '.weread-assets', 'storage-state.json');
  const file = filePath || defaultPath;
  if (!fs.existsSync(file)) throw new Error('找不到登录态文件: ' + file);
  return importStorageState(file);
});

/* ------------------------------------------------------------------ *
 * Lifecycle
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * Smoke modes (used by the automated acceptance run):
 *   --smoke-test              open the UI, probe it over IPC, quit
 *   --smoke-reader=<bookId>   open the reader, verify the canvas hook, quit
 * ------------------------------------------------------------------ */

const SMOKE_UI = process.argv.includes('--smoke-test');
const SMOKE_READER_ARG = process.argv.find((a) => a.startsWith('--smoke-reader='));
const SMOKE_READER = SMOKE_READER_ARG ? SMOKE_READER_ARG.split('=')[1] : '';
const EXPORT_ARG = process.argv.find((a) => a.startsWith('--export='));
const EXPORT_SPEED_ARG = process.argv.find((a) => a.startsWith('--speed='));

function runUiSmoke() {
  const probe = async () => {
    try {
      await wait(800);
      const res = await uiWin.webContents.executeJavaScript(
        `({
          title: document.title,
          api: typeof window.weread === 'object' && typeof window.weread.start === 'function',
          buttons: Array.from(document.querySelectorAll('button')).map((b) => b.textContent.trim()),
          hasStats: !!document.getElementById('stat-chapters'),
          hasLog: !!document.getElementById('log'),
          authText: (document.getElementById('auth-text') || {}).textContent || '',
          loginBtn: !document.getElementById('btn-login').hidden,
          logoutBtn: !document.getElementById('btn-logout').hidden,
          font: getComputedStyle(document.body).fontFamily
        })`,
        true
      );
      console.log('SMOKE_UI ' + JSON.stringify(res));
      const shotArg = process.argv.find((a) => a.startsWith('--screenshot='));
      if (shotArg) {
        const target = shotArg.split('=')[1];
        const img = await uiWin.webContents.capturePage();
        fs.writeFileSync(target, img.toPNG());
        console.log('SMOKE_SHOT ' + target);
      }
    } catch (err) {
      console.log('SMOKE_UI_ERROR ' + err.message);
    } finally {
      setTimeout(() => app.quit(), 400);
    }
  };
  if (uiWin.webContents.isLoading()) uiWin.webContents.once('did-finish-load', probe);
  else probe();
}

async function runReaderSmoke(bookId) {
  try {
    await createReaderWindow(bookId || '3300207802k3');
    await wait(9000);
    const probe = await readerWin.webContents.executeJavaScript(
      `({
        hooked: !!window.__wr_hooked,
        count: typeof window.__wr_count === 'function' ? window.__wr_count() : -1,
        hasCanvas: document.querySelectorAll('canvas').length,
        title: document.title,
        url: location.href,
        loggedIn: !!document.cookie
      })`,
      true
    );
    console.log('SMOKE_READER ' + JSON.stringify(probe));
  } catch (err) {
    console.log('SMOKE_READER_ERROR ' + err.message);
  } finally {
    setTimeout(() => app.quit(), 400);
  }
}

app.whenReady().then(() => {
  if (process.platform === 'darwin' && app.dock && fs.existsSync(APP_ICON)) {
    try {
      app.dock.setIcon(APP_ICON);
    } catch (_) {
      /* dock icon is cosmetic */
    }
  }
  createUiWindow();
  if (SMOKE_UI) runUiSmoke();
  if (SMOKE_READER) runReaderSmoke(SMOKE_READER);
  if (EXPORT_ARG) {
    const target = EXPORT_ARG.split('=')[1];
    const speed = EXPORT_SPEED_ARG ? EXPORT_SPEED_ARG.split('=')[1] : 'normal';
    startExport(target, { speed })
      .then((res) => {
        console.log('EXPORT_OK ' + JSON.stringify(res));
        setTimeout(() => app.quit(), 500);
      })
      .catch((err) => {
        console.log('EXPORT_FAIL ' + err.message);
        setTimeout(() => app.exit(1), 500);
      });
  }

  // Optional: reuse the Python exporter's Playwright profile without a second scan.
  const statePath = process.env.WEREAD_STORAGE_STATE;
  if (statePath && fs.existsSync(statePath)) {
    importStorageState(statePath)
      .then((r) => log('已从 ' + statePath + ' 导入登录态：' + (r.state.loggedIn ? '已登录' : '未登录')))
      .catch((e) => log('导入登录态失败: ' + e.message, 'warn'));
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createUiWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (job) job.cancel = true;
});
