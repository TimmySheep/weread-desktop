'use strict';
/** epub.test.js — cover markup must satisfy the four reader requirements. */

const test = require('node:test');
const assert = require('node:assert/strict');
const JSZip = require('jszip');

const { buildEpub } = require('../src/core/epub');

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]), Buffer.alloc(900, 0x21)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(900, 0x22)]);

const CHAPTERS = [
  { index: 1, title: '第一章', markdown: '# 第一章\n\n第一段正文。\n\n第二段正文。\n' },
  { index: 2, title: '第二章', markdown: '# 第二章\n\n另一段正文。\n' },
];

async function makeBook(cover) {
  const { buffer } = await buildEpub({
    title: '测试书',
    author: '作者',
    intro: '简介',
    bookId: 'abc123',
    chapters: CHAPTERS,
    images: [],
    cover,
  });
  const zip = await JSZip.loadAsync(buffer);
  return { zip, opf: await zip.file('OEBPS/content.opf').async('string') };
}

test('cover: manifest item carries id/properties/media-type', async () => {
  const { opf } = await makeBook({ name: 'cover.jpg', data: JPEG });
  assert.match(
    opf,
    /<item href="images\/cover\.jpg" id="cover-image" media-type="image\/jpeg" properties="cover-image"\/>/
  );
});

test('cover: metadata declares meta name="cover"', async () => {
  const { opf } = await makeBook({ name: 'cover.jpg', data: JPEG });
  assert.match(opf, /<meta name="cover" content="cover-image"\/>/);
});

test('cover: spine starts with the cover page', async () => {
  const { opf } = await makeBook({ name: 'cover.jpg', data: JPEG });
  const spine = /<spine[^>]*>([\s\S]*?)<\/spine>/.exec(opf)[1];
  const first = /<itemref idref="([^"]+)"\/>/.exec(spine)[1];
  assert.equal(first, 'cover-page');
});

test('cover: guide points at cover.xhtml', async () => {
  const { opf } = await makeBook({ name: 'cover.jpg', data: JPEG });
  assert.match(opf, /<guide>[\s\S]*<reference type="cover"[^>]*href="cover\.xhtml"\/>[\s\S]*<\/guide>/);
});

test('cover: cover.xhtml embeds the image and is packaged', async () => {
  const { zip } = await makeBook({ name: 'cover.jpg', data: JPEG });
  assert.ok(zip.file('OEBPS/images/cover.jpg'), 'cover bytes must be in the archive');
  const page = await zip.file('OEBPS/cover.xhtml').async('string');
  assert.match(page, /<img src="images\/cover\.jpg" alt="cover"\/>/);
  const manifest = await zip.file('OEBPS/content.opf').async('string');
  assert.match(manifest, /<item href="cover.xhtml" id="cover-page" media-type="application\/xhtml\+xml"\/>/);
});

test('cover: a PNG payload is named .png with the matching media type', async () => {
  const { zip, opf } = await makeBook({ name: 'cover.png', data: PNG });
  assert.match(opf, /<item href="images\/cover\.png" id="cover-image" media-type="image\/png" properties="cover-image"\/>/);
  assert.ok(zip.file('OEBPS/images/cover.png'));
});

test('no cover: spine starts at the title page and there is no guide or cover meta', async () => {
  const { zip, opf } = await makeBook(null);
  const spine = /<spine[^>]*>([\s\S]*?)<\/spine>/.exec(opf)[1];
  assert.equal(/<itemref idref="([^"]+)"\/>/.exec(spine)[1], 'titlepage');
  assert.doesNotMatch(opf, /name="cover"/);
  assert.doesNotMatch(opf, /<guide>/);
  assert.equal(zip.file('OEBPS/cover.xhtml'), null);
});

test('chapters keep their order in spine and nav', async () => {
  const { zip, opf } = await makeBook({ name: 'cover.jpg', data: JPEG });
  const refs = Array.from(opf.matchAll(/<itemref idref="(chap\d+)"\/>/g)).map((m) => m[1]);
  assert.deepEqual(refs, ['chap1', 'chap2']);
  const nav = await zip.file('OEBPS/nav.xhtml').async('string');
  const order = Array.from(nav.matchAll(/<li><a href="text\/chap_(\d{4})\.xhtml"/g)).map((m) => m[1]);
  assert.deepEqual(order, ['0001', '0002']);
});
