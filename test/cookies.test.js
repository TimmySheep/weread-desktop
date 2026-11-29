'use strict';
/** cookies.test.js — Playwright storageState -> Electron cookie mapping. */

const test = require('node:test');
const assert = require('node:assert/strict');

const { storageStateToCookies, toElectronCookie, normalizeElectronCookie, isWereadCookie, hasLoginCookie } = require('../src/core/cookies');

const STATE = {
  cookies: [
    { name: 'wr_vid', value: '123456789', domain: '.weread.qq.com', path: '/', expires: 1790000000, httpOnly: true, secure: true, sameSite: 'Lax' },
    { name: 'wr_skey', value: 'abc==', domain: '.weread.qq.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'None' },
    { name: 'wr_rt', value: 'rt-value', domain: 'weread.qq.com', path: '/web', expires: 1790000001, httpOnly: false, secure: true, sameSite: 'Strict' },
    { name: 'tracker', value: 'x', domain: '.example.com', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' },
    { name: 'wr_vid', value: 'duplicate', domain: '.weread.qq.com', path: '/', expires: 1790000000, httpOnly: true, secure: true, sameSite: 'Lax' },
  ],
  origins: [],
};

test('imports only weread cookies and drops duplicates', () => {
  const cookies = storageStateToCookies(STATE);
  assert.equal(cookies.length, 3, 'got ' + cookies.map((c) => c.name).join(','));
  assert.deepEqual(cookies.map((c) => c.name), ['wr_vid', 'wr_skey', 'wr_rt']);
});

test('maps fields into the shape session.cookies.set expects', () => {
  const [vid] = storageStateToCookies(STATE);
  assert.equal(vid.name, 'wr_vid');
  assert.equal(vid.value, '123456789');
  assert.equal(vid.domain, '.weread.qq.com');
  assert.equal(vid.url, 'https://weread.qq.com/');
  assert.equal(vid.secure, true);
  assert.equal(vid.httpOnly, true);
  assert.equal(vid.sameSite, 'lax');
  assert.equal(vid.expirationDate, 1790000000);
});

test('session cookies (expires -1) carry no expirationDate', () => {
  const [, skey] = storageStateToCookies(STATE);
  assert.equal(skey.expirationDate, undefined);
  assert.equal(skey.sameSite, 'no_restriction');
});

test('non-root paths keep their own url', () => {
  const [, , rt] = storageStateToCookies(STATE);
  assert.equal(rt.url, 'https://weread.qq.com/web');
  assert.equal(rt.sameSite, 'strict');
});

test('isWereadCookie recognises the qq.com family', () => {
  assert.equal(isWereadCookie({ domain: '.weread.qq.com' }), true);
  assert.equal(isWereadCookie({ domain: 'weread.qq.com' }), true);
  assert.equal(isWereadCookie({ domain: '.qq.com' }), true);
  assert.equal(isWereadCookie({ domain: '.example.com' }), false);
});

test('toElectronCookie rejects entries without a name', () => {
  assert.equal(toElectronCookie({ value: 'x' }), null);
  assert.equal(toElectronCookie(null), null);
});

test('hasLoginCookie requires wr_vid', () => {
  assert.equal(hasLoginCookie(storageStateToCookies(STATE)), true);
  assert.equal(hasLoginCookie([{ name: 'wr_skey' }]), false);
});

test('accepts the raw JSON string form', () => {
  const cookies = storageStateToCookies(JSON.stringify({ cookies: [STATE.cookies[0]] }));
  assert.equal(cookies.length, 1);
});

test('normalizeElectronCookie fills the url session.cookies.set needs', () => {
  const c = normalizeElectronCookie({ name: 'wr_vid', value: '42', domain: '.weread.qq.com', path: '/', secure: true });
  assert.equal(c.url, 'https://weread.qq.com/');
  const withPath = normalizeElectronCookie({ name: 'x', value: '1', domain: 'weread.qq.com', path: '/web', secure: false });
  assert.equal(withPath.url, 'http://weread.qq.com/web');
  assert.equal(normalizeElectronCookie(null), null);
  assert.equal(normalizeElectronCookie({ value: 'no-name' }), null);
});

test('normalizeElectronCookie keeps an existing url untouched', () => {
  const c = normalizeElectronCookie({ name: 'x', value: '1', url: 'https://weread.qq.com/a', domain: '.weread.qq.com' });
  assert.equal(c.url, 'https://weread.qq.com/a');
});
