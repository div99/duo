'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawn, execFileSync } = require('child_process');
<<<<<<< HEAD
const { childEnv, cliCommand, browserCommand, terminalCommand, pickerCommand, killTree, isInside } = require('../platform');
=======
const { childEnv, cliCommand, execGit, browserCommand, terminalCommand, pickerCommand, killTree, isInside } = require('../platform');
>>>>>>> e031e8635d36ff3238af5e44be958afd851eb3ca

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-platform-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

test('Windows PATH keeps drive letters, accepts Path, and strips subscription overrides', () => {
  const base = { Path: 'C:\\Tools;D:\\Other', APPDATA: 'C:\\Users\\Test\\AppData\\Roaming', ANTHROPIC_API_KEY: 'secret', CLAUDECODE: '1', DUO_BIN_DIR: 'D:\\Test CLI' };
  const env = childEnv(base, 'win32', 'C:\\Users\\Test');
  assert.equal(env.Path, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.CLAUDECODE, undefined);
  assert.deepEqual(env.PATH.split(';').slice(0, 3), ['D:\\Test CLI', 'C:\\Tools', 'D:\\Other']);
  assert.ok(env.PATH.split(';').includes('C:\\Users\\Test\\AppData\\Roaming\\npm'));
  assert.equal(base.ANTHROPIC_API_KEY, 'secret');
});

test('macOS retains PATH order, CLI commands and native desktop launchers', () => {
  const env = childEnv({ PATH: '/custom/bin:/usr/bin' }, 'darwin', '/Users/Test');
  assert.ok(env.PATH.startsWith('/custom/bin:/usr/bin:'));
  assert.ok(env.PATH.includes('/opt/homebrew/bin'));
  assert.deepEqual(cliCommand('claude', env, 'darwin'), { file: 'claude', args: [] });
  assert.deepEqual(browserCommand('http://127.0.0.1:4545', 'darwin').args, ['http://127.0.0.1:4545']);
  assert.equal(browserCommand('url', 'darwin').file, 'open');
  assert.deepEqual(terminalCommand('/Users/Test/My Project', 'darwin').args, ['-a', 'Terminal', '/Users/Test/My Project']);
  const picker = pickerCommand('/Users/Test', 'Choose a folder', 'darwin');
  assert.equal(picker.file, 'osascript');
  assert.deepEqual(picker.args.slice(-2), ['/Users/Test', 'Choose a folder']);
  assert.match(picker.args[1], /choose folder/);
});

test('Windows resolves native executables and npm entry points in PATH order', (t) => {
  const root = temporary(t);
  const npm = path.join(root, 'npm folder');
  const native = path.join(root, 'native');
  const script = path.join(npm, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.mkdirSync(native);
  fs.writeFileSync(script, '');
  fs.writeFileSync(path.join(native, 'codex.exe'), '');
  assert.deepEqual(cliCommand('codex', { PATH: npm + ';' + native }, 'win32'), { file: process.execPath, args: [script] });
  assert.deepEqual(cliCommand('codex', { PATH: native + ';' + npm }, 'win32'), { file: path.join(native, 'codex.exe'), args: [] });
  fs.writeFileSync(path.join(root, 'codex.cmd'), '@echo SHOULD NOT RUN');
  assert.throws(() => cliCommand('codex', { PATH: root }, 'win32'), { code: 'ENOENT' });
});

<<<<<<< HEAD
=======
test('Windows Git uses only absolute PATH entries in order and fails closed', async () => {
  const files = new Set(['C:\\First Git\\git.exe', 'D:\\Second\\git.exe', '\\\\server\\share\\Git\\git.exe']);
  const checked = [], calls = [];
  const sandbox = {
    module: { exports: {} }, Buffer, queueMicrotask,
    process: { platform: 'win32', env: {} },
    require: (name) => name === 'fs' ? { statSync(file) { checked.push(file); return { isFile: () => files.has(file) }; } }
      : name === 'child_process' ? { execFile: (...args) => calls.push(args) } : require(name),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'platform.js'), 'utf8'), sandbox);
  const run = sandbox.module.exports.execGit;
  const args = ['--literal-pathspecs', 'status'];
  const options = { cwd: 'C:\\Untrusted', env: { Path: ';.;relative;C:tools;\\tools;\\\\server;"C:\\First Git";D:\\Second' }, windowsHide: true };
  const callback = () => {};
  run(args, options, callback);
  assert.deepEqual(checked, ['C:\\First Git\\git.exe']);
  assert.equal(calls[0][0], 'C:\\First Git\\git.exe');
  assert.equal(calls[0][1], args);
  assert.equal(calls[0][2], options);
  assert.equal(calls[0][3], callback);
  files.delete('C:\\First Git\\git.exe');
  run(args, options, callback);
  assert.equal(calls[1][0], 'D:\\Second\\git.exe');
  run(args, { env: { PATH: '\\\\server\\share\\Git' } }, callback);
  assert.equal(calls[2][0], '\\\\server\\share\\Git\\git.exe');
  for (const env of [{}, { PATH: ';.;relative;C:tools;\\tools' }, { PATH: 'C:\\Missing' }]) {
    const result = await new Promise((resolve) => run(args, { env }, (error, out, err) => resolve({ error, out, err })));
    assert.equal(result.error.code, 'ENOENT');
    assert.equal(result.out, '');
    assert.equal(result.err, '');
  }
  assert.equal(calls.length, 3, 'missing Git must never fall back to a bare command');
});

