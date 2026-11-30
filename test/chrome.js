'use strict';
const fs = require('fs');
const path = require('path');

module.exports = function chromePath() {
  if (process.env.CHROME) return process.env.CHROME;
  if (process.platform === 'darwin') return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (process.platform === 'win32') {
    for (const root of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean)) {
      const file = path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe');
      if (fs.existsSync(file)) return file;
    }
  }
  return 'google-chrome';
};
