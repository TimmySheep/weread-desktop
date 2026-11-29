'use strict';
/**
 * buildDrawLog.js — replayable canvas draw log built from a real reader snapshot.
 *
 * `webpage.html` is a saved DOM snapshot of https://weread.qq.com/web/reader/... .
 * The book body of WeRead lives inside two <canvas> elements, so a DOM snapshot
 * keeps the *layout* (two 649x863 columns) but none of the fillText calls.
 * What the snapshot does keep is the reader's own outline panel: real chapter
 * headings plus the real first sentences of every section.
 *
 * This module therefore:
 *   1. extracts the book metadata / catalogue / paragraph text from the snapshot,
 *   2. lays that text out into the same two-column geometry the reader uses,
 *   3. emits the exact records the injected canvas hook would produce
 *      ({t,x,y,f,side,seq}) plus images, grouped one frame per page turn.
 *
 * The parser downstream cannot tell the difference — which is the point: the
 * whole "page -> line -> chapter -> EPUB" chain is exercised without a login.
 */

const fs = require('fs');
const path = require('path');

const FIXTURE = path.join(__dirname, 'webpage.html');

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(parseInt(d, 10)));
}

function clean(s) {
  return decodeEntities(String(s).replace(/<[^>]+>/g, ''))
    .replace(/\u200b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function readFixtureHtml(file = FIXTURE) {
  return fs.readFileSync(file, 'utf8');
}

/** [{level, text}] in document order — the reader's outline panel. */
function parseOutline(html) {
  const chunks = html.split('wr_outline_book_detail_item_wrapper').slice(1);
  const items = [];
  for (const chunk of chunks) {
    const lv = /outline_section_item_(level_\d)/.exec(chunk);
    const span = /class="[^"]*outline_section_item_content_text_content"[^>]*>([\s\S]*?)<\/span>/.exec(chunk);
    if (!lv || !span) continue;
    const text = clean(span[1]);
    if (!text) continue;
    items.push({ level: parseInt(lv[1].slice(6), 10), text });
  }
  return items;
}

function parseMeta(html) {
  const h2 = /<h2[^>]*>([\s\S]*?)<\/h2>/.exec(html);
  const titleTag = /<title>([\s\S]*?)<\/title>/.exec(html);
  const titleFromTag = titleTag ? clean(titleTag[1]).split(/\s+-\s+/)[0] : '';
  const authorFromTag = titleTag ? (clean(titleTag[1]).split(/\s+-\s+/) || [])[2] || '' : '';
  const cover = /<img[^>]+class="[^"]*wr_bookCover_img[^"]*"[^>]*src="([^"]+)"/.exec(html);
  const cover2 = /<img[^>]+src="([^"]+)"[^>]*class="[^"]*wr_bookCover_img[^"]*"/.exec(html);
  const intro = /<p[^>]*>((?:本书|本作)[\s\S]{40,600}?)<\/p>/.exec(html);
  return {
    title: h2 ? clean(h2[1]) : titleFromTag,
    author: authorFromTag,
    cover: cover ? cover[1] : cover2 ? cover2[1] : '',
    intro: intro ? clean(intro[1]) : '',
  };
}

const FONTS = {
  h1: 'bold 26px "PingFang SC", sans-serif',
  h2: 'bold 22px "PingFang SC", sans-serif',
  body: '17px "PingFang SC", sans-serif',
  bold: 'bold 17.5px "PingFang SC", sans-serif',
};

const COLUMN = { width: 649, height: 863, top: 64, bottom: 820, leftX: 70, rightX: 720 };

