'use strict';
/**
 * pipeline.test.js — full chain without a login:
 *
 *   webpage.html -> canvas draw log -> collector loop -> chapter assembler
 *                -> markdown -> EPUB -> zip assertions
 *
 * This is the acceptance test: it prints the real EPUB path, byte size, chapter
 * count and character count it produced.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const JSZip = require('jszip');

const { buildDrawLog } = require('./fixtures/buildDrawLog');
const { makePng } = require('./helpers/png');
const { ChapterAssembler } = require('../src/core/assembler');
const { collect } = require('../src/core/collector');
const { exportFormats, bookDirFor, ensureDir, saveMeta } = require('../src/core/book');
const { extractBookId } = require('../src/core/bookid');

const SCRATCH = process.env.WRD_TEST_OUT || path.join(os.tmpdir(), 'weread-desktop-test');
const BOOK_ID = 'cpplatform_38d7nffmsbdpxgpsthhaws';

/** Driver that replays the draw log exactly like the Electron driver would. */
function replayDriver(frames) {
  let i = 0;
  let pending = true;
  return {
    get pageIndex() {
      return i;
    },
    async waitStable() {
      return pending ? 1 : 0;
    },
    async drainChars() {
      const f = frames[i];
      pending = false;
      return f ? f.chars : [];
    },
    async getImages() {
      const f = frames[i];
      return f ? f.images || [] : [];
    },
    async turnPage() {
      if (i < frames.length) i += 1;
      pending = true;
    },
  };
}

async function buildBook() {
  const log = buildDrawLog({ imageEvery: 2 });
  const assembler = new ChapterAssembler({ catalog: log.catalog, startTitle: log.catalog[0] || '扉页' });
  const driver = replayDriver(log.frames);

  const result = await collect({
    driver,
    assembler,
    config: { pageDelayMs: [0, 0], staleLimit: 4 },
    onLog: () => {},
  });
  assembler.finish();

  ensureDir(SCRATCH);
  const bookDir = bookDirFor(SCRATCH, log.meta.title, BOOK_ID);
  ensureDir(path.join(bookDir, 'images'));

  // materialise illustration bytes named exactly as the assembler asked for
  const png = makePng(48, 64);
  for (const ch of assembler.chapters) {
    for (const im of ch.images || []) fs.writeFileSync(path.join(bookDir, 'images', im.name), png);
  }
  fs.writeFileSync(path.join(bookDir, 'cover.png'), makePng(240, 320, [40, 46, 58]));
  saveMeta(bookDir, Object.assign({ bookId: BOOK_ID }, log.meta, { catalog: log.catalog }));

  const out = await exportFormats({
    bookDir,
    meta: Object.assign({ bookId: BOOK_ID }, log.meta),
    chapters: assembler.chapters,
  });

  return { log, assembler, result, bookDir, out };
}

let builtPromise; // built once, asserted by several tests
const getBuilt = () => {
  if (!builtPromise) builtPromise = buildBook();
  return builtPromise;
};

