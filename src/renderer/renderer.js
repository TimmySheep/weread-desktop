'use strict';

const $ = (id) => document.getElementById(id);
const els = {
  input: $('book-input'),
  start: $('btn-start'),
  stop: $('btn-stop'),
  folder: $('btn-folder'),
  clear: $('btn-clear'),
  login: $('btn-login'),
  exportState: $('btn-export-state'),
  importState: $('btn-import-state'),
  logout: $('btn-logout'),
  auth: $('auth'),
  authText: $('auth-text'),
  log: $('log'),
  status: $('status'),
  result: $('result'),
  bar: $('progress-bar'),
  chapters: $('stat-chapters'),
  chars: $('stat-chars'),
  pages: $('stat-pages'),
  chapter: $('stat-chapter'),
};

let busy = false;

function appendLog(msg, level) {
  const line = document.createElement('div');
  if (level && level !== 'info') line.className = level;
  const t = new Date();
  const stamp = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0') + ':' + String(t.getSeconds()).padStart(2, '0');
  line.textContent = stamp + '  ' + msg;
  els.log.appendChild(line);
  els.log.scrollTop = els.log.scrollHeight;
}

function setBusy(v) {
  busy = v;
  els.start.disabled = v;
  els.stop.disabled = !v;
  els.input.disabled = v;
  if (v) els.bar.classList.add('indeterminate');
  else els.bar.classList.remove('indeterminate');
}

function setStatus(text) {
  els.status.textContent = text;
}

function fmt(n) {
  return Number(n || 0).toLocaleString('zh-CN');
}

function onProgress(p) {
  if (p.chapters != null) els.chapters.textContent = fmt(p.chapters);
  if (p.chars != null) els.chars.textContent = fmt(p.chars);
  if (p.pages != null) els.pages.textContent = fmt(p.pages);
  if (p.currentChapter && !p.idle) els.chapter.textContent = p.currentChapter;

  switch (p.phase) {
    case 'opening':
      setStatus('正在打开阅读页…');
      els.bar.style.width = '6%';
      break;
    case 'login':
      setStatus(p.needLogin ? '等待扫码登录…' : '登录成功');
      break;
    case 'catalog':
      setStatus('读取目录…');
      if (p.bookTitle) els.chapter.textContent = p.bookTitle;
      break;
    case 'crawling':
      setStatus('抓取中 · 第 ' + fmt(p.pages) + ' 页');
      els.bar.style.width = '62%';
      break;
    case 'download':
      setStatus('下载插图与封面…');
      els.bar.style.width = '82%';
      break;
    case 'building':
      setStatus('生成 EPUB…');
      els.bar.style.width = '94%';
      break;
    case 'done':
      setStatus('完成');
      els.bar.style.width = '100%';
      els.result.textContent = 'EPUB · ' + Math.round((p.bytes || 0) / 1024) + ' KB · ' + p.chapters + ' 章 · ' + fmt(p.chars) + ' 字';
      break;
    case 'error':
      setStatus('出错');
      els.bar.style.width = '0%';
      break;
    default:
      break;
  }
}

async function start() {
  const value = els.input.value.trim();
  if (!value) {
    appendLog('请先粘贴书籍链接或 ID', 'warn');
    els.input.focus();
    return;
  }
  const speed = (document.querySelector('input[name="speed"]:checked') || {}).value || 'normal';
  els.result.textContent = '';
  els.bar.style.width = '0%';
  setBusy(true);
  setStatus('准备中…');
  appendLog('开始导出：' + value);
  try {
    const res = await window.weread.start(value, { speed });
    if (res && res.epubPath) {
      appendLog('完成 → ' + res.epubPath, 'ok');
      setStatus(res.cancelled ? '已停止（已导出已抓取部分）' : '完成');
      els.bar.style.width = '100%';
      els.result.textContent = 'EPUB · ' + Math.round(res.bytes / 1024) + ' KB · ' + res.chapters + ' 章 · ' + fmt(res.chars) + ' 字';
    }
  } catch (err) {
    appendLog(String(err && err.message ? err.message : err), 'error');
    setStatus('出错');
  } finally {
    setBusy(false);
  }
}

