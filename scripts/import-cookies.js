#!/usr/bin/env node
'use strict';
/**
 * import-cookies.js — push a Playwright storageState dump into persist:weread.
 *
 *   ./node_modules/.bin/electron scripts/import-cookies.js \
 *       [--from=~/.weread-assets/storage-state.json]
 *
 * Useful when the Python exporter is already logged in: no second QR scan.
 * Prints the resulting login state and exits non-zero when still logged out.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, session } = require('electron');
const { applyUserData } = require('../src/core/app-paths');
applyUserData(app);
const { storageStateToCookies } = require('../src/core/cookies');

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.split('=')[1] : fallback;
};
const FILE = arg('from', path.join(os.homedir(), '.weread-assets', 'storage-state.json'));

app.whenReady().then(async () => {
  const ses = session.fromPartition('persist:weread');
  try {
    const state = JSON.parse(fs.readFileSync(FILE.replace(/^~/, os.homedir()), 'utf8'));
    const cookies = storageStateToCookies(state);
    let ok = 0;
    for (const c of cookies) {
      try {
        await ses.cookies.set(c);
        ok += 1;
      } catch (err) {
        console.log('  ✖ ' + c.name + ': ' + err.message);
      }
    }
    const [vid] = await ses.cookies.get({ name: 'wr_vid' });
    const [name] = await ses.cookies.get({ name: 'wr_name' });
    console.log(`imported ${ok}/${cookies.length} cookies from ${FILE}`);
    console.log('loggedIn:', !!vid, vid ? '(wr_vid ' + vid.value.slice(0, 6) + '…)' : '');
    if (name) console.log('wr_name:', decodeURIComponent(name.value));
    app.exit(vid ? 0 : 1);
  } catch (err) {
    console.error('import failed:', err.message);
    app.exit(2);
  }
});
