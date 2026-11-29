'use strict';
/**
 * job.test.js — the whole export job (src/core/pipeline.js) driven by a fake
 * reader adapter. Covers what the parser tests cannot: catalogue handling,
 * progress phases, files on disk, image/cover download, resume behaviour.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const JSZip = require('jszip');

const { makePng } = require('./helpers/png');
const { buildDrawLog } = require('./fixtures/buildDrawLog');
const { runExportJob } = require('../src/core/pipeline');

const PNG = makePng(40, 52);

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wrd-job-' + prefix + '-'));
}

function makeReader(log, opts = {}) {
  let i = 0;
  let pending = true;
  const frames = opts.frames || log.frames;
  return {
    // what the real adapter returns: bookInfo fields plus the cover images found
    // in the page DOM (with the surrounding panel text used for validation)
    readMeta: async () => Object.assign({}, log.meta, {
      coverCandidates: opts.coverCandidates || [
        { src: log.meta.cover, cls: 'wr_bookCover_img', ctx: log.meta.title + ' ' + log.meta.author },
      ],
    }),
    readCatalog: async () => log.catalog,
    // mirrors the real adapter: jump the reader to a chapter heading
    jumpTo: async (title) => {
      const want = String(title).replace(/\s+/g, '');
      const at = frames.findIndex((f) => f.chars.map((c) => c.t).join('').replace(/\s+/g, '').indexOf(want) >= 0);
      if (at >= 0) {
        i = at;
        pending = true;
      }
    },
    driver: {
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
    },
  };
}

/** fetch stub: returns a real PNG for every URL. */
async function fakeFetch() {
  return { status: 200, arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength) };
}

test('runExportJob writes chapters, images, markdown and a valid EPUB', async () => {
  const log = buildDrawLog({ imageEvery: 2 });
  const root = tmpDir('full');
  const phases = [];
  const logs = [];

  const out = await runExportJob({
    reader: makeReader(log),
    bookId: 'cpplatform_38d7nffmsbdpxgpsthhaws',
    outputRoot: root,
    speed: 'fast',
    fetchImpl: fakeFetch,
    onLog: (m) => logs.push(m),
    onProgress: (p) => phases.push(p.phase),
    collectConfig: { pageDelayMs: [0, 0], staleLimit: 4 },
  });

  // ---- result shape ----
  assert.ok(out.epubPath && fs.existsSync(out.epubPath));
  assert.ok(out.bytes > 2000);
  assert.ok(out.chapters >= 1);
  assert.ok(out.chars > 500);
  assert.ok(out.images >= 1, 'illustrations should be embedded: ' + out.images);
  assert.equal(out.hasCover, true);
  assert.equal(out.cancelled, false);

  // ---- progress phases ----
  for (const phase of ['catalog', 'crawling', 'download', 'building', 'done']) {
    assert.ok(phases.includes(phase), 'missing phase ' + phase + ' in ' + phases.join(','));
  }

  // ---- files on disk ----
  const bookDir = path.dirname(out.epubPath);
  assert.ok(fs.existsSync(path.join(bookDir, 'meta.json')));
  assert.ok(fs.existsSync(out.mdPath));
  const meta = JSON.parse(fs.readFileSync(path.join(bookDir, 'meta.json'), 'utf8'));
  assert.equal(meta.chapters, out.chapters);
  assert.ok(meta.catalog.length >= 3);

  const chapFiles = fs.readdirSync(path.join(bookDir, 'chapters')).filter((f) => f.endsWith('.md'));
  assert.equal(chapFiles.length, out.chapters);
  const firstMd = fs.readFileSync(path.join(bookDir, 'chapters', chapFiles[0]), 'utf8');
  assert.match(firstMd, /^# /);

  const rawFiles = fs.readdirSync(path.join(bookDir, 'raw'));
  assert.ok(rawFiles.some((f) => /^chap_\d{4}\.json$/.test(f)));
  assert.ok(rawFiles.some((f) => /^page_\d{4}\.json$/.test(f)));

  const imgFiles = fs.readdirSync(path.join(bookDir, 'images'));
  assert.ok(imgFiles.length >= 1);
  assert.ok(fs.existsSync(path.join(bookDir, 'cover.png')) || fs.existsSync(path.join(bookDir, 'cover.jpg')));

  // ---- epub still readable ----
  const zip = await JSZip.loadAsync(fs.readFileSync(out.epubPath));
  assert.ok(zip.file('mimetype'));
  assert.ok(zip.file('OEBPS/content.opf'));
  assert.equal(Object.keys(zip.files).filter((n) => /text\/chap_\d{4}\.xhtml$/.test(n)).length, out.chapters);

  console.log(
    'JOB_EVIDENCE ' + JSON.stringify({ epub: out.epubPath, bytes: out.bytes, chapters: out.chapters, chars: out.chars, images: out.images, pages: out.pages })
  );
});

test('a cancelled job still exports what it captured', async () => {
  const log = buildDrawLog({ imageEvery: 0 });
  const root = tmpDir('cancel');
  let calls = 0;

  const out = await runExportJob({
    reader: makeReader(log),
    bookId: 'cancel12345678',
    outputRoot: root,
    fetchImpl: fakeFetch,
    onLog: () => {},
    onProgress: () => {},
    shouldStop: () => calls++ > 2,
    collectConfig: { pageDelayMs: [0, 0] },
  });

  assert.equal(out.cancelled, true);
  assert.ok(out.chapters >= 1);
  assert.ok(fs.existsSync(out.epubPath));
});

test('a second run resumes instead of re-crawling and never duplicates chapters', async () => {
  const log = buildDrawLog({ imageEvery: 2 });
  const root = tmpDir('resume');
  const args = {
    bookId: 'resume12345678',
    outputRoot: root,
    fetchImpl: fakeFetch,
    onLog: () => {},
    onProgress: () => {},
    collectConfig: { pageDelayMs: [0, 0], staleLimit: 3 },
  };

  // first pass: stop after a couple of pages, leaving chapters on disk
  let stops = 0;
  const partial = await runExportJob(Object.assign({}, args, {
    reader: makeReader(log),
    shouldStop: () => stops++ > 2,
  }));
  assert.equal(partial.cancelled, true);
  const partialChapters = partial.chapters;
  assert.ok(partialChapters >= 1);

  // second pass: full run over the same folder
  const full = await runExportJob(Object.assign({}, args, { reader: makeReader(log) }));
  assert.ok(full.chapters >= partialChapters, 'resumed run should not lose chapters');

  const bookDir = path.dirname(full.epubPath);
  const titles = fs
    .readdirSync(path.join(bookDir, 'chapters'))
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => fs.readFileSync(path.join(bookDir, 'chapters', f), 'utf8').split('\n')[0]);
  assert.equal(new Set(titles).size, titles.length, 'duplicate chapter titles after resume: ' + titles.join(' | '));
  assert.equal(titles.length, full.chapters);
});
