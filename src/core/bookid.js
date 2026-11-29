'use strict';
/** Accepts a raw book id, a reader URL or a share link. */

function extractBookId(raw) {
  if (!raw) return '';
  const text = String(raw).trim();
  let m = text.match(/(?:reader|bookDetail)\/([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  m = text.match(/^[A-Za-z0-9_-]{6,36}$/);
  if (m) return m[0];
  const cleaned = text
    .replace(/^https?:\/\/[^/]+\//, '')
    .split('?')[0]
    .replace(/^\/+|\/+$/g, '');
  return cleaned || text;
}

function isValidBookId(id) {
  return /^[A-Za-z0-9_-]{6,36}$/.test(String(id || ''));
}

function readerUrl(bookId) {
  return 'https://weread.qq.com/web/reader/' + bookId;
}

module.exports = { extractBookId, isValidBookId, readerUrl };
