'use strict';
/**
 * pipeline.js — one complete export job, independent of Electron.
 *
 * main.js supplies a "reader" adapter (a real BrowserWindow) and this module does
 * everything else: catalogue, resume, page loop, chapter files, images, EPUB.
 * Tests supply a fake adapter replaying a recorded draw log, which is how the
 * whole job — not just the parser — gets exercised without a login.
 *
 * reader adapter contract:
 *   readMeta()            -> {title, author, cover, intro, publisher}
 *   readCatalog()         -> string[]
 *   jumpTo(title)         -> Promise (best effort)
 *   driver                -> {waitStable, drainChars, getImages, turnPage, noteFrame?}
 *   close?()              -> Promise
 */

const path = require('path');
const { ChapterAssembler } = require('./assembler');
const { collect } = require('./collector');
const { bookDirFor, ensureDir, saveChapter, savePage, saveMeta, loadSavedChapters, exportFormats } = require('./book');
const { downloadAll, imageTasks, downloadCover } = require('./images');
const { pickCover } = require('./cover');

async function runExportJob(opts) {
  const {
    reader,
    bookId,
    outputRoot,
    speed = 'normal',
    onLog = () => {},
    onProgress = () => {},
    shouldStop = () => false,
    fetchImpl,
    resume = true,
  } = opts;

  ensureDir(outputRoot);
  onProgress({ phase: 'catalog', chapters: 0, chars: 0, pages: 0 });

  const meta = await reader.readMeta();
  onLog('书名《' + meta.title + '》' + (meta.author ? ' 作者: ' + meta.author : ''));
  onProgress({ phase: 'catalog', bookTitle: meta.title, bookAuthor: meta.author });

  const catalog = await reader.readCatalog();
  onLog('目录条目 ' + catalog.length + ' 项' + (catalog.length ? '：' + catalog.slice(0, 3).join(' / ') + ' …' : ''));

  // ---- cover: only accept a URL that belongs to this book (see core/cover.js)
  const cover = pickCover({
    candidates: meta.coverCandidates || [],
    metaCover: meta.cover || '',
    title: meta.title,
    bookId,
  });
  meta.cover = cover.url || '';
  meta.coverSource = cover.via || '';
  if (cover.url) {
    onLog('封面来源：' + cover.via + ' → ' + cover.url);
  } else {
    onLog('封面校验未通过（' + cover.reason + '），EPUB 将不含封面', 'warn');
    for (const r of cover.rejected.slice(0, 3)) onLog('  已忽略封面 ' + r.src + '：' + r.reason, 'warn');
  }

  const bookDir = bookDirFor(outputRoot, meta.title, bookId);
  ensureDir(path.join(bookDir, 'images'));
  saveMeta(bookDir, Object.assign({}, meta, { bookId, catalog, exportedAt: new Date().toISOString() }));

  // ---- resume from chapters already on disk ----
  const saved = resume ? loadSavedChapters(bookDir) : [];

  // Whatever the reader drew before we navigate (the page the user last read)
  // must not leak into the book: clear the hook buffer before any jump.
  if (typeof reader.reset === 'function') await reader.reset();
  let startTitle = catalog[0] || '扉页';
  let startIndex = 0;
  if (saved.length) {
    const lastTitle = saved[saved.length - 1].title;
    const ci = catalog.findIndex((c) => c.replace(/\s/g, '') === lastTitle.replace(/\s/g, ''));
    startIndex = saved.length;
    if (ci >= 0 && ci + 1 < catalog.length) startTitle = catalog[ci + 1];
    else startTitle = lastTitle;
    onLog('发现上次已抓取 ' + saved.length + ' 章，从《' + startTitle + '》继续', 'warn');
    if (ci >= 0 && ci + 1 < catalog.length && typeof reader.jumpTo === 'function') {
      await reader.jumpTo(startTitle);
    }
  }

  // A fresh crawl always starts at the beginning: the reader otherwise resumes
  // at whatever page the user last read (which would skip half the book).
  if (!saved.length && catalog.length && typeof reader.jumpTo === 'function') {
    onLog('跳转到全书开头《' + catalog[0] + '》');
    await reader.jumpTo(catalog[0]);
  }

  const assembler = new ChapterAssembler({
    catalog,
    startTitle,
    startIndex,
    seenTitles: saved.map((c) => c.title),
    totalChars: saved.reduce((n, c) => n + (c.textLen || 0), 0),
  });

  const pageDelay = speed === 'fast' ? [1100, 1700] : speed === 'slow' ? [3500, 6000] : [1700, 2600];
  onLog('开始翻页抓取…');
  onProgress({ phase: 'crawling', chapters: startIndex, chars: assembler.liveChars, pages: 0 });

  const result = await collect({
    driver: reader.driver,
    assembler,
    config: Object.assign({ pageDelayMs: pageDelay }, opts.collectConfig || {}),
    shouldStop,
    onLog: (m) => onLog(m),
    onProgress: (p) => onProgress(Object.assign({ phase: 'crawling' }, p)),
  });

  const fresh = assembler.finish();
  const freshAll = assembler.chapters.slice();
  for (const ch of freshAll) {
    saveChapter(bookDir, ch);
    savePage(bookDir, { step: ch.index, chapter: ch.title, words: ch.textLen });
  }
  const all = saved.concat(freshAll);
  const closedChars = all.reduce((n, c) => n + (c.textLen || 0), 0);
  onLog('抓取结束（' + result.reason + '）：本次 ' + result.pages + ' 页，共 ' + all.length + ' 章，' + closedChars + ' 字');

  if (!all.length) throw new Error('未抓到任何正文：请确认已登录、书籍可读，且阅读器处于双栏翻页模式');

  // ---- images + cover ----
  onProgress({ phase: 'download', chapters: all.length, chars: closedChars });
  if (typeof fetchImpl === 'function') {
    await downloadAll({ items: imageTasks(all), dir: path.join(bookDir, 'images'), fetchImpl, onLog: (m) => onLog(m) });
    if (meta.cover) {
      const coverPath = await downloadCover({ url: meta.cover, dir: bookDir, fetchImpl, onLog: (m) => onLog(m) });
      if (!coverPath) onLog('封面下载失败，EPUB 将不含封面', 'warn');
    }
  }

  // ---- epub + markdown ----
  onProgress({ phase: 'building', chapters: all.length, chars: closedChars });
  onLog('正在生成 EPUB…');
  const out = await exportFormats({ bookDir, meta: Object.assign({}, meta, { bookId }), chapters: all });

  saveMeta(bookDir, Object.assign({}, meta, {
    bookId,
    catalog,
    chapters: all.length,
    chars: out.chars,
    epub: out.epubPath,
    completedAt: new Date().toISOString(),
  }));

  onProgress({
    phase: 'done',
    chapters: out.chapters,
    chars: out.chars,
    bytes: out.bytes,
    epubPath: out.epubPath,
    bookDir: out.bookDir,
  });

  return {
    epubPath: out.epubPath,
    mdPath: out.mdPath,
    bookDir: out.bookDir,
    bytes: out.bytes,
    chapters: out.chapters,
    chars: out.chars,
    pages: result.pages,
    cancelled: result.cancelled,
    reason: result.reason,
    images: out.images,
    hasCover: out.hasCover,
  };
}

module.exports = { runExportJob };
