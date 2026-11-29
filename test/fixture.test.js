'use strict';
/**
 * fixture.test.js — the saved reader snapshot (webpage.html) is parsed the same
 * way the app parses a live page: outline -> catalogue -> laid-out frames.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { buildDrawLog, parseOutline, parseMeta, FIXTURE } = require('./fixtures/buildDrawLog');
const { splitPages, pageLines, norm } = require('../src/core/parser');

const HAS_FIXTURE = fs.existsSync(FIXTURE);
const fixtureTest = (name, fn) =>
  test(name, { skip: HAS_FIXTURE ? false : '缺少本地真实页面快照 test/fixtures/webpage.html（含受版权保护的正文，不随仓库分发）' }, fn);

fixtureTest('snapshot file exists and is a real reader page', () => {
  const st = fs.statSync(FIXTURE);
  assert.ok(st.size > 500 * 1024, 'snapshot should be >500 KB, got ' + st.size);
  const html = fs.readFileSync(FIXTURE, 'utf8');
  assert.ok(html.includes('<canvas'), 'snapshot must contain the reader canvases');
  assert.ok(html.includes('outline_section_item_content_text_content'), 'snapshot must contain the outline panel');
});

fixtureTest('parseMeta extracts real book metadata from the snapshot', () => {
  const meta = parseMeta(fs.readFileSync(FIXTURE, 'utf8'));
  assert.ok(meta.title.length > 0, 'title');
  assert.ok(meta.author.length > 0, 'author');
  assert.match(meta.cover, /^https?:\/\/.+\.(jpg|jpeg|png)/);
  assert.ok(meta.intro.length > 40, 'intro should be a real paragraph');
});

fixtureTest('parseOutline returns a hierarchical outline', () => {
  const outline = parseOutline(fs.readFileSync(FIXTURE, 'utf8'));
  assert.ok(outline.length >= 20, 'expected many outline items, got ' + outline.length);
  const levels = new Set(outline.map((o) => o.level));
  assert.ok(levels.has(1) || levels.has(2));
  assert.ok(levels.has(4));
  assert.ok(outline.every((o) => o.text.length > 0));
});

fixtureTest('buildDrawLog lays the outline into two-column page frames', () => {
  const log = buildDrawLog({ imageEvery: 3 });
  assert.ok(log.frames.length >= 2, 'frames: ' + log.frames.length);
  assert.ok(log.catalog.length >= 3, 'catalog: ' + log.catalog.length);

  const first = log.frames[0];
  const pages = splitPages(first.chars);
  assert.ok(pages.length >= 1);
  // the reader is in two-column mode: at least one frame holds both columns
  const twoColumn = log.frames.some((f) => new Set(f.chars.map((c) => c.side)).size === 2);
  assert.ok(twoColumn, 'expected at least one two-column page');

  const lines = pageLines(pages[0].chars);
  assert.ok(lines.length > 3);
  assert.ok(lines.some((l) => l.cls === 'title'), 'first page should start with a heading');
  // glyph records use the exact hook schema
  const g = first.chars[0];
  for (const k of ['t', 'x', 'y', 'f', 'side', 'seq']) assert.ok(k in g, 'missing ' + k);
});

fixtureTest('every catalogue heading appears somewhere in the draw log', () => {
  const log = buildDrawLog({});
  const allText = norm(log.frames.map((f) => f.chars.map((c) => c.t).join('')).join(''));
  for (const title of log.catalog) {
    const t = norm(title);
    if (t.length < 3) continue;
    assert.ok(allText.includes(t), 'missing heading in layout: ' + title);
  }
});

fixtureTest('draw log carries illustrations when requested', () => {
  const log = buildDrawLog({ imageEvery: 1 });
  const imgs = log.frames.flatMap((f) => f.images || []);
  assert.ok(imgs.length >= 1);
  assert.match(imgs[0].src, /^https:\/\/res\.weread\.qq\.com\/wrepub\//);
});
