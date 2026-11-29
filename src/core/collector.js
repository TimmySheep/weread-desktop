'use strict';
/**
 * collector.js — the page-turning crawl loop (ported from `crawl_weread.py`).
 *
 * The loop is deliberately driver-agnostic so the tests can replay a recorded
 * draw log without a browser:
 *
 *   driver.waitStable(ms)  -> number of glyphs currently buffered (0 if unstable)
 *   driver.drainChars()    -> glyph array (and clears the in-page buffer)
 *   driver.getImages()     -> [{src, left}]
 *   driver.turnPage()      -> advance one page
 */

const DEFAULTS = {
  maxPages: 6000,
  pageDelayMs: [1700, 2600], // random per page turn
  longPauseEvery: 0, // 0 = disabled
  longPauseMs: [8000, 15000],
  staleLimit: 8, // consecutive empty turns before we declare the end of book
  tailFrames: 4, // frames to keep reading after the last catalogue entry
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = ([a, b]) => a + Math.random() * (b - a);

/**
 * @param {object} opts
 * @param {object} opts.driver
 * @param {import('./assembler').ChapterAssembler} opts.assembler
 * @param {(msg:string)=>void} [opts.onLog]
 * @param {(p:object)=>void} [opts.onProgress]
 * @param {()=>boolean} [opts.shouldStop]
 * @param {(ms:number)=>Promise<void>} [opts.sleepFn]
 * @returns {Promise<{pages:number, cancelled:boolean, reason:string, chars:number, chapters:Array}>}
 */
async function collect(opts) {
  const cfg = Object.assign({}, DEFAULTS, opts.config || {});
  const { driver, assembler } = opts;
  const onLog = opts.onLog || (() => {});
  const onProgress = opts.onProgress || (() => {});
  const shouldStop = opts.shouldStop || (() => false);
  const wait = opts.sleepFn || sleep;

  let stale = 0;
  let afterLast = 0;
  let pages = 0;
  let step = 0;
  let reason = 'end-of-book';
  let cancelled = false;
  let nextLongPause = cfg.longPauseEvery ? cfg.longPauseEvery : Infinity;

  for (; pages < cfg.maxPages; step += 1) {
    if (shouldStop()) {
      cancelled = true;
      reason = 'cancelled';
      break;
    }

    if (step > 0) {
      try {
        await driver.turnPage();
      } catch (err) {
        onLog('翻页失败: ' + err.message);
        reason = 'turn-failed';
        break;
      }
      await wait(rand(cfg.pageDelayMs));
      if (step >= nextLongPause) {
        const pause = rand(cfg.longPauseMs);
        onLog('已翻 ' + step + ' 页，按节奏长停顿 ' + Math.round(pause / 1000) + ' 秒');
        await wait(pause);
        nextLongPause = step + cfg.longPauseEvery;
      }
    }

    let stableCount = 0;
    try {
      stableCount = await driver.waitStable(step === 0 ? 6000 : 2500);
    } catch (err) {
      onLog('等待渲染失败: ' + err.message);
    }

    let chars = [];
    let images = [];
    if (stableCount) {
      try {
        chars = (await driver.drainChars()) || [];
        images = (await driver.getImages()) || [];
      } catch (err) {
        onLog('读取绘制数据失败: ' + err.message);
      }
    }

    const frame = assembler.pushFrame({ chars, images });
    if (typeof driver.noteFrame === 'function') driver.noteFrame(frame.gotAny);

    if (frame.gotAny) {
      pages += 1;
      stale = 0;
      onLog(
        '第 ' + pages + ' 页  +' + frame.chars + ' 字 | 累计 ' + assembler.liveChars + ' 字 | 《' +
          frame.title.slice(0, 18) + '》'
      );
      onProgress({
        pages,
        chapters: assembler.chapterCount,
        chars: assembler.liveChars,
        currentChapter: assembler.currentTitle,
        images: assembler.seenImages.size,
      });
      if (assembler.seenLast) {
        afterLast += 1;
        if (afterLast >= cfg.tailFrames) {
          reason = 'last-chapter-done';
          break;
        }
      }
    } else {
      stale += 1;
      onProgress({ pages, chapters: assembler.chapterCount, chars: assembler.liveChars, currentChapter: assembler.currentTitle, images: assembler.seenImages.size, idle: stale });
      if (assembler.seenLast && stale >= 2) {
        reason = 'last-chapter-done';
        break;
      }
      if (stale >= cfg.staleLimit) {
        reason = 'no-more-content';
        break;
      }
    }
  }

  if (pages >= cfg.maxPages) reason = 'page-limit';

  // The reader can still be drawing the final screen when we stop turning;
  // whatever is left in the hook buffer belongs to the last page.
  try {
    const late = await driver.drainChars();
    if (late && late.length) assembler.pushFrame({ chars: late, images: [] });
  } catch (_) {
    /* window already gone — nothing to pick up */
  }

  return {
    pages,
    cancelled,
    reason,
    chars: assembler.totalChars,
    chapters: assembler.chapters,
  };
}

module.exports = { collect, DEFAULTS };
