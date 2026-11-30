'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
<<<<<<< HEAD
const { execFileSync } = require('child_process');
=======
const { execFile, execFileSync } = require('child_process');
>>>>>>> e031e8635d36ff3238af5e44be958afd851eb3ca

function childEnv(base = process.env, platform = process.platform, home = os.homedir()) {
  const env = { ...base };
  for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']) delete env[key];
  env.NO_COLOR = '1';
  const windows = platform === 'win32';
  const p = windows ? path.win32 : path.posix;
  // Windows environment names are case insensitive. Node otherwise chooses one of
  // Path/PATH alphabetically and can silently discard the updated search path.
  const pathKey = Object.keys(env).find((k) => windows ? k.toUpperCase() === 'PATH' : k === 'PATH');
  const searchPath = pathKey ? env[pathKey] : windows ? '' : '/usr/bin:/bin:/usr/sbin:/sbin';
  for (const key of Object.keys(env)) if (windows && key.toUpperCase() === 'PATH') delete env[key];
  const parts = searchPath.split(p.delimiter).filter(Boolean);
  const extra = [p.join(home, '.local', 'bin'), p.join(home, '.claude', 'local'), p.join(home, '.npm-global', 'bin')];
  if (windows) {
    extra.push(p.join(home, '.codex', '.sandbox-bin'));
    if (env.APPDATA) extra.push(p.join(env.APPDATA, 'npm'));
    if (env.LOCALAPPDATA) extra.push(p.join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'));
  } else extra.push('/opt/homebrew/bin', '/usr/local/bin');
  for (const dir of extra) if (!parts.some((v) => windows ? v.toLowerCase() === dir.toLowerCase() : v === dir)) parts.push(dir);
  if (env.DUO_BIN_DIR) parts.unshift(env.DUO_BIN_DIR);
  env.PATH = parts.join(p.delimiter);
  return env;
}

// Run native executables or the npm package's JS entry point directly. Passing
// prompts through cmd.exe / shell:true would interpret quotes and shell syntax.
function cliCommand(bin, env, platform = process.platform) {
  if (platform !== 'win32') return { file: bin, args: [] };
  const entry = { claude: ['@anthropic-ai', 'claude-code', 'cli.js'], codex: ['@openai', 'codex', 'bin', 'codex.js'] }[bin];
  for (const raw of (env.PATH || '').split(';').filter(Boolean)) {
    const dir = raw.replace(/^"|"$/g, '');
    const exe = path.join(dir, bin + '.exe');
    if (isFile(exe)) return { file: exe, args: [] };
    const scripts = [path.join(dir, bin + '.js')];
    if (entry) scripts.push(path.join(dir, 'node_modules', ...entry));
    for (const script of scripts) if (isFile(script)) return { file: process.execPath, args: [script] };
  }
  const error = new Error(`Cannot find ${bin} on PATH`);
  error.code = 'ENOENT';
  throw error;
}
function isFile(file) { try { return fs.statSync(file).isFile(); } catch { return false; } }

<<<<<<< HEAD
=======
// libuv searches the child's cwd before PATH on Windows. A project may contain
// its own git.exe, so resolve Git only in fully qualified PATH directories.
function execGit(args, options, callback) {
  if (process.platform !== 'win32') return execFile('git', args, options, callback);
  const env = options.env || process.env;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  for (const raw of (env[key] || '').split(';')) {
    const dir = raw.replace(/^"|"$/g, '');
    // Accept drive-qualified paths or UNC paths with both server and share.
    if (!/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+(?:[\\/]|$))/i.test(dir)) continue;
    const file = path.win32.join(dir, 'git.exe');
    if (isFile(file)) return execFile(file, args, options, callback);
  }
  const error = Object.assign(new Error('Cannot find git.exe on an absolute PATH'), { code: 'ENOENT' });
  queueMicrotask(() => callback(error, '', ''));
}

>>>>>>> e031e8635d36ff3238af5e44be958afd851eb3ca
function powershell(script, env = {}) {
  return {
    file: 'powershell.exe',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    options: { windowsHide: true, env: { ...process.env, ...env } },
  };
}

function browserCommand(url, platform = process.platform) {
  if (platform === 'win32') return powershell('Start-Process -FilePath $env:DUO_BROWSER_URL -ErrorAction Stop', { DUO_BROWSER_URL: url });
  return { file: platform === 'darwin' ? 'open' : 'xdg-open', args: [url], options: {} };
}

function terminalCommand(project, platform = process.platform) {
  if (platform === 'darwin') return { file: 'open', args: ['-a', 'Terminal', project], options: {} };
  if (platform === 'win32') return powershell(
    "Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -WorkingDirectory $env:DUO_PROJECT -ArgumentList '-NoLogo','-NoExit' -ErrorAction Stop",
    { DUO_PROJECT: project });
  return null;
}

const MAC_PICK_SCRIPT = [
  'on run argv', 'activate', 'try', 'set d to POSIX file (item 1 of argv) as alias',
  'on error', 'set d to path to home folder', 'end try',
  'return POSIX path of (choose folder with prompt (item 2 of argv) default location d)', 'end run',
].join('\n');

function pickerCommand(project, title, platform = process.platform) {
  if (platform === 'darwin') return { file: 'osascript', args: ['-e', MAC_PICK_SCRIPT, project, title], options: {} };
  if (platform !== 'win32') return null;
  return powershell([
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    'Add-Type -AssemblyName System.Windows.Forms',
    '[System.Windows.Forms.Application]::EnableVisualStyles()',
    '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dialog.Description = $env:DUO_PICK_TITLE',
    '$dialog.SelectedPath = $env:DUO_PROJECT',
    'try { if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::WriteLine($dialog.SelectedPath) } } finally { $dialog.Dispose() }',
  ].join('\n'), { DUO_PROJECT: project, DUO_PICK_TITLE: title });
}

function killTree(proc, signal = 'SIGTERM', platform = process.platform) {
  if (!proc || !proc.pid) return;
  if (platform === 'win32') {
    if (proc.exitCode != null || proc.signalCode != null) return;
    // Synchronous also during process.on('exit'); negative process-group IDs do
    // not work on Windows. /T includes CLI tools spawned by the agent.
    try { execFileSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); }
    catch { try { proc.kill(signal); } catch { /* already finished */ } }
  } else {
    try { process.kill(-proc.pid, signal); }
    catch { try { proc.kill(signal); } catch { /* already finished */ } }
  }
}

function isInside(root, target, p = path) {
  const rel = p.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + p.sep) && !p.isAbsolute(rel));
}

function replaceFile(source, target, platform = process.platform) {
  // Windows scanners can briefly lock a file during an atomic save. Retry the
  // rename, never delete the old file or fall back to a non-atomic overwrite.
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(source, target); return; }
    catch (error) {
      if (platform !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}

<<<<<<< HEAD
module.exports = { childEnv, cliCommand, browserCommand, terminalCommand, pickerCommand, killTree, isInside, replaceFile };
=======
module.exports = { childEnv, cliCommand, execGit, browserCommand, terminalCommand, pickerCommand, killTree, isInside, replaceFile };
>>>>>>> e031e8635d36ff3238af5e44be958afd851eb3ca
