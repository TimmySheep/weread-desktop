'use strict';
/**
 * images.js — illustration / cover downloading.
 *
 * The image CDN (res.weread.qq.com) rejects requests without a weread Referer.
 * A fetcher is injected (Electron's net.fetch in the app, node https in tests)
 * so this module stays environment agnostic.
 */

const fs = require('fs');
const path = require('path');
const { imageExt } = require('./parser');

function nameFor(src, chapterIndex, n) {
  return 'ch' + String(chapterIndex).padStart(4, '0') + '_img' + String(n).padStart(2, '0') + '.' + imageExt(src);
}

async function downloadAll({ items, dir, fetchImpl, referer = 'https://weread.qq.com/', onLog = () => {}, minBytes = 500 }) {
  fs.mkdirSync(dir, { recursive: true });
  let ok = 0;
  let skipped = 0;
  for (const item of items) {
    const fp = path.join(dir, item.name);
    if (fs.existsSync(fp) && fs.statSync(fp).size > minBytes) {
      ok += 1;
      continue;
    }
    try {
      const res = await fetchImpl(item.src, {
        headers: { Referer: referer, 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
      });
      if (!res || (res.status && res.status >= 400)) {
        skipped += 1;
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length <= minBytes) {
        skipped += 1;
        continue;
      }
      fs.writeFileSync(fp, buf);
      ok += 1;
    } catch (err) {
      skipped += 1;
      onLog('配图下载失败 ' + item.src + ': ' + err.message);
    }
  }
  if (items.length) onLog('配图就绪 ' + ok + '/' + items.length + (skipped ? '（跳过 ' + skipped + '）' : ''));
  return { ok, skipped, total: items.length };
}

/** Collect {src, name} pairs from the chapters captured so far. */
function imageTasks(chapters) {
  const out = [];
  const seen = new Set();
  for (const ch of chapters) {
    for (const im of ch.images || []) {
      if (!im.src || seen.has(im.src)) continue;
      seen.add(im.src);
      out.push({ src: im.src, name: im.name || nameFor(im.src, ch.index, out.length + 1) });
    }
  }
  return out;
}

/**
 * WeRead serves several cover sizes under the same path:
 *   s_xxx.jpg    84x120 thumbnail      (what the reading bar uses)
 *   t6_xxx.jpg   medium
 *   t9_xxx.jpg   official large art    (verified 200; 34 KB numeric / 201 KB cpplatform)
 * Swapping the file-name prefix gives the large cover with no extra API call.
 */
function upgradeCoverUrl(url) {
  if (!url) return '';
  const m = /^(.*\/)([^/?#]+)([?#].*)?$/.exec(String(url));
  if (!m) return String(url);
  const [, dir, base, tail] = m;
  // s_ (84x120 thumb) and t1_/t5_/t6_ are all smaller variants of the same
  // image; t9_ is the largest the CDN serves.
  const upgraded = /^(s|t\d)_/.test(base) ? base.replace(/^(s|t\d)_/, 't9_') : base;
  return dir + upgraded + (tail || '');
}

/** Save cover bytes returned by the reader page metadata. */
async function downloadCover({ url, dir, fetchImpl, onLog = () => {} }) {
  if (!url) return null;
  fs.mkdirSync(dir, { recursive: true });
  for (const ext of ['jpg', 'png', 'webp']) {
    const fp = path.join(dir, 'cover.' + ext);
    if (fs.existsSync(fp) && fs.statSync(fp).size > 500) return fp;
  }

  const large = upgradeCoverUrl(url);
  const candidates = large && large !== url ? [large, url] : [url];
  for (const candidate of candidates) {
    try {
      const res = await fetchImpl(candidate, {
        headers: { Referer: 'https://weread.qq.com/', 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
      });
      if (!res || (res.status && res.status >= 400)) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 500) continue;
      const isPng = buf.slice(0, 4).toString('hex') === '89504e47';
      const fp = path.join(dir, 'cover.' + (isPng ? 'png' : 'jpg'));
      fs.writeFileSync(fp, buf);
      onLog('封面已下载 (' + Math.round(buf.length / 1024) + ' KB，' + (candidate === large ? 't9 大图' : '原始尺寸') + ')');
      return fp;
    } catch (err) {
      onLog('封面下载失败 ' + candidate + ': ' + err.message);
    }
  }
  return null;
}

module.exports = { downloadAll, imageTasks, downloadCover, upgradeCoverUrl, nameFor };