function wrapChars(text, perLine) {
  const out = [];
  let cur = '';
  for (const ch of text) {
    cur += ch;
    if (cur.length >= perLine) {
      out.push(cur);
      cur = '';
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Lay the outline text out into pages of two columns.
 * @returns {Array<{seq:number, chars:Array, images:Array}>}
 */
function layoutFrames(items, opts = {}) {
  const images = opts.images || {}; // {pageIndex: [{src,left,top}]}
  const pages = [];
  let seq = 0;
  let side = 0;
  let y = COLUMN.top;
  let cur = { seq, side, chars: [] };

  const flushColumn = () => {
    if (cur.chars.length) pages.push(cur);
    if (side === 0) {
      side = 1;
      y = COLUMN.top;
      cur = { seq, side, chars: [] };
    } else {
      seq += 1;
      side = 0;
      y = COLUMN.top;
      cur = { seq, side, chars: [] };
    }
  };

  const emitLine = (text, font, lineHeight) => {
    if (y + lineHeight > COLUMN.bottom) flushColumn();
    const x0 = side === 0 ? COLUMN.leftX : COLUMN.rightX;
    const size = parseFloat(/([\d.]+)px/.exec(font)[1]);
    let x = x0;
    for (const ch of text) {
      cur.chars.push({
        t: ch,
        x: Math.round(x * 10) / 10,
        y: Math.round(y * 10) / 10,
        f: font,
        side,
        seq,
      });
      x += size;
    }
    y += lineHeight;
  };

  items.forEach((item, idx) => {
    const isHeading = item.level <= 2;
    const isSub = item.level === 3;
    if (isHeading && y > COLUMN.top + 120) {
      // real chapter breaks start a fresh page
      if (side === 0) {
        flushColumn();
      }
      flushColumn();
    }
    const font = isHeading ? FONTS.h1 : isSub ? FONTS.h2 : FONTS.body;
    const perLine = isHeading ? 22 : isSub ? 24 : 32;
    const lineHeight = isHeading ? 48 : isSub ? 40 : 31;
    if (isHeading) y += 24;
    const lines = wrapChars(item.text, perLine);
    // a few bold callouts so the "fang" branch is exercised too; a bold
    // paragraph keeps its weight across every wrapped line, like the reader
    const bold = !isHeading && !isSub && idx % 9 === 4;
    lines.forEach((ln) => {
      emitLine(ln, bold ? FONTS.bold : font, lineHeight);
    });
    if (isHeading) y += 18;
  });
  if (cur.chars.length) pages.push(cur);

  // group columns into page frames (left then right, same seq)
  const frameMap = new Map();
  for (const col of pages) {
    const key = col.seq;
    if (!frameMap.has(key)) frameMap.set(key, { seq: col.seq, chars: [], images: images[col.seq] || [] });
    frameMap.get(key).chars.push(...col.chars);
  }
  return Array.from(frameMap.values()).sort((a, b) => a.seq - b.seq);
}

/**
 * @param {object} [opts]
 * @param {number} [opts.imageEvery] attach a fake illustration every N pages
 * @returns {{meta:object, catalog:string[], frames:Array, stats:object}}
 */
function buildDrawLog(opts = {}) {
  const html = readFixtureHtml(opts.htmlPath);
  const outline = parseOutline(html);
  const meta = parseMeta(html);

  const catalog = Array.from(new Set(outline.filter((o) => o.level <= 3).map((o) => o.text)));
  const images = {};
  if (opts.imageEvery) {
    for (let p = 0; p < 200; p += opts.imageEvery) {
      images[p] = [{ src: 'https://res.weread.qq.com/wrepub/fixture/p' + p + '.jpg', left: 150, top: 220 }];
    }
  }
  const frames = layoutFrames(outline, { images });

  const textChars = outline.reduce((n, o) => n + o.text.length, 0);
  return {
    meta,
    outline,
    catalog,
    frames,
    stats: { outlineItems: outline.length, chars: textChars, frames: frames.length, pages: Math.ceil(frames.length / 2) },
  };
}

module.exports = { buildDrawLog, parseOutline, parseMeta, layoutFrames, readFixtureHtml, FONTS, COLUMN, FIXTURE };

if (require.main === module) {
  const log = buildDrawLog({ imageEvery: 3 });
  console.log(JSON.stringify({ meta: log.meta, stats: log.stats, catalog: log.catalog.slice(0, 6) }, null, 2));
}
