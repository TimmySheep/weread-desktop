#!/usr/bin/env node
'use strict';
/**
 * fixture-demo.js — run the whole chain without logging in.
 *
 * Replays the saved reader snapshot through the parser and writes a real EPUB,
 * printing the same numbers the test suite asserts on. Handy to verify an
 * install, or to inspect the layout/markdown of a book you cannot open.
 *
 *   node scripts/fixture-demo.js [--out <dir>]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { buildDrawLog } = require('../test/fixtures/buildDrawLog');
const { makePng } = require('../test/helpers/png');
const { ChapterAssembler } = require('../src/core/assembler');
const { collect } = require('../src/core/collector');
const { exportFormats, bookDirFor, ensureDir, saveMeta } = require('../src/core/book');

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function main() {
  const outRoot = arg('out', path.join(os.tmpdir(), 'weread-desktop-demo'));
  const log = buildDrawLog({ imageEvery: 3 });

  console.log('书名:', log.meta.title);
  console.log('作者:', log.meta.author);
  console.log('目录:', log.catalog.length, '项');
  console.log('画布帧:', log.frames.length);

  const assembler = new ChapterAssembler({ catalog: log.catalog, startTitle: log.catalog[0] });
  let i = 0;
  let pending = true;
  const driver = {
    async waitStable() {
      return pending ? 1 : 0;
    },
    async drainChars() {
      const f = log.frames[i];
      pending = false;
      return f ? f.chars : [];
    },
    async getImages() {
      const f = log.frames[i];
      return f ? f.images || [] : [];
    },
    async turnPage() {
      if (i < log.frames.length) i += 1;
      pending = true;
    },
  };

  const res = await collect({
    driver,
    assembler,
    config: { pageDelayMs: [0, 0], staleLimit: 3 },
    onLog: (m) => process.stdout.write('  ' + m + '\n'),
  });
  assembler.finish();
  console.log('抓取结束:', res.reason, '| 页数', res.pages);

  ensureDir(outRoot);
  const bookDir = bookDirFor(outRoot, log.meta.title, 'fixture');
  ensureDir(path.join(bookDir, 'images'));
  const png = makePng(48, 64);
  for (const ch of assembler.chapters) {
    for (const im of ch.images || []) fs.writeFileSync(path.join(bookDir, 'images', im.name), png);
  }
  fs.writeFileSync(path.join(bookDir, 'cover.png'), makePng(240, 320, [40, 46, 58]));
  saveMeta(bookDir, Object.assign({ bookId: 'fixture' }, log.meta, { catalog: log.catalog }));

  const out = await exportFormats({ bookDir, meta: Object.assign({ bookId: 'fixture' }, log.meta), chapters: assembler.chapters });

  console.log('\nEPUB :', out.epubPath);
  console.log('字节 :', out.bytes);
  console.log('章节 :', out.chapters);
  console.log('字符 :', out.chars);
  console.log('配图 :', out.images, '| 封面:', out.hasCover);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
