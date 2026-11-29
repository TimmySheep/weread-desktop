'use strict';
/**
 * epub.js — EPUB 3.0 writer built on JSZip.
 *
 * Layout (EPUB 3 with the EPUB 2 NCX kept for old readers):
 *   mimetype                       (stored, first entry, no compression)
 *   META-INF/container.xml
 *   OEBPS/content.opf
 *   OEBPS/nav.xhtml
 *   OEBPS/toc.ncx
 *   OEBPS/style/main.css
 *   OEBPS/text/cover.xhtml, chap_0001.xhtml ...
 *   OEBPS/images/*
 */

const JSZip = require('jszip');
const { markdownToHtml, refineChapterText, countTextChars, escapeHtml } = require('./parser');

const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

const CSS = `@charset "utf-8";
body {
  font-family: "Songti SC", "SimSun", "Source Han Serif SC", "Noto Serif CJK SC", serif;
  line-height: 1.85; font-size: 1em; margin: 0.6em 0.8em;
}
h1 { font-size: 1.4em; margin: 1.4em 0 1em; text-align: center; font-weight: 700; }
p { text-indent: 2em; margin: 0.55em 0; text-align: justify; }
p.sub-head { text-indent: 0; font-weight: 700; font-size: 1.08em; color: #7c2d12;
  border-left: 3px solid #9e2a2b; padding-left: 0.5em; margin: 1.1em 0 0.6em; }
p.yw { font-family: "Kaiti SC", "KaiTi", "STKaiti", "楷体", serif; font-size: 1.05em;
  text-indent: 0; margin: 0.9em 0; padding: 0.5em 0.75em; border-left: 3px solid #9e2a2b;
  background-color: #f7f5ef; }
.yw-badge { font-family: sans-serif; font-size: 0.8em; font-weight: 700; color: #fff;
  background: #9e2a2b; padding: 0 0.35em; border-radius: 3px; margin-right: 0.4em; }
.highlight-card { font-family: "Kaiti SC", "KaiTi", "楷体", serif; font-weight: bold;
  text-indent: 0; margin: 0.6em 0 1em 1em; padding: 0.4em 0.7em;
  border-left: 3px solid #b46535; background: #fcfaf5; }
.img-wrap { text-align: center; margin: 1.2em 0; text-indent: 0; }
.img-wrap img { max-width: 100%; height: auto; }
.cover-wrap { text-align: center; margin: 0; padding: 0; }
.cover-wrap img { max-width: 100%; height: auto; }
.meta-block { text-align: center; margin-top: 2em; }
.meta-block .author { color: #7c2d12; letter-spacing: 0.1em; }
.meta-block .intro { text-align: justify; text-indent: 2em; margin-top: 1.6em; font-size: 0.95em; }
`;

function xhtmlDoc(title, bodyHtml, extraHead = '') {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" type="text/css" href="../style/main.css"/>
${extraHead}</head>
<body>
${bodyHtml}
</body>
</html>`;
}

/** Dedicated cover page at OEBPS/cover.xhtml (referenced by spine + guide). */
function coverPageXhtml(coverFile, title) {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh-CN" lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>${escapeHtml(title)}</title>
<style>html,body{margin:0;padding:0;height:100%}body{display:flex;align-items:center;justify-content:center}img{max-width:100%;max-height:100%}</style>
</head>
<body><img src="images/${escapeXml(coverFile)}" alt="cover"/></body>
</html>`;
}

