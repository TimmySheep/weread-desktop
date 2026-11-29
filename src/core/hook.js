'use strict';
/**
 * hook.js — the in-page canvas interceptor.
 *
 * WeRead paints the book body into <canvas> (no text nodes exist in the DOM),
 * so the only way to get the text is to wrap CanvasRenderingContext2D.fillText
 * before the reader script runs. The records we keep per glyph:
 *   t = text, x/y = draw position, f = CSS font string, side = 0/1 (left/right
 *   column), seq = counter bumped on every full-canvas clearRect.
 *
 * Injected through CDP `Page.addScriptToEvaluateOnNewDocument` (stable API,
 * unlike the removed Network.setRequestInterception the old pyppeteer tool used)
 * so it survives every client-side route change inside the reader.
 */

const HOOK = String.raw`(function () {
  if (window.__wr_hooked) { return; }
  window.__wr_hooked = true;
  window.__wr_chars = [];
  window.__wr_seq = 0;
  var proto = CanvasRenderingContext2D.prototype;
  var origClear = proto.clearRect;
  proto.clearRect = function (x, y, w, h) {
    if (w > 100 && h > 100) { window.__wr_seq++; }
    return origClear.apply(this, arguments);
  };
  var origFill = proto.fillText;
  proto.fillText = function (text, x, y) {
    if (text && String(text).trim()) {
      var st = (this.canvas && this.canvas.getAttribute('style')) || '';
      window.__wr_chars.push({
        t: String(text),
        x: Math.round(x * 10) / 10,
        y: Math.round(y * 10) / 10,
        f: String(this.font),
        side: st.indexOf('right:') !== -1 ? 1 : 0,
        seq: window.__wr_seq
      });
    }
    return origFill.apply(this, arguments);
  };
  window.__wr_drain = function () {
    var out = window.__wr_chars;
    window.__wr_chars = [];
    return out;
  };
  window.__wr_count = function () { return window.__wr_chars.length; };
})();`;

/**
 * Images currently visible inside the two reader columns.
 * Kept as a separate snippet so it can be evaluated after the text drain.
 */
const IMAGES_SNIPPET = String.raw`(() => {
  const H = window.innerHeight, W = window.innerWidth, out = [];
  document.querySelectorAll('img[class*="wr_readerImage"]').forEach((i) => {
    const src = i.src || i.getAttribute('data-src') || '';
    if (!src || src.indexOf('res.weread.qq.com/wrepub') === -1) return;
    const r = i.getBoundingClientRect();
    const cs = getComputedStyle(i);
    if (r.width > 40 && r.height > 40 && r.bottom > 0 && r.top < H &&
        r.right > 0 && r.left < W &&
        cs.visibility !== 'hidden' && cs.display !== 'none') {
      out.push({ src, top: Math.round(r.top), left: Math.round(r.left) });
    }
  });
  return out;
})()`;

module.exports = { HOOK, IMAGES_SNIPPET };
