'use strict';
/**
 * app-paths.js — one deterministic userData location for the app *and* every
 * maintenance script (cookie import, probes).
 *
 * Without this, `electron .` (package name from package.json) and
 * `electron scripts/foo.js` (name "Electron") resolve different userData dirs,
 * so a cookie import in one process would be invisible to the other.
 */

const path = require('path');

const APP_DIR_NAME = 'weread-desktop';

/** Call before `app.whenReady()` and before any session is touched. */
function applyUserData(app) {
  app.setName('微信读书导出');
  app.setPath('userData', path.join(app.getPath('appData'), APP_DIR_NAME));
  return app.getPath('userData');
}

function partitionStorageDir(app) {
  return path.join(app.getPath('userData'), 'Partitions', 'weread');
}

module.exports = { applyUserData, partitionStorageDir, APP_DIR_NAME };
