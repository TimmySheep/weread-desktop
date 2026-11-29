'use strict';
/** login-state.test.js — zip round-trip for the portable login snapshot. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const JSZip = require('jszip');

const { packLoginState, unpackLoginState } = require('../src/core/login-state');

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wrd-state-' + prefix + '-'));
}

function makeStorage(dir) {
  fs.mkdirSync(path.join(dir, 'Local Storage', 'leveldb'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Cookies'), 'sqlite-bytes');
  fs.writeFileSync(path.join(dir, 'Local Storage', 'leveldb', '000003.log'), 'leveldb');
  return dir;
}

const COOKIES = [
  { url: 'https://weread.qq.com/', name: 'wr_vid', value: '42', domain: '.weread.qq.com', path: '/', secure: true, httpOnly: true },
  { url: 'https://weread.qq.com/', name: 'wr_skey', value: 'k', domain: '.weread.qq.com', path: '/', secure: true, httpOnly: true },
];

test('pack + unpack restores files and cookies', async () => {
  const src = makeStorage(tmp('src'));
  const packed = await packLoginState({ storageDir: src, cookies: COOKIES });
  assert.ok(packed.buffer.length > 100);
  assert.equal(packed.files, 2);
  assert.equal(packed.cookies, 2);

  const dest = tmp('dest');
  const res = await unpackLoginState(packed.buffer, dest);
  assert.equal(res.files, 2);
  assert.deepEqual(res.cookies.map((c) => c.name), ['wr_vid', 'wr_skey']);
  assert.equal(fs.readFileSync(path.join(dest, 'Cookies'), 'utf8'), 'sqlite-bytes');
  assert.ok(fs.existsSync(path.join(dest, 'Local Storage', 'leveldb', '000003.log')));
});

test('archive carries a warning README and the plain cookie list', async () => {
  const packed = await packLoginState({ storageDir: makeStorage(tmp('note')), cookies: COOKIES });
  const zip = await JSZip.loadAsync(packed.buffer);
  assert.ok(zip.file('README.txt'));
  const readme = await zip.file('README.txt').async('string');
  assert.match(readme, /不要上传|勿分享|登录凭证/);
  const meta = JSON.parse(await zip.file('cookies.json').async('string'));
  assert.equal(meta.version, 1);
  assert.equal(meta.cookies.length, 2);
});

test('unpack ignores entries that try to escape the target directory', async () => {
  const zip = new JSZip();
  zip.file('storage/Cookies', 'ok');
  zip.file('storage/../../evil.txt', 'pwned');
  zip.file('cookies.json', JSON.stringify({ cookies: [] }));
  const buf = await zip.generateAsync({ type: 'nodebuffer' });

  const dest = tmp('slip');
  const res = await unpackLoginState(buf, dest);
  assert.equal(res.files, 1);
  assert.ok(!fs.existsSync(path.join(dest, '..', '..', 'evil.txt')));
});

test('an empty storage directory still produces a usable archive', async () => {
  const packed = await packLoginState({ storageDir: path.join(tmp('empty'), 'nope'), cookies: [] });
  assert.equal(packed.files, 0);
  const res = await unpackLoginState(packed.buffer, tmp('emptyout'));
  assert.deepEqual(res.cookies, []);
});
