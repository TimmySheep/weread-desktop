'use strict';
/**
 * book.js — on-disk book folder + format export.
 *
 * Mirrors the upstream Python layout so an interrupted run can be resumed:
 *   <bookDir>/meta.json
 *   <bookDir>/chapters/0001.md
 *   <bookDir>/raw/chap_0001.json
 *   <bookDir>/raw/page_0001.json
 *   <bookDir>/images/ch0001_img01.jpg
 *   <bookDir>/cover.jpg
 */

const fs = require('fs');
const path = require('path');
const { buildEpub } = require('./epub');
const { countTextChars } = require('./parser');

function safeName(s, fallback) {
  const t = String(s || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/\s+$/, '');
  return t || fallback || 'book';
}

function bookDirFor(root, title, bookId) {
  return path.join(root, safeName(title, bookId));
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function saveChapter(bookDir, chapter) {
  ensureDir(path.join(bookDir, 'chapters'));
  ensureDir(path.join(bookDir, 'raw'));
  fs.writeFileSync(path.join(bookDir, 'chapters', String(chapter.index).padStart(4, '0') + '.md'), chapter.markdown, 'utf8');
  fs.writeFileSync(
    path.join(bookDir, 'raw', 'chap_' + String(chapter.index).padStart(4, '0') + '.json'),
    JSON.stringify({ title: chapter.title, images: chapter.images, text_len: chapter.textLen }, null, 2),
    'utf8'
  );
}

function savePage(bookDir, page) {
  ensureDir(path.join(bookDir, 'raw'));
  const f = path.join(bookDir, 'raw', 'page_' + String(page.step).padStart(4, '0') + '.json');
  fs.writeFileSync(f, JSON.stringify(page, null, 0), 'utf8');
}

function saveMeta(bookDir, meta) {
  ensureDir(bookDir);
  fs.writeFileSync(path.join(bookDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
}

/** Chapters already captured on disk (used to resume a previous run). */
function loadSavedChapters(bookDir) {
  const dir = path.join(bookDir, 'chapters');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /^\d{4}\.md$/.test(f))
    .sort()
    .map((f) => {
      const index = parseInt(f.slice(0, 4), 10);
      const markdown = fs.readFileSync(path.join(dir, f), 'utf8');
      const first = markdown.split('\n')[0].replace(/^#\s*/, '');
      const rawFile = path.join(bookDir, 'raw', 'chap_' + f.slice(0, 4) + '.json');
      let images = [];
      if (fs.existsSync(rawFile)) {
        try {
          images = JSON.parse(fs.readFileSync(rawFile, 'utf8')).images || [];
        } catch (_) {
          images = [];
        }
      }
      return { index, title: first, markdown, images, textLen: countTextChars(markdown) };
    });
}

function collectImageNames(chapters) {
  const names = new Set();
  for (const ch of chapters) {
    const re = /!\[[^\]]*\]\(images\/([^)]+)\)/g;
    let m;
    while ((m = re.exec(ch.markdown || ''))) names.add(m[1]);
  }
  return Array.from(names);
}

/** Build the EPUB + a merged markdown from chapters already on disk / in memory. */
async function exportFormats({ bookDir, meta, chapters, outRoot }) {
  ensureDir(bookDir);

  // Identical bodies can only come from a re-crawl of the same page range;
  // legitimate repeated headings have different bodies, so hashing is safe.
  const { createHash } = require('crypto');
  const seenHash = new Set();
  const uniqueChapters = [];
  for (const ch of chapters) {
    const h = createHash('md5').update(ch.markdown || '').digest('hex');
    if (seenHash.has(h)) continue;
    seenHash.add(h);
    uniqueChapters.push(ch);
  }
  chapters = uniqueChapters;

  const images = [];
  for (const name of collectImageNames(chapters)) {
    const fp = path.join(bookDir, 'images', name);
    if (fs.existsSync(fp) && fs.statSync(fp).size > 100) {
      images.push({ name, data: fs.readFileSync(fp) });
    }
  }

  let cover = null;
  const coverCandidates = ['cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp'];
  for (const cname of coverCandidates) {
    const fp = path.join(bookDir, cname);
    if (fs.existsSync(fp) && fs.statSync(fp).size > 100) {
      cover = { name: cname, data: fs.readFileSync(fp) };
      break;
    }
  }

  const built = await buildEpub({
    title: meta.title,
    author: meta.author,
    intro: meta.intro,
    publisher: meta.publisher,
    bookId: meta.bookId,
    chapters,
    images,
    cover,
  });

  const base = safeName(meta.title, meta.bookId);
  const epubPath = path.join(bookDir, base + '.epub');
  fs.writeFileSync(epubPath, built.buffer);

  const mdPath = path.join(bookDir, base + '.md');
  fs.writeFileSync(
    mdPath,
    '# ' + meta.title + (meta.author ? '\n\n' + meta.author + ' 著' : '') + '\n\n' + chapters.map((c) => c.markdown).join('\n\n---\n\n'),
    'utf8'
  );

  const stats = fs.statSync(epubPath);
  return {
    epubPath,
    mdPath,
    bookDir: path.resolve(bookDir),
    bytes: stats.size,
    chapters: built.chapters,
    chars: built.chars || chapters.reduce((n, c) => n + (c.textLen || 0), 0),
    images: images.length,
    hasCover: !!cover,
  };
}

module.exports = {
  safeName,
  bookDirFor,
  ensureDir,
  saveChapter,
  savePage,
  saveMeta,
  loadSavedChapters,
  collectImageNames,
  exportFormats,
};
