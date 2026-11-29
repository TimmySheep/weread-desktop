'use strict';
/**
 * login-state.js — portable snapshot of the persist:weread login.
 *
 * "导出登录态" zips
 *   storage/**     the Chromium partition directory (cookies DB, local storage…)
 *   cookies.json   the same cookies in plain form (session.cookies.get())
 *
 * The plain cookie list is what makes the archive usable on another machine:
 * Chromium encrypts cookie values with a per-installation key, so the raw DB is
 * only directly readable on the machine that wrote it.
 *
 * The archive contains login credentials — never upload or share it.
 */

const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');

// Caches are big, useless for logging in, and may contain page data.
const SKIP_DIRS = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'ShaderCache', 'CacheStorage', 'GrShaderCache', 'blob_storage']);

const NOTE = [
  '微信读书导出 — 登录态备份',
  '',
  '本文件包含你的微信读书登录凭证（cookies），等同于账号访问权限。',
  '只在自己设备之间搬运，不要上传网盘、不要发给任何人。',
  '',
  '导入方式：应用里点「导入登录态」并选择本 zip。',
].join('\n');

function addDirectory(zip, dirPath, prefix = 'storage') {
  let count = 0;
  const walk = (current, rel) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      const next = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(abs, next);
      }
      else if (entry.isFile()) {
        zip.file(prefix + '/' + next, fs.readFileSync(abs));
        count += 1;
      }
    }
  };
  if (dirPath && fs.existsSync(dirPath)) walk(dirPath, '');
  return count;
}

/**
 * @param {{storageDir:string, cookies:Array}} opts
 * @returns {Promise<Buffer>}
 */
async function packLoginState({ storageDir, cookies }) {
  const zip = new JSZip();
  const files = addDirectory(zip, storageDir, 'storage');
  zip.file(
    'cookies.json',
    JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), cookies: cookies || [] }, null, 2)
  );
  zip.file('README.txt', NOTE);
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  return { buffer, files, cookies: (cookies || []).length };
}

/**
 * Restore an archive into `storageDir` and return the plain cookies to replay.
 * @param {Buffer} buffer
 * @param {string} storageDir
 * @returns {Promise<{files:number, cookies:Array}>}
 */
async function unpackLoginState(buffer, storageDir) {
  const zip = await JSZip.loadAsync(buffer);
  const root = path.resolve(storageDir);
  fs.mkdirSync(root, { recursive: true });

  let files = 0;
  let cookies = [];

  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    if (name === 'cookies.json') {
      try {
        const parsed = JSON.parse(await entry.async('string'));
        cookies = Array.isArray(parsed.cookies) ? parsed.cookies : [];
      } catch (_) {
        cookies = [];
      }
      continue;
    }
    if (!name.startsWith('storage/')) continue;

    const target = path.resolve(root, name.slice('storage/'.length));
    if (target !== root && !target.startsWith(root + path.sep)) continue; // zip-slip guard
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, await entry.async('nodebuffer'));
    files += 1;
  }

  return { files, cookies };
}

module.exports = { packLoginState, unpackLoginState, NOTE };