test('Windows Git ignores a project-local executable, even when Git is missing from PATH', { skip: process.platform !== 'win32' }, async (t) => {
  const root = temporary(t);
  fs.copyFileSync(process.execPath, path.join(root, 'git.exe'));
  const run = (env) => new Promise((resolve, reject) => execGit(['--version'], { cwd: root, env, windowsHide: true, timeout: 5000 },
    (error, out) => error ? reject(error) : resolve(out.trim())));
  assert.match(await run(childEnv()), /^git version /);
  await assert.rejects(run({ ...childEnv(), PATH: '.;relative' }), { code: 'ENOENT' });
});

>>>>>>> e031e8635d36ff3238af5e44be958afd851eb3ca
test('npm CLI receives Unicode, multiline prompts and shell metacharacters literally', (t) => {
  const root = temporary(t);
  const script = path.join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2)))');
  const command = cliCommand('claude', { PATH: root }, 'win32');
  const args = ['-p', 'Slovenčina "quotes"\n& echo hacked | < > ^ %PATH% !value! $(echo nope) `test`', 'C:\\My Project\\'];
  assert.deepEqual(JSON.parse(execFileSync(command.file, [...command.args, ...args], { encoding: 'utf8' })), args);
});

test('Windows desktop commands keep paths outside PowerShell source', () => {
  const project = 'C:\\Lukáš\\a & b $(exit)';
  for (const command of [terminalCommand(project, 'win32'), pickerCommand(project, 'Vyber priečinok', 'win32'), browserCommand('http://127.0.0.1:4545', 'win32')]) {
    assert.equal(command.file, 'powershell.exe');
    assert.equal(command.options.windowsHide, true);
    const script = Buffer.from(command.args.at(-1), 'base64').toString('utf16le');
    assert.ok(!script.includes(project));
    assert.equal(command.options.shell, undefined);
  }
  assert.equal(pickerCommand(project, 'Title', 'win32').options.env.DUO_PROJECT, project);
});

