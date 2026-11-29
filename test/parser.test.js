'use strict';
/**
 * parser.test.js — unit tests for the ported canvas text parser.
 * Pure functions, no Electron, no network.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  norm,
  clsOf,
  sizeOf,
  splitPages,
  pageLines,
  matchCatalogTitle,
  renderChapterMarkdown,
  refineChapterText,
  countTextChars,
  markdownToHtml,
} = require('../src/core/parser');

function glyph(text, x, y, font = '17px "PingFang SC"', side = 0, seq = 0) {
  return { t: text, x, y, f: font, side, seq };
}

function lineOf(text, y, font, side = 0, seq = 0) {
  const size = sizeOf(font) || 17;
  const startX = side === 0 ? 70 : 720;
  return Array.from(text).map((ch, i) => glyph(ch, startX + i * size, y, font, side, seq));
}

test('norm strips punctuation and whitespace used for comparisons', () => {
  assert.equal(norm('第 2 章　般若品'), '第2章般若品');
  assert.equal(norm('A-b_c'), 'Abc');
  assert.equal(norm(null), '');
});

test('clsOf maps font size to semantic classes', () => {
  assert.equal(clsOf('bold 26px serif'), 'title');
  assert.equal(clsOf('22px serif'), 'yw');
  assert.equal(clsOf('bold 17px serif'), 'fang');
  assert.equal(clsOf('17px serif'), 'js');
});

test('splitPages separates the two reader columns', () => {
  const chars = [
    ...lineOf('左栏第一行', 100, '17px x', 0, 0),
    ...lineOf('左栏第二行', 131, '17px x', 0, 0),
    ...lineOf('右栏第一行', 100, '17px x', 1, 0),
    ...lineOf('右栏第二行', 131, '17px x', 1, 0),
  ];
  const pages = splitPages(chars);
  assert.equal(pages.length, 2);
  assert.deepEqual(pages.map((p) => p.side), [0, 1]);
  assert.equal(pages[0].chars.map((c) => c.t).join(''), '左栏第一行左栏第二行');
});

test('splitPages drops measurement strings and filler glyphs', () => {
  const chars = [
    glyph('abcdefg', 10, 10),
    glyph('.....,,,,;;;:', 10, 20),
    glyph('正', 70, 100),
    glyph('文', 87, 100),
  ];
  const pages = splitPages(chars);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].chars.length, 2);
});

test('splitPages splits on a large upward y jump within one column', () => {
  const chars = [
    ...lineOf('上半页内容', 700, '17px x', 0, 0),
    ...lineOf('下半页内容', 100, '17px x', 0, 0), // canvas reused, y jumped back
  ];
  const pages = splitPages(chars);
  assert.equal(pages.length, 2);
});

test('pageLines groups glyphs by baseline and joins left-to-right', () => {
  const chars = [
    glyph('世', 70, 100),
    glyph('界', 87, 100),
    glyph('下一行', 70, 131),
  ];
  const lines = pageLines(chars);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, '世界');
  assert.equal(lines[1].text, '下一行');
  assert.equal(lines[0].cls, 'js');
});

test('pageLines merges adjacent title lines of the same size', () => {
  const chars = [...lineOf('第三章', 100, 'bold 26px x'), ...lineOf('新的开始', 140, 'bold 26px x')];
  const lines = pageLines(chars);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, '第三章新的开始');
  assert.equal(lines[0].cls, 'title');
});

test('matchCatalogTitle matches an exact heading line', () => {
  const catalog = ['文前', '第一章 起点'];
  const hit = matchCatalogTitle('第一章 起点', catalog, new Set());
  assert.equal(hit.title, '第一章 起点');
  assert.equal(hit.remainder, '');
});

test('matchCatalogTitle skips titles already seen', () => {
  const catalog = ['文前'];
  assert.equal(matchCatalogTitle('文前', catalog, new Set(['文前'])), null);
});

test('matchCatalogTitle peels a heading glued to the first sentence', () => {
  const catalog = ['第2章 般若品'];
  const hit = matchCatalogTitle('第2章 般若品次日，韦使君请益', catalog, new Set());
  assert.equal(hit.title, '第2章 般若品');
  assert.equal(hit.remainder, '次日，韦使君请益');
});

test('renderChapterMarkdown merges wrapped body lines into paragraphs', () => {
  const blocks = [
    { type: 'line', cls: 'js', text: '这是被画布折行打断的第一段前半部分，' },
    { type: 'line', cls: 'js', text: '这是同一段的结尾。' },
    { type: 'line', cls: 'js', text: '这是新的第二段。' },
  ];
  const { markdown } = renderChapterMarkdown('测试章节', blocks, 1);
  const body = markdown.split('\n').filter(Boolean);
  assert.equal(body[0], '# 测试章节');
  assert.equal(body[1], '这是被画布折行打断的第一段前半部分，这是同一段的结尾。');
  assert.equal(body[2], '这是新的第二段。');
});

test('renderChapterMarkdown keeps quote and bold blocks apart and names images', () => {
  const blocks = [
    { type: 'line', cls: 'yw', text: '引文内容' },
    { type: 'line', cls: 'fang', text: '加粗小标题' },
    { type: 'img', src: 'https://res.weread.qq.com/wrepub/a/b.png' },
  ];
  const { markdown, images } = renderChapterMarkdown('章', blocks, 7);
  assert.match(markdown, /<p class="yw">引文内容<\/p>/);
  assert.match(markdown, /<p class="fang">加粗小标题<\/p>/);
  assert.match(markdown, /!\[图\]\(images\/ch0007_img01\.png\)/);
  assert.equal(images[0].name, 'ch0007_img01.png');
});

test('refineChapterText merges bold fragments into the preceding paragraph', () => {
  const md = '# 章\n\n这是一个还没有结束的句子\n\n<p class="fang">加粗延伸</p>\n';
  const out = refineChapterText(md);
  assert.match(out, /这是一个还没有结束的句子\*\*加粗延伸\*\*/);
});

test('refineChapterText rejoins a paragraph split by an illustration', () => {
  const md = '# 章\n\n前半句还没有完\n\n![图](images/a.jpg)\n\n后半句收尾。\n';
  const out = refineChapterText(md);
  assert.match(out, /前半句还没有完后半句收尾。/);
  assert.ok(out.indexOf('![图]') > out.indexOf('后半句收尾'));
});

test('countTextChars ignores markup and whitespace', () => {
  assert.equal(countTextChars('# 标题\n\n正文两个字。\n'), 8);
});

test('markdownToHtml renders paragraphs, quotes, images and bold', () => {
  const html = markdownToHtml(
    '普通段落\n\n<p class="yw">第 3 条 引用内容</p>\n\n**小标题**\n\n![图](images/a.jpg)\n\n含 **重点** 的句子',
    (p) => '../' + p
  );
  assert.match(html, /<p>普通段落<\/p>/);
  assert.match(html, /<span class="yw-badge">第 3 条<\/span>引用内容/);
  assert.match(html, /<p class="sub-head"><strong>小标题<\/strong><\/p>/);
  assert.match(html, /<img src="\.\.\/images\/a\.jpg"/);
  assert.match(html, /<strong>重点<\/strong>/);
});

test('markdownToHtml escapes angle brackets from book text', () => {
  const html = markdownToHtml('a<b>c & "d"');
  assert.match(html, /a&lt;b&gt;c &amp; &quot;d&quot;/);
});
