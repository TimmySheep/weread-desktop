'use strict';
/** images.test.js — cover size upgrade + download behaviour. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { upgradeCoverUrl, downloadCover, downloadAll } = require('../src/core/images');

const SMALL = 'https://rescdn.qqmail.com/weread/cover/232/23027232/s_23027232.jpg';
const LARGE = 'https://rescdn.qqmail.com/weread/cover/232/23027232/t9_23027232.jpg';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1200, 0x33)]);

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wrd-img-' + prefix + '-'));
}

test('upgradeCoverUrl swaps the s_ thumbnail prefix for t9_', () => {
  assert.equal(upgradeCoverUrl(SMALL), LARGE);
});

test('upgradeCoverUrl promotes t6/t5/t1 to t9 and leaves t9 alone', () => {
  const base = 'https://cdn.weread.qq.com/weread/cover/20/x/';
  assert.equal(upgradeCoverUrl(base + 't6_x.jpg'), base + 't9_x.jpg');
  assert.equal(upgradeCoverUrl(base + 't5_x.jpg'), base + 't9_x.jpg');
  assert.equal(upgradeCoverUrl(base + 't1_x.jpg'), base + 't9_x.jpg');
  assert.equal(upgradeCoverUrl(base + 't9_x.jpg'), base + 't9_x.jpg');
  assert.equal(upgradeCoverUrl(''), '');
});

test('upgradeCoverUrl keeps query strings', () => {
  assert.equal(
    upgradeCoverUrl('https://rescdn.qqmail.com/weread/cover/1/s_a.jpg?v=2'),
    'https://rescdn.qqmail.com/weread/cover/1/t9_a.jpg?v=2'
  );
});

test('downloadCover fetches the large cover and names it cover.jpg', async () => {
  const dir = tmp('cover');
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    return { status: 200, arrayBuffer: async () => JPEG.buffer.slice(JPEG.byteOffset, JPEG.byteOffset + JPEG.byteLength) };
  };
  const fp = await downloadCover({ url: SMALL, dir, fetchImpl, onLog: () => {} });
  assert.equal(path.basename(fp), 'cover.jpg');
  assert.equal(asked[0], LARGE, 'should try the t9 large cover first');
  assert.ok(fs.statSync(fp).size > 500);
});

test('downloadCover falls back to the original url when the large one fails', async () => {
  const dir = tmp('fallback');
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(url);
    if (url === LARGE) return { status: 404, arrayBuffer: async () => Buffer.alloc(0) };
    return { status: 200, arrayBuffer: async () => JPEG.buffer.slice(JPEG.byteOffset, JPEG.byteOffset + JPEG.byteLength) };
  };
  const fp = await downloadCover({ url: SMALL, dir, fetchImpl, onLog: () => {} });
  assert.ok(fp);
  assert.deepEqual(asked, [LARGE, SMALL]);
});

test('downloadCover reuses an existing cover file without a request', async () => {
  const dir = tmp('reuse');
  fs.writeFileSync(path.join(dir, 'cover.jpg'), JPEG);
  let called = 0;
  const fp = await downloadCover({ url: SMALL, dir, fetchImpl: async () => { called += 1; return null; }, onLog: () => {} });
  assert.equal(path.basename(fp), 'cover.jpg');
  assert.equal(called, 0);
});

test('downloadAll writes images and skips tiny responses', async () => {
  const dir = tmp('batch');
  const fetchImpl = async (url) => ({
    status: 200,
    arrayBuffer: async () =>
      url.indexOf('tiny') >= 0
        ? Buffer.alloc(10).buffer
        : JPEG.buffer.slice(JPEG.byteOffset, JPEG.byteOffset + JPEG.byteLength),
  });
  const res = await downloadAll({
    items: [
      { src: 'https://res.weread.qq.com/wrepub/a.jpg', name: 'a.jpg' },
      { src: 'https://res.weread.qq.com/wrepub/tiny.jpg', name: 'tiny.jpg' },
    ],
    dir,
    fetchImpl,
    onLog: () => {},
  });
  assert.equal(res.ok, 1);
  assert.equal(res.skipped, 1);
  assert.ok(fs.existsSync(path.join(dir, 'a.jpg')));
  assert.ok(!fs.existsSync(path.join(dir, 'tiny.jpg')));
});
