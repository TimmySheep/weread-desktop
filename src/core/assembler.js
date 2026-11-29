'use strict';
/**
 * assembler.js — per-page state machine that grows chapters out of the draw log.
 *
 * Ported from the main crawl loop of `crawl_weread.py`. The collector feeds it
 * one "frame" (everything drained after one page turn) at a time and it decides:
 *   - which page signatures are duplicates (the reader re-draws on scroll),
 *   - where a new chapter starts (official catalogue first, font size second),
 *   - when a chapter is complete, and renders it to markdown.
 */

const { norm, splitPages, pageLines, matchCatalogTitle, renderChapterMarkdown, countTextChars } = require('./parser');

class ChapterAssembler {
  constructor(opts = {}) {
    this.catalog = Array.isArray(opts.catalog) ? opts.catalog.filter(Boolean) : [];
    this.currentTitle = opts.startTitle || this.catalog[0] || '扉页';
    this.seenTitles = new Set(opts.seenTitles || []);
    this.seenTitles.add(this.currentTitle);
    this.buf = [];
    this.chapters = []; // closed chapters, in order
    this.startIndex = opts.startIndex || 0; // chapters already on disk (resume)
    this.seenPageSigs = new Set();
    this.seenImages = new Set(opts.seenImages || []);
    this.lastCatalogNorm = this.catalog.length ? norm(this.catalog[this.catalog.length - 1]) : '';
    this.seenLast = false;
    this.totalChars = opts.totalChars || 0;
    this.emptyFrames = 0;
  }

  get chapterCount() {
    return this.startIndex + this.chapters.length;
  }

  /** Characters sitting in the chapter that is still being written. */
  get pendingChars() {
    let n = 0;
    for (const b of this.buf) if (b.type === 'line') n += b.text.length;
    return n;
  }

  /** Characters captured so far, including the open chapter (progress display). */
  get liveChars() {
    return this.totalChars + this.pendingChars;
  }

  _close() {
    if (!this.buf.length) return null;
    const index = this.startIndex + this.chapters.length + 1;
    const { markdown, images } = renderChapterMarkdown(this.currentTitle, this.buf, index);
    const chapter = {
      index,
      title: this.currentTitle,
      blocks: this.buf,
      markdown,
      images,
      textLen: countTextChars(markdown),
    };
    this.chapters.push(chapter);
    this.totalChars += chapter.textLen;
    this.buf = [];
    return chapter;
  }

  _pushLine(text, cls) {
    const last = this.buf[this.buf.length - 1];
    if (last && last.type === 'line' && last.text === text && last.cls === cls) return false;
    this.buf.push({ type: 'line', cls, text });
    return true;
  }

  /**
   * @param {{chars?: Array, images?: Array}} frame  one page-turn worth of data
   * @returns {{gotAny:boolean, lines:number, chars:number, closed:Array, title:string, images:number}}
   */
  pushFrame(frame = {}) {
    const chars = frame.chars || [];
    const images = frame.images || [];
    const pages = splitPages(chars);

    const leftImgs = images.filter((im) => im.left < 600);
    const rightImgs = images.filter((im) => im.left >= 600);
    const closed = [];
    let gotAny = false;
    let stepChars = 0;
    let lineCount = 0;
    let imgCount = 0;

    for (const page of pages) {
      const lines = pageLines(page.chars);
      if (!lines.length) continue;

      const sig = norm(lines.map((l) => l.text).join(''));
      if (sig.length > 8) {
        if (this.seenPageSigs.has(sig)) continue; // reader re-drew a page we already have
        this.seenPageSigs.add(sig);
      }
      gotAny = true;

      for (const ln of lines) {
        const txt = ln.text.trim();
        if (!txt) continue;
        stepChars += txt.length;
        lineCount += 1;

        const matched = matchCatalogTitle(txt, this.catalog, this.seenTitles);
        let isNew = false;
        let newTitle = '';

        if (matched && norm(matched.title) !== norm(this.currentTitle)) {
          isNew = true;
          newTitle = matched.title;
        } else if (ln.cls === 'title' && norm(txt) !== norm(this.currentTitle) && txt.length <= 40) {
          isNew = true;
          newTitle = txt;
        }

        if (isNew) {
          const done = this._close();
          if (done) closed.push(done);
          this.currentTitle = newTitle;
          this.seenTitles.add(newTitle);
          if (this.lastCatalogNorm && norm(newTitle) === this.lastCatalogNorm) this.seenLast = true;
          if (matched && matched.remainder) this._pushLine(matched.remainder, 'js');
          continue;
        }

        this._pushLine(txt, ln.cls);
      }

      const sideImgs = page.side === 0 ? leftImgs : rightImgs;
      for (const im of sideImgs) {
        if (!im || !im.src || this.seenImages.has(im.src)) continue;
        this.seenImages.add(im.src);
        this.buf.push({ type: 'img', src: im.src });
        imgCount += 1;
        gotAny = true;
      }
    }

    if (!pages.length && images.length) {
      for (const im of images) {
        if (!im || !im.src || this.seenImages.has(im.src)) continue;
        this.seenImages.add(im.src);
        this.buf.push({ type: 'img', src: im.src });
        imgCount += 1;
        gotAny = true;
      }
    }

    if (gotAny) this.emptyFrames = 0;
    else this.emptyFrames += 1;

    return {
      gotAny,
      lines: lineCount,
      chars: stepChars,
      closed,
      images: imgCount,
      title: this.currentTitle,
    };
  }

  /** Close the trailing chapter at the end of the crawl. */
  finish() {
    const done = this._close();
    return done ? [done] : [];
  }
}

module.exports = { ChapterAssembler };
