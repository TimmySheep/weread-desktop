'use strict';
/**
 * cover.test.js — the cover must belong to *this* book.
 *
 * Regression: bookInfo.cover on a real page pointed at another book
 * (`.../cover/232/23027232/s_23027232.jpg` for the 短视频 book). Shipping a
 * wrong cover is worse than shipping none, so a URL that is not in the page DOM
 * and not tied to the bookId must be rejected.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { pickCover, validateCoverCandidate } = require('../src/core/cover');

const TITLE = '15分钟了解：为什么你刷短视频停不下来？（轻心理）';
const BOOK_ID = '5f432b60813abb7acg012dbc';
const DOM_COVER =
  'https://cdn.weread.qq.com/weread/cover/20/cpplatform_38d7nffmsbdpxgpsthhaws/t6_cpplatform_38d7nffmsbdpxgpsthhaws1780278113.jpg';
const WRONG_COVER = 'https://rescdn.qqmail.com/weread/cover/232/23027232/s_23027232.jpg';

test('accepts the DOM cover that sits next to the book title', () => {
  const res = pickCover({
    candidates: [{ src: DOM_COVER, ctx: TITLE + ' 拾伍观察室 微信读书推荐值 80.5%' }],
    metaCover: WRONG_COVER,
    title: TITLE,
    bookId: BOOK_ID,
  });
  assert.equal(res.url, DOM_COVER);
  assert.equal(res.via, 'title-context');
  assert.ok(res.rejected.some((r) => r.src === WRONG_COVER));
});

test('upgrades the chosen cover to the t9 large size', () => {
  const res = pickCover({ candidates: [{ src: DOM_COVER, ctx: TITLE }], title: TITLE, bookId: BOOK_ID });
  assert.match(res.largeUrl, /\/t9_cpplatform_38d7nffmsbdpxgpsthhaws\d+\.jpg$/);
});

test('rejects a cover from another book when nothing in the DOM matches', () => {
  const res = pickCover({ candidates: [], metaCover: WRONG_COVER, title: TITLE, bookId: BOOK_ID });
  assert.equal(res.url, null);
  assert.match(res.reason, /未出现在页面 DOM|找不到/);
});

test('a candidate without title context or bookId is rejected', () => {
  const res = pickCover({
    candidates: [{ src: 'https://cdn.weread.qq.com/weread/cover/1/other/t6_other1.jpg', ctx: '推荐 一般 不行' }],
    title: TITLE,
    bookId: BOOK_ID,
  });
  assert.equal(res.url, null);
});

test('a URL carrying the bookId is accepted even without context', () => {
  const src = 'https://cdn.weread.qq.com/weread/cover/20/' + BOOK_ID + '/t6_' + BOOK_ID + '.jpg';
  const res = pickCover({ candidates: [{ src, ctx: '' }], title: TITLE, bookId: BOOK_ID });
  assert.equal(res.url, src);
  assert.equal(res.via, 'bookId');
});

test('bookInfo.cover is trusted only when the same URL is in the DOM', () => {
  const res = pickCover({
    candidates: [{ src: DOM_COVER, ctx: TITLE }],
    metaCover: DOM_COVER,
    title: TITLE,
    bookId: BOOK_ID,
  });
  assert.equal(res.url, DOM_COVER);
  assert.equal(res.via, 'meta+dom');
  assert.deepEqual(res.rejected, []);
});

test('validateCoverCandidate rejects non-cover and data urls', () => {
  assert.equal(validateCoverCandidate({ src: 'data:image/png;base64,xx' }, { title: TITLE }).ok, false);
  assert.equal(validateCoverCandidate({ src: 'https://cdn.weread.qq.com/avatar/a.png', ctx: TITLE }, { title: TITLE }).ok, false);
  assert.equal(validateCoverCandidate({ src: '' }, { title: TITLE }).ok, false);
});

test('the exporter ships without a cover when validation fails', async () => {
  const { runExportJob } = require('../src/core/pipeline');
  const { buildDrawLog } = require('./fixtures/buildDrawLog');
  const JSZip = require('jszip');

  const log = buildDrawLog({ imageEvery: 0 });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrd-nocover-'));
  let i = 0;
  let pending = true;
  const out = await runExportJob({
    reader: {
      readMeta: async () => Object.assign({}, log.meta, { cover: WRONG_COVER, coverCandidates: [] }),
      readCatalog: async () => log.catalog,
      jumpTo: async () => {},
      driver: {
        async waitStable() { return pending ? 1 : 0; },
        async drainChars() { const f = log.frames[i]; pending = false; return f ? f.chars : []; },
        async getImages() { return []; },
        async turnPage() { if (i < log.frames.length) i += 1; pending = true; },
      },
    },
    bookId: BOOK_ID,
    outputRoot: root,
    fetchImpl: async () => ({ status: 200, arrayBuffer: async () => Buffer.alloc(2000).buffer }),
    onLog: () => {},
    onProgress: () => {},
    collectConfig: { pageDelayMs: [0, 0], staleLimit: 3 },
  });

  assert.equal(out.hasCover, false);
  const zip = await JSZip.loadAsync(fs.readFileSync(out.epubPath));
  assert.equal(zip.file('OEBPS/cover.xhtml'), null);
  const opf = await zip.file('OEBPS/content.opf').async('string');
  assert.doesNotMatch(opf, /cover-image/);
  assert.ok(!fs.readdirSync(path.dirname(out.epubPath)).some((f) => /^cover\./.test(f)));
});