async function stop() {
  const ok = await window.weread.stop();
  appendLog(ok ? '已请求停止…' : '当前没有进行中的任务', ok ? 'warn' : 'dim');
  setStatus('正在停止…');
}

/* ---------------- login state ---------------- */

function renderAuth(state) {
  const loggedIn = !!(state && state.loggedIn);
  els.auth.classList.toggle('ok', loggedIn);
  els.auth.classList.toggle('off', !loggedIn);
  els.authText.textContent = loggedIn ? '已登录' + (state.name ? ' · ' + state.name : '') : '未登录';
  els.authText.title = loggedIn ? (state.name || '已登录') + '（persist:weread 分区）' : '点击「登录」用微信扫码';
  els.login.hidden = loggedIn;
  els.logout.hidden = !loggedIn;
  const hint = $('login-hint');
  if (hint) {
    hint.textContent = loggedIn
      ? '登录态已持久化在 persist:weread 分区，重启后仍然有效'
      : '首次使用需要扫码登录（登录态保存在 persist:weread 分区）';
  }
}

async function refreshAuth(log = true) {
  try {
    const state = await window.weread.loginStatus();
    renderAuth(state);
    if (log && state.loggedIn) appendLog('当前登录：' + (state.name || '已登录'), 'dim');
  } catch (err) {
    renderAuth({ loggedIn: false });
  }
}

async function doLogin() {
  els.login.disabled = true;
  setStatus('等待扫码登录…');
  appendLog('打开登录窗口，请用微信扫码');
  try {
    const state = await window.weread.loginOpen();
    renderAuth(state);
    if (state.loggedIn) {
      appendLog('登录成功' + (state.name ? '：' + state.name : ''), 'ok');
      setStatus('已登录');
    } else {
      appendLog(state.timedOut ? '登录超时，请重试' : '登录已取消', 'warn');
      setStatus('未登录');
    }
  } catch (err) {
    appendLog('登录失败: ' + (err && err.message ? err.message : err), 'error');
  } finally {
    els.login.disabled = false;
  }
}

async function doLogout() {
  appendLog('正在退出登录…', 'warn');
  try {
    const state = await window.weread.logout();
    renderAuth(state);
    appendLog('已退出登录，cookies 与站点存储已清除', 'warn');
  } catch (err) {
    appendLog('退出登录失败: ' + (err && err.message ? err.message : err), 'error');
  }
}

async function doExportState() {
  try {
    const res = await window.weread.exportLoginFile();
    if (res.cancelled) return;
    appendLog('登录态已导出：' + res.filePath + '（' + res.cookies + ' 条 cookie，含凭证请勿上传）', 'ok');
  } catch (err) {
    appendLog('导出登录态失败: ' + (err && err.message ? err.message : err), 'error');
  }
}

async function doImportState() {
  try {
    const res = await window.weread.importLoginFile();
    if (res.cancelled) return;
    renderAuth(res.state || { loggedIn: false });
    appendLog(
      res.state && res.state.loggedIn
        ? '登录态已导入（' + res.applied + '/' + res.cookies + ' 条 cookie）'
        : '导入完成，但没有可用的 wr_vid，请扫码登录',
      res.state && res.state.loggedIn ? 'ok' : 'warn'
    );
  } catch (err) {
    appendLog('导入登录态失败: ' + (err && err.message ? err.message : err), 'error');
  }
}

els.start.addEventListener('click', start);
els.stop.addEventListener('click', stop);
els.login.addEventListener('click', doLogin);
els.logout.addEventListener('click', doLogout);
els.exportState.addEventListener('click', doExportState);
els.importState.addEventListener('click', doImportState);
els.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !busy) start();
});
els.folder.addEventListener('click', () => window.weread.openOutput());
els.clear.addEventListener('click', () => (els.log.textContent = ''));

window.weread.onLog((d) => appendLog(d.msg, d.level));
window.weread.onProgress(onProgress);
window.weread.onLoginState((state) => {
  renderAuth(state);
  if (state.loggedIn) appendLog('登录态已更新：' + (state.name || '已登录'), 'ok');
});

window.weread.outputDir().then((dir) => appendLog('输出目录 ' + dir, 'dim'));
refreshAuth();
