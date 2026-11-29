#!/usr/bin/env node
'use strict';
/**
 * login-state-cli.js — export/import the persist:weread login without the GUI.
 *
 *   ./node_modules/.bin/electron scripts/login-state-cli.js --export=/tmp/weread-login.zip
 *   ./node_modules/.bin/electron scripts/login-state-cli.js --import=/tmp/weread-login.zip
 *
 * Same code path as the 「导出登录态 / 导入登录态」 buttons, so this doubles as a
 * verification tool. The archive holds login credentials — never upload it.
 */

const fs = require('fs');
const path = require('path');
const { app, session } = require('electron');
const { applyUserData, partitionStorageDir } = require('../src/core/app-paths');
applyUserData(app);

const { packLoginState, unpackLoginState } = require('../src/core/login-state');
const { normalizeElectronCookie } = require('../src/core/cookies');

const arg = (name) => {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.split('=')[1] : null;
};

app.whenReady().then(async () => {
  const ses = session.fromPartition('persist:weread');
  const exportTo = arg('export');
  const importFrom = arg('import');

  try {
    if (exportTo) {
      const cookies = await ses.cookies.get({});
      const packed = await packLoginState({ storageDir: partitionStorageDir(app), cookies });
      fs.writeFileSync(exportTo, packed.buffer);
      console.log(
        JSON.stringify({ action: 'export', file: exportTo, bytes: packed.buffer.length, files: packed.files, cookies: packed.cookies }, null, 2)
      );
    }

    if (importFrom) {
      const unpacked = await unpackLoginState(fs.readFileSync(importFrom), partitionStorageDir(app));
      let applied = 0;
      for (const raw of unpacked.cookies) {
        const c = normalizeElectronCookie(raw);
        if (!c) continue;
        try {
          await ses.cookies.set(c);
          applied += 1;
        } catch (_) {
          /* skip invalid cookie */
        }
      }
      const [vid] = await ses.cookies.get({ name: 'wr_vid' });
      const [name] = await ses.cookies.get({ name: 'wr_name' });
      console.log(
        JSON.stringify(
          {
            action: 'import',
            file: importFrom,
            files: unpacked.files,
            cookies: unpacked.cookies.length,
            applied,
            loggedIn: !!vid,
            name: name ? decodeURIComponent(name.value) : '',
          },
          null,
          2
        )
      );
    }

    app.exit(0);
  } catch (err) {
    console.error('failed:', err.message);
    app.exit(1);
  }
});