function escapeXml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function mimeOf(name) {
  const ext = String(name).split('.').pop().toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

/**
 * @param {object} book
 * @param {string} book.title
 * @param {string} [book.author]
 * @param {string} [book.intro]
 * @param {string} [book.publisher]
 * @param {string} [book.bookId]
 * @param {Array<{index:number,title:string,markdown:string}>} book.chapters
 * @param {Array<{name:string,data:Buffer}>} [book.images]
 * @param {{name:string,data:Buffer}|null} [book.cover]
 * @returns {Promise<{buffer:Buffer, title:string, chapters:number, chars:number}>}
 */
async function buildEpub(book) {
  const title = book.title || '未命名书籍';
  const author = book.author || '';
  const lang = 'zh-CN';
  const uid = 'urn:uuid:' + (book.bookId ? 'weread-' + book.bookId : 'weread-' + Date.now());
  const modified = new Date().toISOString().replace(/\.\d+Z$/, 'Z');

  const zip = new JSZip();
  // EPUB spec: mimetype must be the very first entry and must not be compressed.
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  );

  zip.file('OEBPS/style/main.css', CSS);

  const manifest = [];
  const spineChapterRefs = [];
  let hasCoverPage = false;
  let coverFileName = '';

  // ---- cover ----
  // Readers only show a cover when all four pieces line up (verified against a
  // real Calibre library), see docs/ARCHITECTURE.md "封面" section:
  //   manifest item  id=cover-image properties=cover-image
  //   metadata       <meta name="cover" content="cover-image"/>
  //   spine          cover page first, idref=cover-page
  //   guide          reference type="cover" href="cover.xhtml"
  if (book.cover && book.cover.data && book.cover.data.length) {
    const data = book.cover.data;
    const isJpeg = data[0] === 0xff && data[1] === 0xd8;
    coverFileName = isJpeg ? 'cover.jpg' : 'cover.png';
    const coverMime = isJpeg ? 'image/jpeg' : 'image/png';
    zip.file('OEBPS/images/' + coverFileName, data);
    manifest.push(
      `<item href="images/${coverFileName}" id="cover-image" media-type="${coverMime}" properties="cover-image"/>`
    );
    zip.file('OEBPS/cover.xhtml', coverPageXhtml(coverFileName, title));
    manifest.push('<item href="cover.xhtml" id="cover-page" media-type="application/xhtml+xml"/>');
    hasCoverPage = true;
  }

  // ---- inline illustrations ----
  const seenNames = new Set();
  for (const im of book.images || []) {
    if (!im || !im.data || !im.data.length) continue;
    if (seenNames.has(im.name)) continue;
    seenNames.add(im.name);
    zip.file('OEBPS/images/' + im.name, im.data);
    const id = 'img-' + im.name.replace(/[^A-Za-z0-9_-]/g, '_');
    manifest.push(`<item id="${id}" href="images/${escapeXml(im.name)}" media-type="${mimeOf(im.name)}"/>`);
  }

  // ---- chapters ----
  let totalChars = 0;
  const navItems = [];
  const chapters = book.chapters || [];
  chapters.forEach((ch, i) => {
    const idx = ch.index || i + 1;
    const file = 'text/chap_' + String(idx).padStart(4, '0') + '.xhtml';
    let md = String(ch.markdown || '');
    // strip the leading "# title" line — the title is rendered as <h1>
    md = md.replace(/^#\s+[^\n]*\n?/, '');
    const refined = refineChapterText(md);
    totalChars += countTextChars(refined);
    const body = `<h1>${escapeHtml(ch.title || '第' + idx + '节')}</h1>\n` +
      markdownToHtml(refined, (p) => '../' + p);
    zip.file('OEBPS/' + file, xhtmlDoc(ch.title || title, body));
    const id = 'chap' + idx;
    manifest.push(`<item id="${id}" href="${file}" media-type="application/xhtml+xml"/>`);
    spineChapterRefs.push(`<itemref idref="${id}"/>`);
    navItems.push({ href: file, label: ch.title || '第' + idx + '节' });
  });

  // ---- title page with author / intro ----
  const introHtml = String(book.intro || '')
    .split('\n')
    .filter((p) => p.trim())
    .map((p) => `<p>${escapeHtml(p.trim())}</p>`)
    .join('');
  const titleBody =
    `<h1>${escapeHtml(title)}</h1>` +
    (author ? `<p class="meta-block author">${escapeHtml(author)}</p>` : '') +
    (introHtml ? `<div class="meta-block intro">${introHtml}</div>` : '');
  zip.file('OEBPS/text/titlepage.xhtml', xhtmlDoc(title, titleBody));
  manifest.push('<item id="titlepage" href="text/titlepage.xhtml" media-type="application/xhtml+xml"/>');

  // spine order: cover page (if any) -> title page -> chapters
  const spine = [];
  if (hasCoverPage) spine.push('<itemref idref="cover-page"/>');
  spine.push('<itemref idref="titlepage"/>');
  spine.push(...spineChapterRefs);

  // ---- nav.xhtml (EPUB 3 TOC) ----
  const navList = navItems
    .map((n) => `      <li><a href="${escapeXml(n.href)}">${escapeXml(n.label)}</a></li>`)
    .join('\n');
  const navBody = `  <nav epub:type="toc" id="toc">
    <h1>目录</h1>
    <ol>
${navList}
    </ol>
  </nav>
  <nav epub:type="landmarks" id="landmarks" hidden="hidden">
    <ol>
      <li><a epub:type="toc" href="nav.xhtml">目录</a></li>
      <li><a epub:type="bodymatter" href="${escapeXml(navItems[0] ? navItems[0].href : 'text/titlepage.xhtml')}">正文</a></li>
    </ol>
  </nav>`;
  zip.file('OEBPS/nav.xhtml', xhtmlDoc('目录', navBody));
  manifest.push('<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>');

  // ---- toc.ncx (EPUB 2 fallback) ----
  const navPoints = navItems
    .map(
      (n, i) => `    <navPoint id="np${i + 1}" playOrder="${i + 1}">
      <navLabel><text>${escapeXml(n.label)}</text></navLabel>
      <content src="${escapeXml(n.href)}"/>
    </navPoint>`
    )
    .join('\n');
  const ncx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1" xml:lang="${lang}">
  <head>
    <meta name="dtb:uid" content="${escapeXml(uid)}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeXml(title)}</text></docTitle>
  <docAuthor><text>${escapeXml(author)}</text></docAuthor>
  <navMap>
${navPoints}
  </navMap>
</ncx>`;
  zip.file('OEBPS/toc.ncx', ncx);
  manifest.push('<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>');
  manifest.push('<item id="css" href="style/main.css" media-type="text/css"/>');

  // ---- OPF ----
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${lang}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(uid)}</dc:identifier>
    <dc:title>${escapeXml(title)}</dc:title>
    <dc:language>${lang}</dc:language>
    <dc:creator id="creator">${escapeXml(author || '未知')}</dc:creator>
    <dc:publisher>${escapeXml(book.publisher || '微信读书')}</dc:publisher>
    ${book.intro ? `<dc:description>${escapeXml(String(book.intro).slice(0, 900))}</dc:description>` : ''}
    <meta property="dcterms:modified">${modified}</meta>
    ${hasCoverPage ? '<meta name="cover" content="cover-image"/>' : ''}
  </metadata>
  <manifest>
    ${manifest.join('\n    ')}
  </manifest>
  <spine toc="ncx">
    ${spine.join('\n    ')}
  </spine>
${hasCoverPage ? '  <guide>\n    <reference type="cover" title="封面" href="cover.xhtml"/>\n  </guide>\n' : ''}</package>`;
  zip.file('OEBPS/content.opf', opf);

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
    mimeType: 'application/epub+zip',
  });

  return { buffer, title, chapters: chapters.length, chars: totalChars };
}

module.exports = { buildEpub, coverPageXhtml, CSS, MIME_BY_EXT, xhtmlDoc };
