'use strict';
/**
 * parser.js — WeRead canvas text parser.
 *
 * Direct JavaScript port of the parsing half of WANGXIN-567/weread-book-exporter
 * (`crawl_weread.py` + `export_book.py`, MIT).  Everything in this file is pure:
 * it takes the raw `fillText` records that the injected canvas hook collects and
 * turns them into pages -> lines -> chapters -> markdown.
 *
 * No Electron / DOM / network dependencies, so it can be unit tested with a plain
 * node test runner against a captured page snapshot.
 */

/* ------------------------------------------------------------------ *
 * Low-level text helpers (ported from crawl_weread.py)
 * ------------------------------------------------------------------ */

// Pure-measurement strings the reader draws (letter-spacing calibration).
const MEASURE_RE = /^[a-zA-Z`~!@#$%^&*()\-_=+[\]{}|;:',<.>/?\\"\s]{2,}$/;
const SENT_END_RE = /[。！？；：…][”」）】》]*$/;

/** Remove whitespace / punctuation that never carries meaning for comparisons. */
function norm(s) {
  return String(s == null ? '' : s).replace(/[\s\u200b\ufeff\u3000\-_:：,，、.·]+/g, '');
}

function sizeOf(font) {
  const m = /([\d.]+)px/.exec(font || '');
  return m ? parseFloat(m[1]) : 0;
}

/**
 * Font size -> semantic class.
 *  title : chapter heading (>= 24.5px)
 *  yw    : quoted / emphasised block (>= 21px)
 *  fang  : bold body text
 *  js    : normal body text
 */
function clsOf(font) {
  const s = sizeOf(font);
  if (s >= 24.5) return 'title';
  if (s >= 21.0) return 'yw';
  if (String(font || '').indexOf('bold') !== -1) return 'fang';
  return 'js';
}

/**
 * Split the flat draw log into individual page-columns.
 * The reader draws the left and right column into two separate canvases; each
 * clearRect bumps a sequence counter, so (seq, side) identifies one column.
 * A large upward jump in `y` inside the same column means the canvas was
 * re-used for a new page, which we split on as well.
 */
function splitPages(chars) {
  const real = [];
  for (const raw of chars || []) {
    if (!raw || typeof raw.t !== 'string') continue;
    const t = raw.t.replace(/\u200b/g, '').replace(/\ufeff/g, '');
    if (!t.trim()) continue;
    if (t.indexOf('abcdefg') === 0) continue;
    if (t.length > 1 && MEASURE_RE.test(t)) continue;
    real.push({
      t,
      x: Number(raw.x) || 0,
      y: Number(raw.y) || 0,
      f: String(raw.f || ''),
      side: raw.side ? 1 : 0,
      seq: raw.seq == null ? 0 : raw.seq,
    });
  }
  if (!real.length) return [];

  const pages = [];
  let cur = [];
  let curKey = null;
  let lastY = -1;

  for (const c of real) {
    const key = c.seq + '|' + c.side;
    if (curKey === null) {
      curKey = key;
      cur = [c];
      lastY = c.y;
      continue;
    }
    const backJump = c.t.length === 1 && lastY > 250 && c.y < lastY - 80;
    if (key !== curKey || backJump) {
      if (cur.length) pages.push({ side: cur[0].side, chars: cur });
      cur = [c];
      curKey = key;
      lastY = c.y;
    } else {
      cur.push(c);
      if (c.t.length === 1) lastY = c.y;
    }
  }
  if (cur.length) pages.push({ side: cur[0].side, chars: cur });
  return pages;
}

/** Group one page-column's chars into visual lines (rounded y), then merge. */
function pageLines(chars) {
  const rows = new Map();
  for (const c of chars) {
    const yk = Math.round(c.y / 3) * 3;
    if (!rows.has(yk)) rows.set(yk, []);
    rows.get(yk).push(c);
  }
  const ys = Array.from(rows.keys()).sort((a, b) => a - b);

  const raw = [];
  for (const yk of ys) {
    const row = rows.get(yk).sort((a, b) => a.x - b.x);
    const text = row.map((c) => c.t).join('').trim();
    if (!text) continue;
    // dominant font of the line
    const counts = new Map();
    for (const c of row) counts.set(c.f, (counts.get(c.f) || 0) + 1);
    let font = '';
    let best = -1;
    for (const [f, n] of counts) {
      if (n > best) {
        best = n;
        font = f;
      }
    }
    raw.push({ y: yk, text, cls: clsOf(font), size: Math.round(sizeOf(font) * 10) / 10 });
  }

  const out = [];
  for (const ln of raw) {
    const prev = out[out.length - 1];
    if (prev && prev.cls === 'title' && ln.cls === 'title' && prev.size === ln.size && ln.y - prev.y < 55) {
      prev.text += ln.text;
      prev.y = ln.y;
    } else {
      out.push(Object.assign({}, ln));
    }
  }
  return out;
}

/**
 * Match a body line against the official table of contents.
 * Returns { title, remainder } when the line starts a chapter (possibly with the
 * heading glued to the first sentence), or null.
 */
function matchCatalogTitle(text, catalog, seenTitles) {
  const seen = seenTitles instanceof Set ? seenTitles : new Set(seenTitles || []);
  const cleanText = norm(text);
  if (!cleanText || cleanText.length < 2) return null;

  for (const cat of catalog || []) {
    if (seen.has(cat)) continue;
    const cleanCat = norm(cat);
    if (!cleanCat || cleanCat.length < 2) continue;

    // 1. exact line
    if (cleanText === cleanCat) return { title: cat, remainder: '' };
    // 2. heading at line start and the line is barely longer than the heading
    if (cleanText.indexOf(cleanCat) === 0 && cleanText.length <= cleanCat.length + 4) {
      return { title: cat, remainder: '' };
    }
    // 3. heading glued to the first sentence: peel it off character by character
    if (cleanText.indexOf(cleanCat) === 0 && cleanCat.length >= 3) {
      let cIdx = 0;
      let tIdx = 0;
      while (cIdx < cat.length && tIdx < text.length) {
        if (norm(text[tIdx]) === norm(cat[cIdx])) cIdx += 1;
        tIdx += 1;
      }
      if (cIdx >= cat.length * 0.8) {
        return { title: cat, remainder: text.slice(tIdx).replace(/^[：:、.·\s\u3000]+/, '') };
      }
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Blocks -> markdown (ported from render_md)
 * ------------------------------------------------------------------ */

function imageExt(src) {
  const m = /\.(jpg|jpeg|png|gif|webp)/i.exec(src || '');
  return m ? m[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
}

/**
 * @param {string} title chapter title
 * @param {Array}  blocks [{type:'line', cls, text} | {type:'img', src}]
 * @param {number} chIdx  1-based chapter index (used for image file names)
 */
function renderChapterMarkdown(title, blocks, chIdx) {
  const out = ['# ' + title];
  let buf = [];
  let bufCls = null;
  let imgN = 0;
  const images = [];

  const flush = () => {
    if (!buf.length) {
      bufCls = null;
      return;
    }
    if (bufCls === 'js') {
      const merged = [];
      for (const line of buf) {
        const last = merged[merged.length - 1];
        if (last !== undefined && !SENT_END_RE.test(last)) merged[merged.length - 1] = last + line;
        else merged.push(line);
      }
      for (const m of merged) {
        if (m.trim()) {
          out.push(m.trim());
          out.push('');
        }
      }
    } else if (bufCls === 'yw') {
      out.push('<p class="yw">' + buf.join('').trim() + '</p>');
      out.push('');
    } else if (bufCls === 'fang') {
      for (const line of buf) {
        if (line.trim()) {
          out.push('<p class="fang">' + line.trim() + '</p>');
          out.push('');
        }
      }
    }
    buf = [];
    bufCls = null;
  };

  for (const b of blocks || []) {
    if (b.type === 'img') {
      flush();
      imgN += 1;
      const name = 'ch' + String(chIdx).padStart(4, '0') + '_img' + String(imgN).padStart(2, '0') + '.' + imageExt(b.src);
      out.push('![图](images/' + name + ')');
      out.push('');
      images.push({ src: b.src, name });
      continue;
    }
    if (b.cls !== bufCls) {
      flush();
      bufCls = b.cls;
    }
    buf.push(b.text);
  }
  flush();
  return { markdown: out.join('\n').replace(/\s+$/, '') + '\n', images };
}

/* ------------------------------------------------------------------ *
 * Markdown clean-up (ported from refine_chapter_text in export_book.py)
 * ------------------------------------------------------------------ */

const FANG_P = /^<p class="fang">([\s\S]*)<\/p>$/;
const SENT_END = /[。！？；：…”）》」]$/;
const RAW_PREFIX = /^(#|<p|!\[)/;

function refineChapterText(text) {
  const rawLines = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const blocks = [];
  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i];
    const m = FANG_P.exec(line);
    if (m) {
      const parts = [];
      while (i < rawLines.length) {
        const m2 = FANG_P.exec(rawLines[i]);
        if (!m2) break;
        parts.push(m2[1].trim());
        i += 1;
      }
      const joined = parts.join('');
      const prev = blocks.length ? blocks[blocks.length - 1] : '';
      if (prev.endsWith('</p>')) {
        blocks.push('<p class="fang">' + joined + '</p>');
      } else if (blocks.length && !RAW_PREFIX.test(prev) && !SENT_END.test(prev.replace(/\*+$/, ''))) {
        blocks[blocks.length - 1] = prev + '**' + joined + '**';
      } else {
        blocks.push('**' + joined + '**');
      }
    } else {
      const prev = blocks.length ? blocks[blocks.length - 1] : '';
      if (
        blocks.length &&
        !RAW_PREFIX.test(line) &&
        !RAW_PREFIX.test(prev) &&
        prev.endsWith('**') &&
        !SENT_END.test(prev.slice(0, -2))
      ) {
        blocks[blocks.length - 1] = prev + line;
      } else {
        blocks.push(line);
      }
      i += 1;
    }
  }

  // paragraph - image - paragraph  ==>  paragraph + continuation, then the image
  const merged = [];
  let idx = 0;
  while (idx < blocks.length) {
    const cur = blocks[idx];
    if (
      idx + 2 < blocks.length &&
      !RAW_PREFIX.test(cur) &&
      !SENT_END.test(cur.replace(/\*+$/, '')) &&
      blocks[idx + 1].indexOf('![') === 0 &&
      !RAW_PREFIX.test(blocks[idx + 2])
    ) {
      merged.push(cur + blocks[idx + 2]);
      merged.push(blocks[idx + 1]);
      idx += 3;
      continue;
    }
    merged.push(cur);
    idx += 1;
  }

  let res = merged.join('\n\n');
  res = res.replace(/([^\n。！？；：…<>][”）》」])\n\n(?=[^#<[!\n*])/g, '$1');
  res = res.replace(/([，、；——])\n\n(?=[^#<[!\n*])/g, '$1');
  res = res.replace(/([。！？，、；：][“《「][^”》」\n]{1,10}[”》」])\n\n(?=[^#<[!\n*])/g, '$1');
  return res;
}

/** Count readable characters (markdown syntax stripped). */
function countTextChars(markdown) {
  return String(markdown || '')
    .replace(/<[^>]+>/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, '').length;
}

/* ------------------------------------------------------------------ *
 * Markdown -> XHTML (ported from md_to_html_simple in export_book.py)
 * ------------------------------------------------------------------ */

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatYw(inner) {
  const m = /^(?:第\s*)?(\d{1,4})\s*(?:条)?[:：\s]*([\s\S]*)$/.exec(inner);
  if (m) {
    return '<p class="yw"><span class="yw-badge">第 ' + m[1] + ' 条</span>' + escapeHtml(m[2]) + '</p>';
  }
  return '<p class="yw">' + escapeHtml(inner) + '</p>';
}

/**
 * @param {string} markdown chapter body (without the leading "# title" line)
 * @param {(src:string)=>string} [resolveImg] maps "images/x.jpg" to a usable src
 */
function markdownToHtml(markdown, resolveImg) {
  const resolve = resolveImg || ((p) => p);
  const paras = String(markdown || '')
    .split(/\n\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const out = [];
  for (const para of paras) {
    const mImg = /^!\[.*?\]\((images\/[^)]+)\)$/.exec(para);
    if (mImg) {
      out.push('<div class="img-wrap"><img src="' + escapeHtml(resolve(mImg[1])) + '" alt=""/></div>');
      continue;
    }
    if (para.startsWith('<p class="yw">') && para.endsWith('</p>')) {
      out.push(formatYw(para.slice('<p class="yw">'.length, -'</p>'.length).trim()));
      continue;
    }
    if (para.startsWith('<p class="fang">') && para.endsWith('</p>')) {
      out.push('<div class="highlight-card">' + escapeHtml(para.slice('<p class="fang">'.length, -'</p>'.length).trim()) + '</div>');
      continue;
    }
    let line = escapeHtml(para).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    if (/^<strong>[^。！？]{2,28}<\/strong>$/.test(line)) out.push('<p class="sub-head">' + line + '</p>');
    else out.push('<p>' + line + '</p>');
  }
  return out.join('\n');
}

module.exports = {
  norm,
  sizeOf,
  clsOf,
  splitPages,
  pageLines,
  matchCatalogTitle,
  renderChapterMarkdown,
  refineChapterText,
  countTextChars,
  markdownToHtml,
  escapeHtml,
  imageExt,
  MEASURE_RE,
  SENT_END_RE,
};