test('Windows PowerShell desktop scripts parse and preserve project paths', { skip: process.platform !== 'win32' }, () => {
  const project = "C:\\Lukáš\\a & b ' $(exit)";
  const terminal = terminalCommand(project);
  const script = Buffer.from(terminal.args.at(-1), 'base64').toString('utf16le');
  const stub = "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)\nfunction Start-Process { param($FilePath, $WorkingDirectory, $ArgumentList, $ErrorAction) [Console]::WriteLine($WorkingDirectory) }\n";
  const args = [...terminal.args.slice(0, -1), Buffer.from(stub + script, 'utf16le').toString('base64')];
  assert.equal(execFileSync(terminal.file, args, { ...terminal.options, encoding: 'utf8' }).trim(), project);
  for (const command of [pickerCommand(project, 'Vyber priečinok'), browserCommand('http://127.0.0.1:4545')]) {
    const source = Buffer.from(command.args.at(-1), 'base64').toString('utf16le');
    const parser = '$tokens = $null; $errors = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($env:DUO_SCRIPT, [ref]$tokens, [ref]$errors); if ($errors.Count) { throw ($errors | Out-String) }';
    execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(parser, 'utf16le').toString('base64')], { windowsHide: true, env: { ...process.env, DUO_SCRIPT: source } });
  }
  // Exercise WinForms construction/output without displaying a modal dialog.
  const picker = pickerCommand(os.tmpdir(), 'Vyber priečinok');
  const pickerScript = Buffer.from(picker.args.at(-1), 'base64').toString('utf16le').replace('$dialog.ShowDialog()', '[System.Windows.Forms.DialogResult]::OK');
  const pickerArgs = [...picker.args.slice(0, -1), Buffer.from(pickerScript, 'utf16le').toString('base64')];
  assert.equal(execFileSync(picker.file, pickerArgs, { ...picker.options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(), os.tmpdir());
});

test('Path containment supports drive roots, case differences and UNC shares', () => {
  for (const [root, file, allowed] of [
    ['C:\\', 'C:\\project\\file.txt', true],
    ['C:\\Work', 'c:\\work\\file.txt', true],
    ['C:\\Work', 'C:\\Work-other\\file.txt', false],
    ['C:\\Work', 'D:\\Work\\file.txt', false],
    ['C:\\Work', 'C:\\Work\\..\\outside', false],
    ['\\\\server\\share\\', '\\\\server\\share\\folder', true],
    ['\\\\server\\share', '\\\\server\\other\\folder', false],
  ]) assert.equal(isInside(root, file, path.win32), allowed, file);
  assert.equal(isInside('/', '/tmp/file', path.posix), true);
  assert.equal(isInside('/tmp/project', '/tmp/project-other', path.posix), false);
});

test('macOS stop signals the detached process group', () => {
  const signals = [];
  const sandbox = { module: { exports: {} }, require, Buffer, process: { ...process, kill: (...args) => signals.push(args) } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'platform.js'), 'utf8'), sandbox);
  sandbox.module.exports.killTree({ pid: 123, exitCode: null, signalCode: null }, 'SIGTERM', 'darwin');
  assert.deepEqual(signals, [[-123, 'SIGTERM']]);
});

test('Atomic saves retry temporary Windows locks but propagate permanent failures', () => {
  let attempts = 0, failures = 2;
  const waits = [];
  const sandbox = {
    module: { exports: {} }, Buffer, process,
    Atomics: { wait: (...args) => waits.push(args[3]) },
    require: (name) => name === 'fs' ? { renameSync() { if (++attempts <= failures) throw Object.assign(new Error('locked'), { code: 'EPERM' }); } } : require(name),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'platform.js'), 'utf8'), sandbox);
  sandbox.module.exports.replaceFile('temp', 'saved', 'win32');
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [20, 40]);
  attempts = 0; failures = 99;
  assert.throws(() => sandbox.module.exports.replaceFile('temp', 'saved', 'win32'), { code: 'EPERM' });
  assert.equal(attempts, 6);
  attempts = 0;
  assert.throws(() => sandbox.module.exports.replaceFile('temp', 'saved', 'darwin'), { code: 'EPERM' });
  assert.equal(attempts, 1);
});

test('Windows stop kills an agent and its child process', { skip: process.platform !== 'win32', timeout: 15000 }, async (t) => {
  const root = temporary(t);
  const record = path.join(root, 'child.pid');
  const code = "const {spawn}=require('child_process'); const p=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); require('fs').writeFileSync(process.argv[1],String(p.pid)); setInterval(()=>{},1000)";
  const parent = spawn(process.execPath, ['-e', code, record], { windowsHide: true, stdio: 'ignore' });
  t.after(() => killTree(parent));
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(record) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  const childPid = Number(fs.readFileSync(record, 'utf8'));
  killTree(parent);
  assert.throws(() => process.kill(childPid, 0));
  assert.throws(() => process.kill(parent.pid, 0));
});
