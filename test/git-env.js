'use strict';
// Fixtures assert exact bytes. Do not inherit the user's checkout conversion
// settings (core.autocrlf=true is common on Windows), or alter their Git config.
const index = Number(process.env.GIT_CONFIG_COUNT) || 0;
process.env['GIT_CONFIG_KEY_' + index] = 'core.autocrlf';
process.env['GIT_CONFIG_VALUE_' + index] = 'false';
process.env.GIT_CONFIG_COUNT = String(index + 1);
