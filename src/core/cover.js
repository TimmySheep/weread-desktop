'use strict';
/**
 * cover.js — choose the book's own cover, never another book's.
 *
 * Why this needs validation: `__INITIAL_STATE__.reader.bookInfo.cover` is not
 * reliable. On a real page it returned a *different* book's cover
 * (`.../cover/232/23027232/s_23027232.jpg` for a book whose own cover id is
 * `cpplatform_38d7nffmsbdpxgpsthhaws`). A cover that belongs to another book is
 * worse than no cover, so:
 *
 *   1. prefer a cover URL that really appears in this page's DOM,
 *   2. accept it only when it is tied to this book — either the URL carries the
 *      bookId, or the image sits in a panel whose text contains the title,
 *   3. fall back to bookInfo.cover only if that URL also appears in the DOM,
 *   4. otherwise return null and let the exporter ship without a cover.
 */

const { upgradeCoverUrl } = require('./images');

/** Strip punctuation/space so title comparison survives the page's whitespace. */
function normTitle(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[\s\u3000·:：、，,.。?？!！()（）《》〈〉“”"'‘’\-—_/\\|]+/g, '');
}

const COVER_PATH_RE = /\/(cover|wrepub|wrefile)\//i;

/**
 * @param {{src:string, ctx?:string}} candidate
 * @param {{title?:string, bookId?:string}} book
 * @returns {{ok:boolean, via?:string, reason?:string}}
 */
function validateCoverCandidate(candidate, book) {
  const src = candidate && candidate.src ? String(candidate.src) : '';
  if (!src) return { ok: false, reason: '空地址' };
  if (/^data:/i.test(src)) return { ok: false, reason: 'data uri' };
  if (!/^https?:\/\//i.test(src)) return { ok: false, reason: '不是 http(s) 地址' };
  if (!COVER_PATH_RE.test(src)) return { ok: false, reason: '不是封面路径' };

  const bookId = String((book && book.bookId) || '').toLowerCase();
  if (bookId && src.toLowerCase().indexOf(bookId) !== -1) return { ok: true, via: 'bookId' };

  const title = normTitle(book && book.title);
  const ctx = normTitle(candidate.ctx);
  if (title.length >= 4) {
    const probe = title.slice(0, Math.min(14, title.length));
    if (ctx.indexOf(probe) !== -1) return { ok: true, via: 'title-context' };
  }

  return { ok: false, reason: '页面上下文里找不到本书的标题或 bookId' };
}

/**
 * @param {object} input
 * @param {Array<{src:string, ctx?:string}>} [input.candidates] cover images found in the page DOM
 * @param {string} [input.metaCover]  bookInfo.cover (treated as untrusted)
 * @param {string} [input.title]
 * @param {string} [input.bookId]
 * @returns {{url:string|null, via:string|null, reason:string|null, largeUrl:string|null, rejected:Array}}
 */
function pickCover({ candidates = [], metaCover = '', title = '', bookId = '' } = {}) {
  const book = { title, bookId };
  const rejected = [];

  // group DOM candidates by src, keeping the richest context for each
  const bySrc = new Map();
  for (const c of candidates || []) {
    if (!c || !c.src) continue;
    const prev = bySrc.get(c.src);
    if (!prev || (c.ctx || '').length > (prev.ctx || '').length) bySrc.set(c.src, c);
  }
  const domUrls = new Set(bySrc.keys());

  const scored = [];
  for (const c of bySrc.values()) {
    const verdict = validateCoverCandidate(c, book);
    if (verdict.ok) scored.push({ src: c.src, via: verdict.via, rank: verdict.via === 'bookId' ? 2 : 1 });
    else rejected.push({ src: c.src, reason: verdict.reason });
  }

  // bookInfo.cover is only trusted when the very same URL is in the page DOM
  if (metaCover) {
    if (domUrls.has(metaCover)) {
      const verdict = validateCoverCandidate({ src: metaCover, ctx: title }, book);
      if (verdict.ok) scored.push({ src: metaCover, via: 'meta+dom', rank: 3 });
      else rejected.push({ src: metaCover, reason: verdict.reason });
    } else {
      rejected.push({ src: metaCover, reason: 'bookInfo.cover 未出现在页面 DOM 中（疑似别的书）' });
    }
  }

  if (!scored.length) {
    const why = rejected.length ? rejected[0].reason : '页面里没有找到封面';
    return { url: null, via: null, reason: why, largeUrl: null, rejected };
  }

  // rank: meta+dom > bookId > title context; stable within the same rank
  scored.sort((a, b) => b.rank - a.rank);
  const chosen = scored[0];
  return {
    url: chosen.src,
    via: chosen.via,
    reason: null,
    largeUrl: upgradeCoverUrl(chosen.src),
    rejected,
  };
}

module.exports = { pickCover, validateCoverCandidate, normTitle };