test('collector + assembler turn the draw log into chapters', async () => {
  const { assembler } = await getBuilt();

  assert.ok(assembler.chapters.length >= 1, 'chapters: ' + assembler.chapters.length);
  assert.ok(assembler.totalChars > 500, 'total chars: ' + assembler.totalChars);
  assert.equal(assembler.chapters[0].title, buildDrawLog().catalog[0]);

  const bodies = assembler.chapters.map((c) => c.markdown).join('\n');
  assert.ok(bodies.includes('# '), 'chapters should start with a markdown heading');

  // at least one chapter carries a real paragraph (not just a heading)
  const substantive = assembler.chapters.filter((c) => (c.markdown.match(/\n[^\n#<!\s]/g) || []).length > 0);
  assert.ok(substantive.length >= 5, 'chapters with body text: ' + substantive.length);
  assert.ok(
    assembler.chapters.some((c) => /[。！？]/.test(c.markdown)),
    'expected sentence punctuation in the extracted text'
  );

  // no chapter should be an empty shell
  const thin = assembler.chapters.filter((c) => c.textLen < 2);
  assert.equal(thin.length, 0, 'empty chapters: ' + thin.map((c) => c.title).join(', '));

  // illustrations survive the pipeline
  const withImages = assembler.chapters.filter((c) => (c.images || []).length);
  assert.ok(withImages.length >= 1, 'expected at least one chapter with an illustration');
});

test('assembler is idempotent on a repeated page (reader re-draws)', () => {
  const log = buildDrawLog({ imageEvery: 0 });
  const a = new ChapterAssembler({ catalog: log.catalog });
  a.pushFrame({ chars: log.frames[0].chars, images: [] });
  const after1 = a.totalChars;
  const dup = a.pushFrame({ chars: log.frames[0].chars, images: [] });
  assert.equal(dup.gotAny, false, 'duplicate page must be ignored');
  assert.equal(a.totalChars, after1);
});

test('stop button interrupts the loop and keeps what was captured', async () => {
  const log = buildDrawLog({ imageEvery: 0 });
  const assembler = new ChapterAssembler({ catalog: log.catalog });
  let frames = 0;
  const res = await collect({
    driver: replayDriver(log.frames),
    assembler,
    config: { pageDelayMs: [0, 0] },
    shouldStop: () => frames++ > 1,
  });
  assembler.finish();
  assert.equal(res.cancelled, true);
  assert.equal(res.reason, 'cancelled');
  assert.ok(assembler.chapters.length >= 1);
});

test('produced EPUB is a valid EPUB container', async () => {
  const { out, assembler } = await getBuilt();

  const buf = fs.readFileSync(out.epubPath);
  assert.ok(buf.length > 2000, 'epub size ' + buf.length);

  // ---- raw container checks (no zip library): mimetype is first and stored ----
  assert.equal(buf.slice(0, 4).toString('hex'), '504b0304', 'must start with a local file header');
  const method = buf.readUInt16LE(8);
  const nameLen = buf.readUInt16LE(26);
  const firstName = buf.slice(30, 30 + nameLen).toString('ascii');
  assert.equal(firstName, 'mimetype');
  assert.equal(method, 0, 'mimetype must be STORED (method 0), got ' + method);
  assert.equal(buf.slice(30 + nameLen, 30 + nameLen + 20).toString('ascii'), 'application/epub+zip');

  // ---- structural checks ----
  const zip = await JSZip.loadAsync(buf);
  const names = Object.keys(zip.files);
  assert.ok(names.includes('META-INF/container.xml'));
  assert.ok(names.includes('OEBPS/content.opf'));
  assert.ok(names.includes('OEBPS/nav.xhtml'));
  assert.ok(names.includes('OEBPS/toc.ncx'));

  const container = await zip.file('META-INF/container.xml').async('string');
  assert.match(container, /full-path="OEBPS\/content\.opf"/);

  const opf = await zip.file('OEBPS/content.opf').async('string');
  assert.match(opf, /<dc:title>/);
  assert.match(opf, /<dc:language>zh-CN<\/dc:language>/);
  assert.match(opf, /properties="nav"/);
  assert.match(opf, /properties="cover-image"/);

  const chapFiles = names.filter((n) => /^OEBPS\/text\/chap_\d{4}\.xhtml$/.test(n));
  assert.equal(chapFiles.length, assembler.chapters.length, 'one xhtml per chapter');
  assert.ok(names.includes('OEBPS/text/titlepage.xhtml'));
  assert.ok(names.includes('OEBPS/cover.xhtml'));
  assert.ok(names.includes('OEBPS/images/cover.png'));

  // epubs spine must reference every chapter
  const spineRefs = (opf.match(/<itemref idref="chap\d+"\/>/g) || []).length;
  assert.equal(spineRefs, assembler.chapters.length);

  // ---- content checks: real text made it in, markup is well formed ----
  let textTotal = 0;
  for (const f of chapFiles) {
    const xhtml = await zip.file(f).async('string');
    assert.match(xhtml, /^<\?xml version="1\.0" encoding="utf-8"\?>/);
    assert.match(xhtml, /xmlns="http:\/\/www\.w3\.org\/1999\/xhtml"/);
    assert.ok(xhtml.includes('</body>\n</html>'));
    const body = xhtml.replace(/<[^>]+>/g, '').replace(/\s+/g, '');
    textTotal += body.length;
    assert.ok(!/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;)/.test(xhtml), 'unescaped ampersand in ' + f);
  }
  assert.ok(textTotal > 500, 'epub body chars: ' + textTotal);

  const nav = await zip.file('OEBPS/nav.xhtml').async('string');
  assert.match(nav, /epub:type="toc"/);
  assert.equal((nav.match(/<li><a href="text\/chap_/g) || []).length, assembler.chapters.length);

  // first chapter heading text must match the assembler's title
  const firstTitle = assembler.chapters[0].title.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const firstXhtml = await zip.file(chapFiles[0]).async('string');
  assert.ok(firstXhtml.includes(firstTitle), 'chapter 1 heading missing: ' + firstTitle);

  // ---- external tool cross-check ----
  const unzip = spawnSync('unzip', ['-l', out.epubPath], { encoding: 'utf8' });
  if (!unzip.error) {
    assert.equal(unzip.status, 0, 'unzip failed: ' + unzip.stderr);
    assert.match(unzip.stdout, /mimetype/);
    assert.match(unzip.stdout, /OEBPS\/content\.opf/);
    assert.match(unzip.stdout, /text\/chap_0001\.xhtml/);
  }

  // ---- evidence ----
  const ev = {
    epubPath: path.resolve(out.epubPath),
    bytes: out.bytes,
    chapters: out.chapters,
    chars: out.chars,
    images: out.images,
    hasCover: out.hasCover,
    zipEntries: names.length,
    bodyCharsInEpub: textTotal,
    unzipAvailable: !unzip.error,
  };
  console.log('EVIDENCE ' + JSON.stringify(ev));
  fs.writeFileSync(path.join(SCRATCH, 'evidence.json'), JSON.stringify(ev, null, 2));
});

test('book id accepts links, share links and bare ids', () => {
  assert.equal(extractBookId('https://weread.qq.com/web/reader/cpplatform_38d7nffmsbdpxgpsthhaws'), BOOK_ID);
  assert.equal(extractBookId('https://weread.qq.com/web/reader/3300207802k3?foo=1'), '3300207802k3');
  assert.equal(extractBookId('  3300207802k3  '), '3300207802k3');
  assert.equal(extractBookId('bookDetail/abc123defg'), 'abc123defg');
});
