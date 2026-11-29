'use strict';
/**
 * cookies.js — convert a Playwright `context.storageState()` dump into the
 * cookie objects Electron's `session.cookies.set()` expects.
 *
 * This is the "no second QR scan" path: the existing Python exporter already
 * holds a logged-in profile, so its storage state can be imported into the
 * app's persist:weread partition once the user asks for it.
 */

const WEREAD_HOSTS = ['weread.qq.com', 'qq.com'];

const SAME_SITE = {
  strict: 'strict',
  lax: 'lax',
  none: 'no_restriction',
  no_restriction: 'no_restriction',
};

function hostOf(domain) {
  return String(domain || '').replace(/^\./, '');
}

function isWereadCookie(cookie) {
  const domain = String((cookie && cookie.domain) || '').replace(/^\./, '');
  return WEREAD_HOSTS.some((h) => domain === h || domain.endsWith('.' + h));
}

/**
 * @param {object} cookie Playwright cookie ({name, value, domain, path, expires, httpOnly, secure, sameSite})
 * @param {string} [defaultDomain]
 * @returns {object|null} Electron cookie, or null when the entry is unusable
 */
function toElectronCookie(cookie, defaultDomain = '.weread.qq.com') {
  if (!cookie || !cookie.name) return null;
  const domain = cookie.domain || defaultDomain;
  const host = hostOf(domain);
  if (!host) return null;

  const secure = cookie.secure !== false;
  const out = {
    url: (secure ? 'https://' : 'http://') + host + (cookie.path || '/'),
    name: String(cookie.name),
    value: cookie.value == null ? '' : String(cookie.value),
    domain,
    path: cookie.path || '/',
    secure,
    httpOnly: !!cookie.httpOnly,
  };
  if (typeof cookie.expires === 'number' && cookie.expires > 0) out.expirationDate = cookie.expires;
  const ss = SAME_SITE[String(cookie.sameSite || '').toLowerCase()];
  if (ss) out.sameSite = ss;
  return out;
}

/**
 * @param {object|string} state storageState JSON (or its string form)
 * @param {{domain?:string, onlyWeread?:boolean}} [opts]
 * @returns {Array<object>} Electron cookies ready for session.cookies.set()
 */
function storageStateToCookies(state, opts = {}) {
  const data = typeof state === 'string' ? JSON.parse(state) : state || {};
  const raw = Array.isArray(data.cookies) ? data.cookies : Array.isArray(data) ? data : [];
  const onlyWeread = opts.onlyWeread !== false;
  const out = [];
  const seen = new Set();
  for (const c of raw) {
    if (onlyWeread && !isWereadCookie(c)) continue;
    const cookie = toElectronCookie(c, opts.domain);
    if (!cookie) continue;
    const key = cookie.domain + '|' + cookie.path + '|' + cookie.name;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cookie);
  }
  return out;
}

/**
 * session.cookies.set() needs a `url`; cookies read back from a session often
 * only carry domain/path/secure. Fill the url in so they can be replayed.
 */
function normalizeElectronCookie(cookie, defaultDomain = '.weread.qq.com') {
  if (!cookie || !cookie.name) return null;
  const out = Object.assign({}, cookie);
  if (!out.url) {
    const host = hostOf(out.domain || defaultDomain);
    out.url = (out.secure === false ? 'http://' : 'https://') + host + (out.path || '/');
  }
  if (typeof out.value !== 'string') out.value = out.value == null ? '' : String(out.value);
  return out;
}

/** Names that must be present for a storage state to be worth importing. */
function hasLoginCookie(cookies) {
  return (cookies || []).some((c) => c.name === 'wr_vid');
}

module.exports = { storageStateToCookies, toElectronCookie, normalizeElectronCookie, isWereadCookie, hasLoginCookie, SAME_SITE };
