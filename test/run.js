'use strict';
require('./git-env');
// DUO tests with stand-in CLIs (test/bin). Run: node test/run.js
// They do not use the real claude or codex and change no real project.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// Tests run on another port than the app, so they never connect to a running DUO.
const PORT = Number(process.env.DUO_TEST_PORT) || 4599;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-test-'));
// The temporary folder is always removed at the end (also on error).
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* stays in the temporary files */ } });
const HOME_DIR = path.join(TMP, 'duo-home');
const PROJ = path.join(TMP, 'project');
const LOG = path.join(TMP, 'calls.jsonl');
const CTRL = path.join(TMP, 'ctrl.json');

fs.mkdirSync(PROJ);
fs.writeFileSync(path.join(PROJ, 'README.md'), '# test\n');
execFileSync('git', ['init', '-q'], { cwd: PROJ });
execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'], { cwd: PROJ });
execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: PROJ });

const results = [];
let server = null;

const ctrl = (o) => fs.writeFileSync(CTRL, JSON.stringify(o));
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer(extra = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, DUO_HOME: HOME_DIR, DUO_PORT: String(PORT), DUO_NO_OPEN: '1', DUO_NO_ICONS: '1', DUO_BIN_DIR: path.join(__dirname, 'bin'), DUO_FAKE_LOG: LOG, DUO_FAKE_CTRL: CTRL, CODEX_HOME: path.join(TMP, 'codex'), ...extra };
    const p = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let out = '';
    const t = setTimeout(() => reject(new Error('server did not start: ' + out)), 5000);
    p.stdout.on('data', (d) => { out += d; if (/already running/.test(out)) { clearTimeout(t); reject(new Error('port ' + PORT + ' is in use')); } else if (/running at/.test(out)) { clearTimeout(t); resolve(p); } });
    p.stderr.on('data', (d) => { out += d; process.stderr.write('[server] ' + d); });
    p.on('exit', (c) => { clearTimeout(t); if (!/running at/.test(out)) reject(new Error('server exited ' + c + ': ' + out)); });
  });
}
function stopServer(p) {
  return new Promise((r) => { if (!p || p.exitCode !== null || p.signalCode !== null) return r(); p.once('exit', r); p.send('shutdown'); });
}

function req(method, p, body, headers = {}, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host, port: PORT, method, path: p, headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch { /* not JSON */ } resolve({ status: res.statusCode, json: j, text: d }); });
    });
    r.on('error', reject);
    r.setTimeout(10000, () => r.destroy(new Error('timeout')));
    if (data) r.write(data);
    r.end();
  });
}
const state = async () => (await req('GET', '/api/state')).json;
const readJson = (...p) => JSON.parse(fs.readFileSync(path.join(HOME_DIR, ...p), 'utf8'));
const post = (p, body = {}) => req('POST', p, body);
const msg = (text, to) => req('POST', '/api/message', { text, to });
const decide = (body) => req('POST', '/api/decision', body);

async function waitFor(fn, ms = 10000, what = 'podmienka') {
  const end = Date.now() + ms;
  let s;
  while (Date.now() < end) {
    s = await state();
    const v = fn(s);
    if (v) return v;
    await sleep(40);
  }
  const tail = (s && s.messages || []).slice(-6).map((m) => `${m.kind}${m.agent ? ':' + m.agent : ''}${m.role ? ':' + m.role : ''}${m.ctype ? ':' + m.ctype : ''}${m.status ? '[' + m.status + ']' : ''}${m.text ? ' ' + String(m.text).slice(0, 50).replace(/\n/g, ' ') : ''}${m.err ? ' ERR ' + m.err.slice(0, 120) : ''}`);
  throw new Error('timed out: ' + what + '\n        wf=' + JSON.stringify(s && s.wf) + ' busy=' + JSON.stringify(s && s.busy) + '\n        ' + tail.join('\n        '));
}
const idle = (s) => !s.busy.cl && !s.busy.cx && !s.messages.some((m) => m.kind === 'agent' && m.status === 'running');
const since = (s, n) => s.messages.slice(n);
const sysTexts = (ms) => ms.filter((m) => m.kind === 'sys').map((m) => m.key);
const lastCard = (s, ctype) => [...s.messages].reverse().find((m) => m.kind === 'card' && m.ctype === ctype && (!m.picked || m.ctype === 'summary'));

function assert(c, m) { if (!c) throw new Error(m); }
function eq(a, b, m) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

async function test(name, fn) {
  try { await fn(); results.push([true, name]); console.log('  ✓ ' + name); }
  catch (e) { results.push([false, name, e.message]); console.log('  ✗ ' + name + '\n      ' + e.message); }
}

// Changing the project there and back opens a new empty chat without a workflow and sessions.
async function reset() {
  const p2 = path.join(TMP, 'project2');
  fs.mkdirSync(p2, { recursive: true });
  assert((await req('POST', '/api/project', { path: p2 })).status === 200, 'project 2');
  assert((await state()).wf.active === false, 'workflow reset');
  await setProject();
}

// Clicks the review button under the last answer of the other agent.
async function reviewBy(r) {
  const a = r === 'cx' ? 'cl' : 'cx';
  const s = await state();
  const m = [...s.messages].reverse().find((x) => x.kind === 'agent' && x.agent === a && x.role === '' && x.status === 'done');
  assert(m, 'missing answer to review');
  const res = await req('POST', '/api/review', { id: m.id });
  assert(res.status === 200, 'review: ' + res.text);
}

async function setProject() {
  const r = await req('POST', '/api/project', { path: PROJ });
  assert(r.status === 200, 'project: ' + r.text);
}

(async () => {
  console.log('DUO tests (temporary folder ' + TMP + ')\n');
  ctrl({ scenario: 'agree' });
  server = await startServer();

  await test('1. Server listens only on 127.0.0.1 (test on port ' + PORT + ', default 4545)', async () => {
    const lsof = process.platform === 'win32'
      ? execFileSync('netstat', ['-ano']).toString().split('\n').filter((line) => new RegExp('\\s' + server.pid + '\\s*$').test(line) && line.includes('LISTENING')).join('\n').replace(/\s+0\.0\.0\.0:0/g, '')
      : execFileSync('lsof', ['-nP', '-a', '-p', String(server.pid), '-iTCP', '-sTCP:LISTEN']).toString();
    assert(lsof.includes('127.0.0.1:' + PORT), 'lsof: ' + lsof);
    assert(!/\*:\d+|0\.0\.0\.0|\[::\]/.test(lsof), 'also listens on other addresses: ' + lsof);
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (lan) {
      const err = await req('GET', '/api/state', null, {}, lan.address).then(() => null, (e) => e);
      assert(err && err.code === 'ECONNREFUSED', 'reachable through ' + lan.address);
    }
  });

  await test('2. Origin http://example.com → 403 (also a wrong Host)', async () => {
    eq((await req('GET', '/api/state', null, { Origin: 'http://example.com' })).status, 403, 'GET');
    eq((await req('POST', '/api/message', { text: 'x', to: ['cl'] }, { Origin: 'http://example.com' })).status, 403, 'POST');
    eq((await req('GET', '/api/state', null, { Host: 'evil.example:' + PORT })).status, 403, 'Host');
    eq((await req('GET', '/api/state', null, { Origin: `http://localhost:${PORT}` })).status, 200, 'allowed origin');
    eq((await req('GET', '/api/state', null, { Origin: `http://127.0.0.1:${PORT}` })).status, 200, 'allowed origin');
  });

  await test('3. Stand-in CLIs are used (health)', async () => {
    const h = (await req('GET', '/api/health')).json;
    eq(h.claude, { ok: true, version: '9.9.1' }, 'claude');
    eq(h.codex, { ok: true, version: '0.99.0' }, 'codex');
    await setProject();
  });

  let n0 = 0;
  await test('5. Whole workflow with agreement → decision → implementation → review → question → done', async () => {
    ctrl({ scenario: 'agree' });
    await msg('Chcem export do CSV.', ['cl']);
    let s = await waitFor((s) => idle(s) && s.messages.some((m) => m.kind === 'agent' && m.status === 'done') && s, 8000, 'proposal');
    eq(s.wf.active, false, 'the first message is a conversation without steps');
    eq(s.messages.find((m) => m.kind === 'agent').role, '', 'no role');
    await reviewBy('cx');
    s = await waitFor((s) => lastCard(s, 'decision') && s, 8000, 'decision card');
    eq(s.wf.step, 3, 'step Implementation');
    const review = s.messages.find((m) => m.role === 'reviewer');
    eq(review.agent, 'cx', 'the reviewer is Codex');
    eq(review.data.items.map((i) => i.chip), ['ok'], 'review chips');
    assert(!sysTexts(s.messages).includes('discStart'), 'no discussion on agreement');
    const card = lastCard(s, 'decision');
    eq(card.options.map((o) => o.v), ['cl', 'cx'], 'buttons');
    eq((await decide({ id: card.id, value: 'cl' })).status, 200, 'decision');
    eq((await decide({ id: card.id, value: 'cx' })).status, 409, 'a second click is refused');
    s = await waitFor((s) => lastCard(s, 'question') && idle(s) && s, 8000, 'question');
    const roles = s.messages.filter((m) => m.kind === 'agent').map((m) => `${m.agent}:${m.role}`);
    eq(roles, ['cl:author', 'cx:reviewer', 'cl:implementing', 'cx:codeReviewer', 'cl:triaging'], 'order of roles');
    const impl = s.messages.find((m) => m.role === 'implementing');
    eq(impl.diff, [{ path: 'impl.txt', add: 2, del: 0, isNew: true }], 'summary of changes');
    const sy = sysTexts(s.messages);
    assert(s.messages.some((m) => m.key === 'permission' && m.params.a === 'cl'), 'permission pill');
    assert(s.messages.some((m) => m.key === 'toReviewer' && m.params.a === 'cx'), 'code reviewer pill');
    eq(s.wf.step, 5, 'step Fixes');
    n0 = s.messages.length;
  });

  await test('8. Code review: fix / skip / ask triage and a question to the user', async () => {
    let s = await state();
    const cr = s.messages.find((m) => m.role === 'codeReviewer');
    eq(cr.data.items.map((i) => i.chip), ['sev:high', 'sev:low', 'sev:medium'], 'severity');
    eq(cr.data.items[0].text, 'impl.txt:1 – Chýba escapovanie.', 'finding detail');
    const tr = s.messages.find((m) => m.role === 'triaging');
    eq(tr.data.items.map((i) => i.chip), ['tri:fix', 'tri:skip', 'tri:ask'], 'triage chips');
    const q = lastCard(s, 'question');
    eq(q.question, 'Má mať export limit?', 'question');
    eq(q.options.map((o) => o.label), ['Bez limitu', 'Limit 10 000'], 'options');
    eq((await decide({ id: q.id, value: '0' })).status, 200, 'answer');
    s = await waitFor((s) => s.wf.done && idle(s) && s, 8000, 'done');
    const fix = s.messages.find((m) => m.role === 'fixing');
    assert(fix && fix.agent === 'cl', 'Claude fixes');
    const fixCall = calls().filter((c) => c.role === 'fix').pop();
    assert(fixCall.prompt.includes('F1') && fixCall.prompt.includes('Bez limitu') && !/- F2:/.test(fixCall.prompt), 'fix prompt');
    eq(sysTexts(s.messages).pop(), 'done', 'last pill');
    eq([s.wf.active, s.wf.step, s.wf.done], [true, 6, true], 'all steps done');
  });

  await test('7. Only the implementer may write (acceptEdits / workspace-write)', async () => {
    const cs = calls();
    assert(cs.length >= 6, 'too few calls');
    for (const c of cs) {
      const shouldWrite = c.role === 'implement' || c.role === 'fix';
      eq(c.write, shouldWrite, `${c.tool} ${c.role} write`);
      if (c.tool === 'claude') {
        assert(c.args.includes('-p') && c.args.includes('stream-json') && c.args.includes('--verbose'), 'claude flags');
        if (!shouldWrite) assert(c.args.some((a) => a.startsWith('--disallowedTools=') && a.includes('Edit') && a.includes('--output')), 'claude without Edit');
        eq(c.args[c.args.indexOf('--permission-mode') + 1], shouldWrite ? 'acceptEdits' : 'dontAsk', 'permission mode');
      } else {
        eq(c.args.slice(0, 5), ['exec', '--json', '--skip-git-repo-check', '--sandbox', shouldWrite ? 'workspace-write' : 'read-only'], 'codex flags');
        assert(!c.args.includes('--full-auto'), 'no --full-auto');
        if (c.sid) eq(c.args.indexOf('resume'), 5, 'resume comes after the flags');
      }
      eq(c.cwd, fs.realpathSync(PROJ), 'cwd is the project');
    }
  });

  await test('4. Conversion of claude and codex events', async () => {
    const s = await state();
    const author = s.messages.find((m) => m.role === 'author');
    eq(author.acts, ['read src/app.js', 'grep "export"'], 'claude tool_use → activity');
    assert(author.text.startsWith('## Návrh: export do CSV'), 'claude text');
    const cr = s.messages.find((m) => m.role === 'codeReviewer');
    eq(cr.acts, ['$ git status', '$ git diff'], 'codex command_execution → activity');
    assert(!cr.text.includes('```duo'), 'the duo block is not shown');
    eq(cr.text, 'Našiel som 3 veci:', 'codex agent_message → text');
    assert(!s.messages.some((m) => m.err), 'the item.type=error warning is not an error');
    const saved = readJson('chats', readJson('state.json').current + '.json');
    assert(saved.sessions.cl && saved.sessions.cx, 'session ID saved');
    const cs = calls();
    const cx = cs.filter((c) => c.tool === 'codex');
    assert(cx.length > 1 && cx.slice(1).every((c) => c.sid === saved.sessions.cx), 'codex continues the session (thread_id)');
    const cl = cs.filter((c) => c.tool === 'claude');
    assert(cl.length > 1 && cl.slice(1).every((c) => c.sid === saved.sessions.cl), 'claude --resume session_id');
    const { claudeActivity, commandActivity } = require('../server.js');
    eq(claudeActivity('Edit', { file_path: '/x/a.js' }).label, 'editing', 'Edit');
    eq(claudeActivity('Write', { file_path: '/x/a.js' }).label, 'creating', 'Write');
    eq(commandActivity("/bin/zsh -lc 'npm test'"), { label: 'testing', detail: '$ npm test' }, 'test');
    eq(commandActivity("/bin/bash -lc 'rg foo src'").label, 'searching', 'rg');
    eq(commandActivity("/bin/zsh -lc 'cat README.md math.js math.test.js package.json'").label, 'reading', 'cat with test in the file name');
    eq(commandActivity('ls -la && git ls-files | head -50').label, 'searching', 'ls');
    eq(commandActivity('node --test').label, 'testing', 'node --test');
    eq(commandActivity('cd app && npm run test').label, 'testing', 'npm run test');
    eq(commandActivity('node scripts/test-data.js').label, 'running', 'script with test in the name');
  });

  await test('Markdown text is passed unchanged (the UI escapes HTML)', async () => {
    const s = await state();
    assert(s.messages.find((m) => m.role === 'author').text.includes('<b>x</b>'), 'raw text');
  });

  await test('5a. A discussion ends with the result: no implementer, no changes', async () => {
    for (const [scenario, how, card] of [['converge', 'agreed', false], ['stuck', 'disputed', true]]) {
      ctrl({ scenario, kind: 'discussion' });
      await reset();
      const start = (await state()).messages.length;
      await msg('Je lepšie REST alebo GraphQL?', ['cl']);
      await waitFor((s) => idle(s) && !s.wf.active && since(s, start).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'answer');
      await reviewBy('cx');
      const s = await waitFor((s) => since(s, start).some((m) => m.key === 'discussionDone') && idle(s) && s, 12000, 'discussion end');
      const ms = since(s, start);
      assert(!ms.some((m) => m.kind === 'card' && m.ctype === 'decision'), 'no implementer choice');
      eq(ms.some((m) => m.kind === 'card' && m.ctype === 'summary' && m.readonly), card, 'positions card only when disputed');
      eq(ms.find((m) => m.key === 'discussionDone').params, { how }, 'result');
      eq(s.wf.active, false, 'workflow closed');
    }
    ctrl({ scenario: 'agree', kind: undefined });
  });

  await test('5b. Discussion with agreement after 1 round', async () => {
    ctrl({ scenario: 'converge' });
    await reset();
    const start = (await state()).messages.length;
    await msg('Nová funkcia.', ['cl']);
    await waitFor((s) => idle(s) && !s.wf.active && since(s, start).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'proposal');
    await reviewBy('cx');
    const s = await waitFor((s) => lastCard(s, 'decision') && s, 8000, 'card');
    const ms = since(s, start);
    const sy = sysTexts(ms);
    eq(sy, ['reviewStart', 'discStart', 'agreeAfter'], 'pills');
    eq(ms.filter((m) => m.kind === 'sys').map((m) => m.params), [{ r: 'cx', a: 'cl' }, { n: 2, r: 1, max: 3 }, { r: 1 }], 'pill parameters');
    const d = ms.filter((m) => m.role === 'discussion');
    eq(d.map((m) => m.agent), ['cl', 'cx'], 'author first, then reviewer');
    eq(d[0].data.items.map((i) => i.id + ':' + i.chip), ['P1:ok', 'P2:no'], 'round 1 Claude');
    eq(d[1].data.items.map((i) => i.id + ':' + i.chip), ['P2:ok'], 'Codex gets only the open point');
    assert(d.every((m) => m.data.items.every((i) => i.prev === undefined)), 'the other position is not repeated');
    eq(d.map((m) => m.text), ['', ''], 'only the table, no repeated text');
    assert(calls().filter((c) => c.role === 'discuss').pop().prompt.includes('najviac 2 vety'), 'the prompt asks for brevity');
    assert(calls().filter((c) => c.role === 'review').pop().prompt.includes('najviac 2 vety'), 'the review is brief too');
    assert(calls().filter((c) => c.role === 'discuss').pop().prompt.includes('- P2 „Formát CSV“'), 'the prompt has only the disputed point');
  });

  await test('A message to the other agent is only a conversation; the button starts a review', async () => {
    ctrl({ scenario: 'agree' });
    await reset();
    const start = (await state()).messages.length;
    const before = calls().length;
    await msg('Úloha.', ['cl']);
    await waitFor((s) => idle(s) && since(s, start).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'answer');
    await msg('Čo si o tom myslíš?', ['cx']);
    let s = await waitFor((s) => idle(s) && since(s, start).filter((m) => m.kind === 'agent' && m.status === 'done').length === 2 && s, 8000, 'Codex answer');
    eq(calls().slice(before).filter((c) => c.role === 'review').length, 0, 'no hidden review');
    eq(s.wf.active, false, 'no steps');
    const autor = since(s, start).find((m) => m.agent === 'cl');
    await reviewBy('cx');
    s = await waitFor((s) => since(s, start).some((m) => m.ctype === 'decision') && idle(s) && s, 8000, 'review');
    const rv = calls().slice(before).filter((c) => c.role === 'review');
    assert(rv.length === 1 && rv[0].tool === 'codex', 'review after the click');
    eq((await req('POST', '/api/review', { id: autor.id })).status, 409, 'an answer with the Author role cannot be reviewed again');
  });

  await test('Task for both → both answer → a message to one = review of the other answer', async () => {
    ctrl({ scenario: 'agree' });
    await reset();
    const start = (await state()).messages.length;
    const before = calls().length;
    await msg('Navrhnite export do CSV.', ['cl', 'cx']);
    let s = await waitFor((s) => idle(s) && since(s, start).filter((m) => m.kind === 'agent' && m.status === 'done').length === 2 && s, 8000, 'two answers');
    eq(s.wf.active, false, 'no steps yet');
    const auth = calls().slice(before).filter((c) => c.role === 'author');
    eq(auth.map((c) => c.tool).sort(), ['claude', 'codex'], 'both got the task');
    assert(auth.every((c) => c.prompt.includes('Rovnakú správu dostal aj druhý agent')), 'they know about each other');
    await reviewBy('cx');
    s = await waitFor((s) => since(s, start).some((m) => m.ctype === 'decision') && idle(s) && s, 8000, 'decision card');
    const rv = calls().slice(before).filter((c) => c.role === 'review');
    eq(rv.map((c) => c.tool), ['codex'], 'the recipient of the message reviews');
    assert(rv[0].prompt.includes('Agent Claude napísal') && rv[0].prompt.includes('Autor: claude') && !rv[0].prompt.includes('Autor: codex'), 'reviews the answer of the other agent');
    assert(rv[0].prompt.includes('aj vlastný návrh'), 'mentions its own proposal');
    const roles = since(s, start).filter((m) => m.kind === 'agent').map((m) => `${m.agent}:${m.role}`);
    eq(roles.sort(), ['cl:author', 'cx:', 'cx:reviewer'], 'roles');
    eq(s.wf.step, 3, 'step Implementation');
  });

  await test('Task for both → message to Claude = Claude reviews Codex', async () => {
    ctrl({ scenario: 'agree' });
    await reset();
    const start = (await state()).messages.length;
    const before = calls().length;
    await msg('Úloha pre oboch.', ['cl', 'cx']);
    await waitFor((s) => idle(s) && since(s, start).filter((m) => m.kind === 'agent' && m.status === 'done').length === 2, 8000, 'answers');
    await reviewBy('cl');
    const s = await waitFor((s) => since(s, start).some((m) => m.ctype === 'decision') && idle(s) && s, 8000, 'card');
    const rv = calls().slice(before).filter((c) => c.role === 'review');
    assert(rv.length === 1 && rv[0].tool === 'claude' && rv[0].prompt.includes('Agent Codex napísal'), 'Claude reviews Codex');
    eq(since(s, start).filter((m) => m.role === 'author').map((m) => m.agent), ['cx'], 'the author is Codex');
  });

  await test('Task for both, one fails → continues with the answer of the other', async () => {
    ctrl({ scenario: 'cxfail' });
    await reset();
    const start = (await state()).messages.length;
    const before = calls().length;
    await msg('Úloha pre oboch.', ['cl', 'cx']);
    await waitFor((s) => idle(s) && since(s, start).filter((m) => m.kind === 'agent' && m.status !== 'running').length === 2, 8000, 'answers');
    ctrl({ scenario: 'agree' });
    await reviewBy('cx');
    const s = await waitFor((s) => since(s, start).some((m) => m.ctype === 'decision') && idle(s) && s, 8000, 'card');
    const rv = calls().slice(before).filter((c) => c.role === 'review');
    assert(rv.length === 1 && rv[0].tool === 'codex' && rv[0].prompt.includes('Agent Claude napísal') && !rv[0].prompt.includes('aj vlastný návrh'), 'Codex reviews Claude\'s proposal as with a task for one');
    assert(since(s, start).some((m) => m.agent === 'cx' && m.errKey === 'exitCode'), 'the Codex error is shown');
  });

  await test('6. Discussion without agreement: stop after 3 rounds and a summary', async () => {
    await reset();
    ctrl({ scenario: 'stuck' });
    const st2 = (await state()).messages.length;
    await msg('Ďalšia funkcia.', ['cl']);
    await waitFor((s) => idle(s) && !s.wf.active && since(s, st2).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'proposal');
    await reviewBy('cx');
    let s = await waitFor((s) => lastCard(s, 'summary') && idle(s) && s, 12000, 'summary');
    const ms = since(s, st2);
    eq(ms.filter((m) => m.role === 'discussion').length, 6, 'number of discussion messages (3 rounds × 2)');
    eq(sysTexts(ms), ['reviewStart', 'discStart', 'round', 'round'], 'round pills');
    const sum = lastCard(s, 'summary');
    eq(sum.n, 2, 'number of open points');
    eq(sum.rows.map((r) => [r.id, r.cl, r.cx]), [['P1', 'claude trvá na svojom (P1).', 'codex trvá na svojom (P1).'], ['P2', 'claude trvá na svojom (P2).', 'codex trvá na svojom (P2).']], 'positions');
    eq(sum.rows.map((r) => [r.clWhy, r.cxWhy]), [['claude má dôvod (P1).', 'codex má dôvod (P1).'], ['claude má dôvod (P2).', 'codex má dôvod (P2).']], 'reasons of both agents');
    // Each agent sees the other's reason; the first one the reason from the review.
    const disc = calls().filter((c) => c.role === 'discuss').slice(-6);
    assert(disc[0].tool === 'claude' && disc[0].prompt.includes('Treba streamovať. (dôvod: Inak dôjde pamäť.)'), 'reason from the review in the discussion: ' + disc[0].prompt);
    assert(disc[1].tool === 'codex' && disc[1].prompt.includes('claude trvá na svojom (P1). (dôvod: claude má dôvod (P1).)'), 'reason of the other agent in the discussion');
    assert(disc[0].prompt.includes('"reason"'), 'the prompt asks for a reason');
    eq(s.wf.step, 2, 'step Discussion');
    // Points and the implementer are decided at once; an incomplete or invalid choice changes nothing.
    const bad = [
      { id: sum.id, value: 'cx', rows: [{ row: 'P1', value: 'cl' }] },
      { id: sum.id, value: 'cx', rows: [{ row: 'P1', value: 'cl' }, { row: 'P2', value: 'own', text: '  ' }] },
      { id: sum.id, value: 'cx', rows: [{ row: 'P1', value: 'cl' }, { row: 'P2', value: 'nikto' }] },
      { id: sum.id, value: 'cx', rows: [{ row: 'P1', value: 'cl' }, { row: 'P2', value: 'own', text: { a: 1 } }] },
      { id: sum.id, value: 'nikto', rows: [{ row: 'P1', value: 'cl' }, { row: 'P2', value: 'cx' }] },
    ];
    eq(await Promise.all(bad.map(async (b) => { const r = await decide(b); return [r.status, r.json.error]; })), [[409, 'decideAll'], [409, 'decideAll'], [409, 'decideAll'], [409, 'decideAll'], [409, 'invalidChoice']], 'refused');
    const old = await decide({ id: sum.id, row: 'P1', value: 'cl' });
    eq([old.status, old.json.error], [409, 'Stránka je zo staršej verzie DUO. Obnov ju.'], 'a page from before the update is asked to reload');
    s = await state();
    eq([lastCard(s, 'summary').rows.map((r) => r.picked), lastCard(s, 'summary').implementer, s.wf.step], [[null, null], undefined, 2], 'nothing decided yet');
    ctrl({ scenario: 'agree' });
    eq((await decide({ id: sum.id, value: 'cx', rows: [{ row: 'P1', value: 'cl' }, { row: 'P2', value: 'own', text: 'Oddeľovač ;' }] })).status, 200, 'decision');
    eq((await decide({ id: sum.id, value: 'cl', rows: [{ row: 'P1', value: 'cx' }, { row: 'P2', value: 'cx' }] })).status, 409, 'only once');
    s = await waitFor((s) => lastCard(s, 'question') && s, 8000, 'question');
    eq([lastCard(s, 'summary').rows.map((r) => r.picked), lastCard(s, 'summary').implementer], [['cl', 'own'], 'cx'], 'decisions saved');
    assert(!since(s, st2).some((m) => m.ctype === 'decision'), 'no separate implementer card');
    // Decisions go to the implementer.
    const ic = calls().filter((c) => c.role === 'implement').pop();
    assert(ic.tool === 'codex' && ic.prompt.includes('Oddeľovač ;') && ic.prompt.includes('podľa agenta Claude'), 'decisions in the implementer prompt');
    assert(ic.prompt.includes('podľa agenta Claude: claude trvá na svojom (P1). (dôvod: claude má dôvod (P1).)'), 'the reason of the chosen side in the implementer prompt');
    await req('POST', '/api/stop', {});
  });

  await test('6b. A summary partly decided by an older version is finished with the rest', async () => {
    await reset();
    ctrl({ scenario: 'stuck' });
    const st = (await state()).messages.length;
    await msg('Staršia karta.', ['cl']);
    await waitFor((s) => idle(s) && !s.wf.active && since(s, st).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'proposal');
    await reviewBy('cx');
    let s = await waitFor((s) => lastCard(s, 'summary') && idle(s) && s, 12000, 'summary');
    const id = s.chat, sumId = lastCard(s, 'summary').id;
    await stopServer(server);
    // The older version saved P1 right after the click.
    const file = path.join(HOME_DIR, 'chats', id + '.json');
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    const card = c.messages.find((m) => m.id === sumId);
    card.rows[0].picked = 'cx';
    Object.assign(c.wf.points.find((p) => p.id === 'P1'), { open: false, userDecision: { by: 'cx' } });
    fs.writeFileSync(file, JSON.stringify(c));
    server = await startServer();
    eq((await decide({ id: sumId, value: 'cl', rows: [{ row: 'P1', value: 'cl' }] })).json.error, 'decideAll', 'the undecided point is still needed');
    ctrl({ scenario: 'agree' });
    eq((await decide({ id: sumId, value: 'cl', rows: [{ row: 'P2', value: 'own', text: 'STARŠIA-P2' }] })).status, 200, 'the rest decided');
    s = await waitFor((s) => lastCard(s, 'question') && s, 8000, 'implementation');
    eq([lastCard(s, 'summary').rows.map((r) => r.picked), lastCard(s, 'summary').implementer], [['cx', 'own'], 'cl'], 'the older choice stays');
    const ic = calls().filter((c) => c.role === 'implement').pop();
    assert(ic.tool === 'claude' && ic.prompt.includes('podľa agenta Codex: codex trvá na svojom (P1).') && ic.prompt.includes('STARŠIA-P2'), 'both decisions in the implementer prompt');
    await req('POST', '/api/stop', {});
  });

  await test('9. Invalid duo block: one repair prompt, then stop', async () => {
    ctrl({ scenario: 'invalid' });
    const before = calls().length;
    await reset();
    const start = (await state()).messages.length;
    ctrl({ scenario: 'agree' });
    await msg('Úloha.', ['cl']);
    await waitFor((s) => idle(s) && since(s, start).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'proposal');
    ctrl({ scenario: 'invalid' });
    await reviewBy('cx');
    const s = await waitFor((s) => idle(s) && since(s, start).some((m) => m.role === 'reviewer' && m.status === 'done') && s, 8000, 'review');
    const rv = since(s, start).find((m) => m.role === 'reviewer');
    eq(rv.invalid, true, 'marked as invalid');
    eq(rv.text, 'Posudok bez platného bloku.', 'the answer text is shown');
    const cs = calls().slice(before);
    eq(cs.filter((c) => c.role === 'repair').length, 1, 'exactly one repair prompt');
    eq(cs.filter((c) => c.role === 'repair')[0].tool, 'codex', 'the repair goes to the same agent');
    await sleep(200);
    const s2 = await state();
    assert(!sysTexts(since(s2, start)).includes('discStart'), 'the automation stopped');
    eq(s2.messages.length, s.messages.length, 'nothing else started');
  });

  await test('Stop: ends the process and the automation, Stopped pill', async () => {
    await reset();
    ctrl({ scenario: 'agree', delay: 400 });
    const start = (await state()).messages.length;
    await msg('Pomalá úloha.', ['cl']);
    await waitFor((s) => s.busy.cl, 4000, 'running');
    await req('POST', '/api/stop', {});
    const s = await waitFor((s) => idle(s) && s, 4000, 'stopped');
    const ms = since(s, start);
    eq(ms.find((m) => m.kind === 'agent').status, 'stopped', 'message stopped');
    eq(sysTexts(ms), ['stopped'], 'pill');
  });

  await test('A message during an automatic step stops it', async () => {
    ctrl({ scenario: 'stuck', delay: 0 });
    await reset();
    const start = (await state()).messages.length;
    await msg('Úloha.', ['cl']);
    await waitFor((s) => idle(s) && since(s, start).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'proposal');
    ctrl({ scenario: 'stuck', delay: 400 });
    await reviewBy('cx');
    await waitFor((s) => since(s, start).some((m) => m.role === 'discussion' && m.status === 'running'), 8000, 'discussion running');
    ctrl({ scenario: 'stuck', delay: 0 });
    await msg('Počkaj, zmena.', ['cx']);
    // Interrupted discussion: the chosen agent answers the message, the task can be finished.
    const s = await waitFor((s) => idle(s) && since(s, start).filter((m) => m.kind === 'agent' && m.role === '' && m.status === 'done').length === 1 && since(s, start).some((m) => m.role === 'discussion') && s, 8000, 'answer after the interruption');
    const ms = since(s, start);
    eq(ms.filter((m) => m.role === 'discussion').map((m) => m.status), ['stopped'], 'discussion stopped');
    eq(ms.filter((m) => m.kind === 'agent').pop().agent, 'cx', 'the message went to the chosen agent');
    eq(s.wf.halted, true, 'the workflow is stopped');
    await sleep(300);
    assert(!since(await state(), start).some((m) => m.ctype === 'summary'), 'the summary was not shown');
  });

  await test('Language switch: agents get prompts in the chosen language', async () => {
    ctrl({ scenario: 'agree' });
    await reset();
    eq((await req('POST', '/api/lang', { lang: 'xx' })).status, 400, 'invalid language');
    eq((await req('POST', '/api/lang', { lang: 'en' })).json.lang, 'en', 'English set');
    eq((await state()).lang, 'en', 'language in the state');
    const before = calls().length;
    const start = (await state()).messages.length;
    await msg('Task.', ['cl']);
    await waitFor((s) => idle(s) && since(s, start).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'answer');
    await reviewBy('cx');
    await waitFor((s) => since(s, start).some((m) => m.ctype === 'decision') && idle(s), 8000, 'review');
    const cs = calls().slice(before);
    assert(cs.find((c) => c.role === 'author').prompt.includes('Write in English'), 'proposal in English');
    const rvEn = cs.find((c) => c.role === 'review').prompt;
    assert(rvEn.includes('in the role REVIEWER') && rvEn.includes("The user's request") && rvEn.includes('Task.'), 'review in English with the task');
    eq((await req('POST', '/api/lang', { lang: 'sk' })).json.lang, 'sk', 'back to Slovak');
  });

  await test('Screenshot in a message: saved, Codex gets it via --image, Claude via a path in the text', async () => {
    ctrl({ scenario: 'agree' });
    await reset();
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    eq((await req('POST', '/api/upload', { data: 'data:text/plain;base64,aGk=' })).status, 400, 'a type other than an image is refused');
    const up = await req('POST', '/api/upload', { data: png });
    assert(up.status === 200 && /^[a-f0-9]{24}\.png$/.test(up.json.id), 'upload: ' + up.text);
    const file = path.join(HOME_DIR, 'uploads', up.json.id);
    assert(fs.existsSync(file), 'file in data/uploads');
    const g = await new Promise((r) => http.get({ host: '127.0.0.1', port: PORT, path: '/uploads/' + up.json.id }, (res) => { res.resume(); r(res); }));
    eq([g.statusCode, g.headers['content-type']], [200, 'image/png'], 'the image can be displayed');
    eq((await req('GET', '/uploads/../state.json')).status, 404, 'other files cannot be read through /uploads');
    const before = calls().length;
    const start = (await state()).messages.length;
    await req('POST', '/api/message', { text: '', to: ['cl', 'cx'], images: [up.json.id, 'zly.png'] });
    const s = await waitFor((s) => idle(s) && since(s, start).filter((m) => m.kind === 'agent' && m.status === 'done').length === 2 && s, 8000, 'answers');
    eq(since(s, start)[0].images, [up.json.id], 'the message has the image (invalid id left out)');
    assert(since(s, start)[0].text.length > 0, 'empty text with an image gets a default text');
    const cs = calls().slice(before);
    const cx = cs.find((c) => c.tool === 'codex');
    assert(cx.args.includes('--image=' + fs.realpathSync(file)) || cx.args.includes('--image=' + file), 'codex --image: ' + cx.args.join(' '));
    const cl = cs.find((c) => c.tool === 'claude');
    assert(cl.args.some((a) => a.startsWith('--add-dir=')) && cl.prompt.includes(file) && cl.prompt.includes('nástrojom Read'), 'claude: folder access and path in the prompt');
    const id = (await state()).chat;
    await req('POST', '/api/new', {});
    assert(fs.existsSync(file), 'New chat keeps the images');
    eq((await post('/api/delete', { id })).status, 200, 'chat deletion');
    assert(!fs.existsSync(file), 'deleting a chat deletes its images');
  });

  await test('10. Page reload and server restart: whole history', async () => {
    ctrl({ scenario: 'agree', delay: 500 });
    const s1 = await state();
    // The SSE snapshot contains the whole history
    const snap = await new Promise((resolve, reject) => {
      const r = http.get({ host: '127.0.0.1', port: PORT, path: '/api/events' }, (res) => {
        let d = '';
        res.on('data', (c) => { d += c; const m = d.match(/data: (.*)\n\n/); if (m) { r.destroy(); resolve(JSON.parse(m[1])); } });
      });
      r.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
    });
    eq(snap.messages.length, s1.messages.length, 'SSE snapshot');
    await msg('Úloha počas reštartu.', ['cl']);
    await waitFor((s) => s.busy.cl, 4000, 'running');
    await sleep(300);
    const before = await state();
    await stopServer(server);
    server = await startServer();
    const after = await state();
    eq(after.messages.length, before.messages.length, 'number of messages after restart');
    eq(after.messages.map((m) => m.id), before.messages.map((m) => m.id), 'the same messages');
    const last = after.messages.filter((m) => m.kind === 'agent').pop();
    eq(last.status, 'stopped', 'a running message is stopped after restart');
    eq(after.project, PROJ, 'project kept');
    ctrl({ scenario: 'agree', delay: 0 });
  });

  const done = (n) => (s) => idle(s) && s.messages.filter((m) => m.kind === 'agent' && m.status === 'done').length === n && s;
  let first, second;
  await test('History: a new chat saves the current one and opens an empty one', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await msg('Prvý chat.', ['cl']);
    first = (await waitFor(done(1), 8000, 'answer')).chat;
    eq((await post('/api/new')).status, 200, 'POST /api/new');
    const s = await state();
    eq([s.messages.length, s.wf.active, s.project], [0, false, PROJ], 'empty chat, same project');
    assert(s.chat !== first, 'new id');
    const item = s.chats.find((c) => c.id === first);
    eq([item.title, item.name, item.waiting], ['Prvý chat.', 'project', false], 'history item');
    assert(!s.chats.some((c) => c.id === s.chat), 'an empty chat is not listed');
    await post('/api/new');
    eq((await state()).chat, s.chat, 'a second New chat over an empty one does nothing');
  });

  await test('History: opening a chat restores messages and agent sessions', async () => {
    await msg('Druhý chat.', ['cl']);
    second = (await waitFor(done(1), 8000, 'answer')).chat;
    eq((await state()).chats.map((c) => c.id).slice(0, 2), [second, first], 'newest on top');
    const sid = readJson('chats', first + '.json').sessions.cl;
    eq((await post('/api/open', { id: first })).status, 200, 'POST /api/open');
    let s = await state();
    eq([s.chat, s.messages[0].text], [first, 'Prvý chat.'], 'content of the first chat');
    eq(s.chats.map((c) => c.id).slice(0, 2), [second, first], 'opening does not change the order');
    const before = calls().length;
    await msg('Pokračujeme.', ['cl']);
    s = await waitFor(done(2), 8000, 'continuation');
    eq(calls().slice(before)[0].sid, sid, 'claude --resume of that chat\'s session');
    const ids = [first, second].flatMap((id) => readJson('chats', id + '.json').messages.map((m) => m.id));
    eq(new Set(ids).size, ids.length, 'message numbers are unique');
    eq((await post('/api/open', { id: '../state' })).status, 409, 'invalid id');
  });

  await test('History: switching during work stops the agent and nothing leaks into the other chat', async () => {
    ctrl({ scenario: 'agree', delay: 1500 });
    await msg('Dlhá úloha.', ['cl']);
    await waitFor((s) => s.busy.cl, 4000, 'running');
    eq((await post('/api/open', { id: second })).status, 200, 'switch');
    const s = await state();
    eq([s.chat, s.busy, s.messages.length], [second, { cl: false, cx: false }, 2], 'the second chat has no foreign messages');
    await sleep(600);
    eq((await state()).messages.length, 2, 'nothing is added later either');
    const old = readJson('chats', first + '.json').messages;
    eq(old.filter((m) => m.kind === 'agent').pop().status, 'stopped', 'the stopped answer stayed in the first chat');
    eq(old.pop().key, 'stopped', 'Stopped notice');
    ctrl({ scenario: 'agree', delay: 0 });
  });

  await test('History: a pending decision works after returning and after restart', async () => {
    await reviewBy('cx');
    await waitFor((s) => lastCard(s, 'decision') && idle(s), 8000, 'card');
    await post('/api/new');
    eq((await state()).chats.find((c) => c.id === second).waiting, true, 'marked as waiting for a decision');
    await stopServer(server);
    server = await startServer();
    eq((await state()).chats.length >= 2, true, 'history after restart');
    await post('/api/open', { id: second });
    const card = lastCard(await state(), 'decision');
    eq((await decide({ id: card.id, value: 'cl' })).status, 200, 'decision');
    await waitFor((s) => lastCard(s, 'question') && idle(s), 8000, 'implementation continues');
  });

  await test('History: changing the project starts a new chat, the old one keeps its project', async () => {
    const p3 = path.join(TMP, 'project3');
    fs.mkdirSync(p3, { recursive: true });
    eq((await post('/api/project', { path: p3 })).status, 200, 'project change');
    let s = await state();
    eq([s.messages.length, s.project], [0, p3], 'new chat in the new project');
    await post('/api/open', { id: second });
    s = await state();
    eq(s.project, PROJ, 'project of the chat');
    fs.rmSync(p3, { recursive: true });
  });

  await test('History: deleting a chat (also the open one)', async () => {
    eq((await post('/api/delete', { id: first })).status, 200, 'deletion');
    assert(!fs.existsSync(path.join(HOME_DIR, 'chats', first + '.json')), 'file deleted');
    eq((await post('/api/delete', { id: second })).status, 200, 'deleting the open one');
    const s = await state();
    eq([s.messages.length, s.chats.some((c) => c.id === first || c.id === second)], [0, false], 'empty chat');
    assert(!fs.existsSync(path.join(HOME_DIR, 'chats', second + '.json')), 'the file did not come back');
    eq((await post('/api/delete', { id: second })).status, 409, 'nonexistent chat');
  });

  await test('History: an old state.json (single chat) is moved into the history', async () => {
    await stopServer(server);
    const home = path.join(TMP, 'old');
    fs.mkdirSync(home, { recursive: true });
    const old = { v: 1, seq: 2, project: PROJ, lang: 'en', sessions: { cl: 's-cl', cx: null }, wf: null, messages: [{ kind: 'user', to: ['cl'], text: 'Starý chat', id: 'm1', ts: 1000 }, { kind: 'agent', agent: 'cl', role: '', status: 'done', acts: [], text: 'Ahoj', id: 'm2', ts: 2000 }] };
    fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify(old));
    server = await startServer({ DUO_HOME: home });
    const s = await state();
    eq([s.lang, s.project, s.messages.length, s.chats.length, s.chats[0].title, s.chats[0].updated], ['en', PROJ, 2, 1, 'Starý chat', 2000], 'moved chat');
    const chat = JSON.parse(fs.readFileSync(path.join(home, 'chats', s.chat + '.json'), 'utf8'));
    eq([chat.sessions.cl, chat.messages.length], ['s-cl', 2], 'chat file');
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
    eq([saved.v, saved.current, saved.messages], [2, s.chat, undefined], 'new state.json');
  });

  await test('Folder picker sets the project', async () => {
    await stopServer(server);
    const picked = path.join(TMP, 'picked');
    fs.mkdirSync(picked, { recursive: true });
    server = await startServer({ DUO_FAKE_PICK: picked });
    const r = await req('POST', '/api/pick', {});
    eq([r.status, r.json.project], [200, picked], 'picked folder');
    await stopServer(server);
    server = await startServer({ DUO_FAKE_PICK: '' });
    const c = await req('POST', '/api/pick', {});
    eq([c.status, c.json.cancelled, (await state()).project], [200, true, picked], 'cancelling changes nothing');
  });

  await test('Terminal opens in the folder of the open project', async () => {
    await stopServer(server);
    const opened = path.join(TMP, 'terminal.txt');
    server = await startServer({ DUO_FAKE_TERMINAL: opened });
    await setProject();
    eq((await post('/api/terminal', { path: '/etc' })).status, 200, 'POST /api/terminal');
    eq(fs.readFileSync(opened, 'utf8'), PROJ, 'the project folder, not one from the request');
  });

  await test('Project panel: file tree and git changes', async () => {
    const repo = path.join(TMP, 'repo');
    const w = (f, t) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t); };
    const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: repo });
    w('src/app.js', 'a\nb\nc\n'); w('src/old.js', 'x\n'); w('same.txt', 'rovnaké\n'); w('.gitignore', '.env\n'); w('.env', 'SECRET=1\n');
    git('init', '-q'); git('add', '.'); git('commit', '-qm', 'init');
    w('src/app.js', 'a\nB\nc\n'); fs.rmSync(path.join(repo, 'src/old.js')); w('src/new súbor.js', '1\n2\n'); fs.writeFileSync(path.join(repo, 'obr.bin'), Buffer.from([1, 0, 2]));
    eq((await post('/api/project', { path: repo })).status, 200, 'project');
    const get = (p) => req('GET', p);
    const list = (await get('/api/files')).json;
    const by = Object.fromEntries(list.files.map((f) => [f.path, f]));
    eq([list.git, by['src/app.js'].status, by['src/app.js'].add, by['src/app.js'].del, by['src/old.js'].status, by['src/new súbor.js'].status, by['src/new súbor.js'].add, by['same.txt'].status], [true, 'M', 1, 1, 'D', 'A', 2, undefined], 'file states');
    assert(!by['.env'], 'an ignored file is not listed');
    const diff = async (f) => (await get('/api/diff?path=' + encodeURIComponent(f)));
    eq((await diff('src/app.js')).json.rows.slice(1), [[' ', 1, 'a'], ['-', 2, 'b'], ['+', 2, 'B'], [' ', 3, 'c']], 'diff of a modified file');
    eq((await diff('src/new súbor.js')).json.rows, [['+', 1, '1'], ['+', 2, '2']], 'new file');
    eq((await diff('src/old.js')).json.rows.slice(1), [['-', 1, 'x']], 'deleted file');
    eq((await diff('obr.bin')).json.binary, true, 'binary');
    for (const bad of ['.env', '../duo-home/state.json', '/etc/hosts', 'same.txt', '']) eq((await diff(bad)).status, 400, 'refused: ' + bad);
    eq((await req('GET', '/api/files', null, { Origin: 'http://example.com' })).status, 403, 'foreign origin');
  });

  await test('Project panel: a folder without git is browsed one level at a time', async () => {
    const plain = path.join(TMP, 'no-git');
    fs.mkdirSync(path.join(plain, 'dnu'), { recursive: true });
    fs.writeFileSync(path.join(plain, 'dnu', 'a.txt'), 'a');
    fs.symlinkSync(TMP, path.join(plain, 'von'), process.platform === 'win32' ? 'junction' : 'dir');
    eq((await post('/api/project', { path: plain })).status, 200, 'project');
    const top = (await req('GET', '/api/files')).json;
    eq([top.git, top.files.map((f) => [f.path, !!f.dir]).sort()], [false, [['dnu', true], ['von', false]]], 'top level');
    eq((await req('GET', '/api/files?dir=dnu')).json.files.map((f) => f.path), ['dnu/a.txt'], 'subfolder');
    for (const bad of ['..', 'von', '/etc']) eq((await req('GET', '/api/files?dir=' + encodeURIComponent(bad))).status, 400, 'outside the project: ' + bad);
  });

  await test('Reviewer, implementer and code reviewer get the task, agreement, images and list of changes', async () => {
    ctrl({ scenario: 'stuck' });
    await stopServer(server);
    server = await startServer();
    const proj = path.join(TMP, 'context');
    const w = (f, t) => fs.writeFileSync(path.join(proj, f), t);
    const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: proj });
    fs.mkdirSync(proj, { recursive: true });
    w('mine.txt', 'a\n'); w('impl.txt', 'x\n'); git('init', '-q'); git('add', '.'); git('commit', '-qm', 'init');
    // Older uncommitted changes of the user: one outside the task, one in a file the agent overwrites.
    w('mine.txt', 'moja zmena\n'); w('impl.txt', 'y\n');
    eq((await post('/api/project', { path: proj })).status, 200, 'project');
    const img = (await post('/api/upload', { data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' })).json.id;
    const before = calls().length;
    await post('/api/message', { text: 'TASK-EXPORT podľa obrázka', to: ['cl'], images: [img] });
    await waitFor(done(1), 8000, 'proposal');
    await msg('ADDITION-BOM', ['cl']);
    await waitFor(done(2), 8000, 'addition');
    await reviewBy('cx');
    let s = await waitFor((s) => idle(s) && lastCard(s, 'summary') && s, 15000, 'summary');
    const sum = lastCard(s, 'summary');
    eq((await decide({ id: sum.id, value: 'cx', rows: sum.rows.map((r) => ({ row: r.id, value: 'own', text: 'DECISION-' + r.id })) })).status, 200, 'decision');
    await waitFor((s) => idle(s) && lastCard(s, 'question'), 15000, 'question');
    const cs = calls().slice(before);
    const of = (role) => cs.find((c) => c.role === role);
    const has = (c, ...t) => t.every((x) => c.prompt.includes(x));
    assert(has(of('review'), 'TASK-EXPORT', 'ADDITION-BOM', 'Staršie odpovede agenta Claude'), 'reviewer: task and older answers');
    assert(of('review').args.some((a) => a.startsWith('--image=') && a.endsWith(img)), 'the reviewer got the image');
    assert(!of('implement').args.some((a) => a.startsWith('--image=')), 'the same image is not sent twice');
    assert(has(of('implement'), 'TASK-EXPORT', 'DECISION-P1'), 'implementer: task and decisions');
    const cr = of('codereview');
    assert(has(cr, 'TASK-EXPORT', 'DECISION-P2', '- impl.txt (mal nekomitnuté zmeny už predtým)'), 'code reviewer: ' + cr.prompt);
    assert(!cr.prompt.includes('mine.txt'), 'the code reviewer does not get foreign changes');
  });

  await test('Token usage next to answers (codex: difference of session totals)', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await msg('Prvá.', ['cl', 'cx']);
    await waitFor(done(2), 8000, 'answers');
    await msg('Druhá.', ['cx']);
    const s = await waitFor(done(3), 8000, 'second');
    const u = s.messages.filter((m) => m.kind === 'agent').map((m) => [m.agent, m.usage]);
    eq(u.find((x) => x[0] === 'cl')[1], { in: 24404, cached: 22000, out: 650 }, 'claude');
    eq(u.filter((x) => x[0] === 'cx').map((x) => x[1]), [{ in: 31000, cached: 24000, out: 480 }, { in: 31000, cached: 24000, out: 480 }], 'codex per turn');
    await sleep(400); // the chat is saved with a short delay
    eq(readJson('chats', s.chat + '.json').codexTotal.in, 62000, 'the session total is remembered');
  });

  // New chat in a clean git project up to the choice of the agent.
  async function toImplement(name) {
    const proj = path.join(TMP, name);
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 'a.txt'), 'a\n');
    for (const a of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'init']]) execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: proj });
    eq((await post('/api/project', { path: proj })).status, 200, 'project');
    await msg('Úloha.', ['cl']);
    await waitFor(done(1), 8000, 'proposal');
    await reviewBy('cx');
    const s = await waitFor((s) => idle(s) && lastCard(s, 'decision') && s, 8000, 'card');
    await decide({ id: lastCard(s, 'decision').id, value: 'cl' });
    return waitFor((s) => idle(s) && (lastCard(s, 'unchanged') || lastCard(s, 'blocked')) && s, 8000, 'no-changes card or question');
  }

  await test('Model next to an answer: Claude from the init event, Codex from the session log (also during work)', async () => {
    ctrl({ scenario: 'agree', delay: 2500 });
    await post('/api/new');
    await msg('Aký si model?', ['cl', 'cx']);
    const running = await waitFor((s) => s.messages.filter((m) => m.kind === 'agent' && m.status === 'running' && m.model).length === 2 && s, 6000, 'model during work');
    eq(running.messages.filter((m) => m.kind === 'agent').map((m) => `${m.agent}:${m.model}`).sort(), ['cl:claude-opus-5-5', 'cx:gpt-6.1-sol'], 'models');
    const s = await waitFor((s) => idle(s) && s, 10000, 'finished');
    assert(s.messages.filter((m) => m.kind === 'agent').every((m) => m.model), 'the model stayed');
    ctrl({ scenario: 'agree' });
  });

  await test('A chat answer says whether it is a proposal, a question or an answer', async () => {
    for (const kind of ['question', 'answer', 'proposal', 'discussion', 'nezmysel', undefined]) {
      ctrl({ scenario: 'agree', kind });
      await post('/api/new');
      const before = calls().length;
      await msg('Úloha.', ['cl']);
      const s = await waitFor(done(1), 8000, 'answer');
      const m = s.messages.find((x) => x.kind === 'agent');
      eq(m.reply, ['question', 'answer', 'proposal', 'discussion'].includes(kind) ? kind : undefined, String(kind));
      assert(!m.text.includes('```duo'), 'the block is not shown');
      eq(calls().slice(before).length, 1, 'no repair prompt');
      assert(calls()[before].prompt.includes('"kind":"proposal|question|answer|discussion"'), 'the prompt asks for the kind');
    }
    ctrl({ scenario: 'agree' });
  });

  await test('The reviewer gets the agent\'s report; the done card says whether the code was checked', async () => {
    ctrl({ scenario: 'agree' });
    const r = await toDone('report1');
    eq([r.done.params.review, r.done.params.unconfirmed], ['none', undefined], 'not checked yet');
    const before = calls().length;
    await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
    let s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'question');
    const cr = calls().slice(before).find((c) => c.role === 'codereview').prompt;
    assert(cr.includes('Záverečná správa agenta') && cr.includes('Testy: 3 z 3 prešli.'), 'report from implementation');
    await decide({ id: lastCard(s, 'question').id, value: '0' });
    s = await waitFor((s) => idle(s) && s.wf.done && s, 8000, 'done');
    const rc = calls().slice(before).find((c) => c.role === 'recheck').prompt;
    assert(rc.includes('Záverečná správa agenta') && rc.includes('Opravené F1.'), 'report from fixes');
    eq(s.messages.filter((m) => m.key === 'done').pop().params.review, 'done', 'checked');
  });

  await test('History search: message texts, without diacritics; the fix prompt starts with the language', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await msg('Žltučký kôň SEARCH1', ['cl']);
    const first = (await waitFor(done(1), 8000, 'answer')).chat;
    await post('/api/new');
    await msg('Iná vec.', ['cl']);
    const second = (await waitFor(done(1), 8000, 'answer')).chat;
    const find = async (q) => (await req('GET', '/api/search?q=' + encodeURIComponent(q))).json.ids;
    eq(await find('zltucky kon search1'), [first], 'without diacritics, in a saved chat');
    eq(await find('Iná vec'), [second], 'in the open chat');
    eq([await find('toto-nikde-nie-je'), await find('')], [[], []], 'nothing');
    assert((await find('návrh')).includes(second), 'also in an agent answer');
    eq((await req('GET', '/api/search?q=a', null, { Origin: 'http://example.com' })).status, 403, 'foreign origin');
    const fixes = calls().filter((c) => c.role === 'fix').map((c) => c.prompt);
    assert(fixes.length && fixes.every((p) => /^(Celú odpoveď píš po slovensky|Write the whole answer in English)/.test(p)), 'language at the start of the fix prompt');
  });

  const donePill = (s) => s.messages.filter((m) => m.key === 'done').pop();
  const read = (p) => fs.readFileSync(p, 'utf8');

  await test('A point id from an agent cannot carry HTML', async () => {
    const { parseDuo } = require(path.join(ROOT, 'server.js'));
    const block = (o) => '```duo\n' + JSON.stringify(o) + '\n```';
    const bad = 'P1" autofocus onfocus="x';
    eq([parseDuo(block({ verdict: 'agree', points: [{ id: bad, status: 'agree' }] }), 'points'), parseDuo(block({ findings: [{ id: '<b>', text: 'x' }] }), 'findings'), parseDuo(block({ triage: [{ id: 'F'.repeat(17), decision: 'fix' }] }), 'triage')], [null, null, null], 'refused');
    eq(parseDuo(block({ findings: [{ id: 'N1', text: 'x' }] }), 'findings').findings[0].id, 'N1', 'a normal one passes');
    eq(parseDuo(block({ verdict: 'disagree', points: [{ id: 'P1', status: 'disagree', position: 'a', reason: ' b ' }, { id: 'P2', status: 'agree' }] }), 'points').points.map((p) => p.reason), ['b', ''], 'reason of a point, empty when missing');
  });

  await test('No chat or project switch during a commit; an empty path is refused', async () => {
    ctrl({ scenario: 'agree' });
    const r = await toDone('lock');
    fs.writeFileSync(path.join(r.proj, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nsleep 1.5\n', { mode: 0o755 });
    const commit = post('/api/commit', { id: r.done.id, message: 'Pomalý komit' });
    await sleep(500);
    for (const [url, body] of [['/api/new', {}], ['/api/project', { path: PROJ }], ['/api/message', { text: 'x', to: ['cl'] }]]) {
      const res = await post(url, body);
      eq([res.status, res.json.error], [409, 'commitBusy'], url);
    }
    eq((await commit).status, 200, 'commit finished');
    eq((await state()).project, r.proj, 'the project stayed');
    for (const bad of ['', '  ', 'relativna/cesta']) {
      const res = await post('/api/project', { path: bad });
      eq([res.status, res.json.error], [400, 'folderMissing'], JSON.stringify(bad));
    }
  });

  await test('Manual edit while waiting: a foreign file is not attributed to the agent, an edited task file is not reverted', async () => {
    // An edit of another file while the agent asks.
    ctrl({ scenario: 'ask' });
    await post('/api/new');
    const proj = path.join(TMP, 'manual1');
    fs.mkdirSync(proj, { recursive: true });
    const git = (...a) => execFileSync('git', a, { cwd: proj }).toString();
    git('init', '-q'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t'); git('config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(proj, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-qm', 'init');
    await post('/api/project', { path: proj });
    await msg('Úloha.', ['cl']);
    let s = await waitFor(done(1), 8000, 'proposal');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    s = await waitFor((s) => idle(s) && lastCard(s, 'blocked') && s, 8000, 'question');
    fs.writeFileSync(path.join(proj, 'a.txt'), 'moja úprava\n');
    await decide({ id: lastCard(s, 'blocked').id, value: '0' });
    // The answer does not satisfy the stand-in agent, the question comes again; it finishes after the second one.
    s = await waitFor((s) => idle(s) && lastCard(s, 'blocked') && s, 8000, 'second question');
    await decide({ id: lastCard(s, 'blocked').id, value: 'own', text: 'ANSWER: hotovo' });
    s = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'done');
    let d = donePill(s);
    eq([d.params.files.map((f) => f.path), !!d.params.undo], [['impl.txt'], true], 'only the agent\'s file');
    eq((await post('/api/undo', { id: d.id })).status, 200, 'revert');
    eq(read(path.join(proj, 'a.txt')), 'moja úprava\n', 'my edit stayed');
    // An edit of a file the agent changed, during a triage question.
    ctrl({ scenario: 'agree' });
    const r = await toDone('manual2');
    await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
    s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'question after the check');
    fs.appendFileSync(path.join(r.proj, 'impl.txt'), 'ručne\n');
    await decide({ id: lastCard(s, 'question').id, value: '0' });
    s = await waitFor((s) => idle(s) && s.wf.done && s, 8000, 'done');
    d = donePill(s);
    eq(d.params.undo, undefined, 'revert is not offered');
    assert(read(path.join(r.proj, 'impl.txt')).includes('ručne'), 'the edit stayed');
  });

  await test('An image sent during a task also reaches the agent that fixes', async () => {
    ctrl({ scenario: 'agree' });
    const r = await toDone('image');
    await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
    let s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'question');
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const id = (await req('POST', '/api/upload', { data: png })).json.id;
    await req('POST', '/api/message', { text: 'Takto to vyzerá.', to: ['cx'], images: [id] });
    s = await waitFor((s) => idle(s) && s.messages[s.messages.length - 1].status === 'done' && s, 8000, 'answer');
    const before = calls().length;
    await decide({ id: lastCard(s, 'question').id, value: '0' });
    await waitFor((s) => idle(s) && s.wf.done, 8000, 'done');
    const fix = calls().slice(before).find((c) => c.role === 'fix');
    assert(fix.tool === 'claude' && fix.prompt.includes(id), 'claude got the image while fixing');
    assert(!calls().slice(before).find((c) => c.role === 'recheck').args.some((a) => a.includes(id)), 'codex already got it with the message');
  });

  // Windows has no POSIX executable bit.
  if (process.platform !== 'win32') await test('A change of file permissions only is detected', async () => {
    ctrl({ scenario: 'agree', chmod: ['script.sh'] });
    const r = await toDone('permissions', (git, p) => {
      fs.writeFileSync(path.join(p, 'script.sh'), 'a\n'); git('add', '.'); git('commit', '-qm', 'skript');
      fs.writeFileSync(path.join(p, 'script.sh'), 'moja zmena\n');
    });
    eq(r.done.params.files.map((f) => f.path), ['script.sh'], 'file in the list');
    eq((await post('/api/undo', { id: r.done.id })).status, 200, 'revert');
    eq([fs.statSync(path.join(r.proj, 'script.sh')).mode & 0o111, read(path.join(r.proj, 'script.sh'))], [0, 'moja zmena\n'], 'permissions and content as before');
    ctrl({ scenario: 'agree' });
  });

  await test('Internal error: the task stays stopped and can be finished', async () => {
    const flag = path.join(TMP, 'fail-flag');
    await stopServer(server);
    server = await startServer({ DUO_FAKE_FAIL: flag });
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await setProject();
    await msg('Úloha.', ['cl']);
    let s = await waitFor(done(1), 8000, 'proposal');
    fs.writeFileSync(flag, '1');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    s = await waitFor((s) => idle(s) && s.messages.some((m) => m.key === 'internalError') && s.wf.resumable && s, 8000, 'error and Continue');
    fs.rmSync(flag);
    eq((await post('/api/resume')).status, 200, 'continue');
    await waitFor((s) => idle(s) && (s.wf.done || lastCard(s, 'unchanged')), 8000, 'finished');
  });

  await test('Stop after the Codex answer does not start a repair prompt', async () => {
    await stopServer(server);
    server = await startServer({ DUO_FAKE_SLOW_MODEL: '1200' });
    ctrl({ scenario: 'invalid' });
    await post('/api/new');
    await setProject();
    await msg('Úloha.', ['cl']);
    await waitFor(done(1), 8000, 'proposal');
    const before = calls().length;
    await reviewBy('cx');
    // The process has ended, the message is still running (the model is being read).
    await waitFor((s) => calls().length > before && !s.busy.cx && s.messages.some((m) => m.role === 'reviewer' && m.status === 'running'), 8000, 'between processes');
    await post('/api/stop');
    const s = await waitFor((s) => idle(s) && s, 8000, 'stopped');
    await sleep(500);
    eq([calls().slice(before).map((c) => c.role), s.messages.find((m) => m.role === 'reviewer').status], [['review'], 'stopped'], 'no repair prompt');
    ctrl({ scenario: 'agree' });
    await stopServer(server);
    server = await startServer();
  });

  await test('Without a file change no check starts; an answer runs the task again', async () => {
    ctrl({ scenario: 'nochange' });
    let s = await toImplement('nochange1');
    const before = calls().length;
    assert(!s.messages.some((m) => m.role === 'codeReviewer'), 'code review did not start');
    const card = [...s.messages].reverse().find((m) => m.ctype === 'unchanged');
    eq((await decide({ id: card.id, value: 'own', text: '  ' })).status, 409, 'empty answer');
    eq((await decide({ id: card.id, value: 'own', text: 'ANSWER: obnov ich' })).status, 200, 'answer');
    eq((await decide({ id: card.id, value: 'end' })).status, 409, 'cannot be done twice');
    s = await waitFor((s) => idle(s) && s.wf.step === 5 && lastCard(s, 'question') && s, 8000, 'questions after the check');
    const cs = calls().slice(before);
    eq(cs.map((c) => `${c.role}:${c.write}`), ['implement:true', 'codereview:false', 'triage:false'], 'order');
    assert(cs[0].prompt.includes('ANSWER: obnov ich') && cs[1].prompt.includes('ANSWER: obnov ich'), 'both the agent and the reviewer get the answer');
    const qs = s.messages.filter((m) => m.ctype === 'question');
    eq(qs.map((q) => q.fids), [['F1', 'F2'], ['F3']], 'the same question only once');
    await decide({ id: qs[0].id, value: '0' });
    await decide({ id: qs[1].id, value: '1' });
    await waitFor((s) => idle(s) && s.wf.done, 8000, 'done');
    const fix = calls().filter((c) => c.role === 'fix').pop().prompt;
    assert(/F1:.*Áno/.test(fix) && /F2:.*Áno/.test(fix) && /F3:.*Nie/.test(fix), 'the answer applies to all merged findings: ' + fix);
  });

  await test('Without a file change: end it or check anyway', async () => {
    ctrl({ scenario: 'nochange' });
    await post('/api/new');
    let s = await toImplement('nochange2');
    await decide({ id: lastCard(s, 'unchanged').id, value: 'end' });
    s = await state();
    eq([s.wf.active, sysTexts(s.messages).pop()], [false, 'endedNoChange'], 'ended');
    await post('/api/new');
    s = await toImplement('nochange3');
    await decide({ id: lastCard(s, 'unchanged').id, value: 'review' });
    await waitFor((s) => idle(s) && s.messages.some((m) => m.role === 'codeReviewer' && m.status === 'done'), 8000, 'check');
  });

  await test('A bad request does not crash the server', async () => {
    eq((await req('GET', '//[')).status, 400, 'invalid address');
    eq((await req('GET', '/api/state')).status, 200, 'the server keeps running');
  });

  await test('A message during a review stops it and the interface learns about it', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await msg('Úloha.', ['cl']);
    await waitFor(done(1), 8000, 'proposal');
    const events = [];
    const sse = http.get({ host: '127.0.0.1', port: PORT, path: '/api/events' }, (res) => res.on('data', (c) => { for (const l of String(c).split('\n')) if (l.startsWith('data: ')) { const e = JSON.parse(l.slice(6)); if (e.t === 'wf') events.push(e.wf); } }));
    sse.on('error', () => {});
    ctrl({ scenario: 'agree', delay: 1500 });
    await reviewBy('cx');
    await waitFor((s) => s.busy.cx, 4000, 'reviewer running');
    ctrl({ scenario: 'agree' });
    await msg('Počkaj.', ['cl']);
    const s = await waitFor((s) => idle(s) && s, 6000, 'completion');
    await sleep(100);
    sse.destroy();
    eq(s.messages.find((m) => m.role === 'reviewer').status, 'stopped', 'reviewer stopped');
    eq([s.wf.halted, events.pop().halted], [true, true], 'stopped workflow also in the event');
  });

  await test('Changes are detected with diacritics and with hundreds of new files', async () => {
    const proj = path.join(TMP, 'changes');
    fs.mkdirSync(proj, { recursive: true });
    const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: proj });
    fs.writeFileSync(path.join(proj, 'accöunt.js'), 'a\n'); git('init', '-q'); git('add', '.'); git('commit', '-qm', 'init');
    fs.writeFileSync(path.join(proj, 'accöunt.js'), 'b\n');
    for (let i = 0; i < 350; i++) fs.writeFileSync(path.join(proj, 'n' + String(i).padStart(3, '0')), 'x\n');
    // The stand-in agent overwrites a file that was already modified, and the last of the new ones.
    ctrl({ scenario: 'agree', touch: ['accöunt.js', 'n349'] });
    eq((await post('/api/project', { path: proj })).status, 200, 'project');
    await msg('Úloha.', ['cl']);
    await waitFor(done(1), 8000, 'proposal');
    await reviewBy('cx');
    await waitFor((s) => idle(s) && lastCard(s, 'decision'), 8000, 'card');
    await decide({ id: lastCard(await state(), 'decision').id, value: 'cl' });
    const s = await waitFor((s) => idle(s) && s.messages.some((m) => m.role === 'codeReviewer' && m.status === 'done') && s, 8000, 'check');
    const diff = s.messages.find((m) => m.role === 'implementing').diff.map((r) => r.path).sort();
    eq(diff, ['accöunt.js', 'n349'], 'detected changes');
  });

  await test('After ending without changes the old task is not carried over', async () => {
    ctrl({ scenario: 'nochange' });
    await post('/api/new');
    await toImplement('nochange4');
    await decide({ id: lastCard(await state(), 'unchanged').id, value: 'end' });
    ctrl({ scenario: 'agree' });
    await msg('SECOND-TASK', ['cl']);
    await waitFor((s) => idle(s) && s.messages[s.messages.length - 1].status === 'done', 8000, 'second proposal');
    const before = calls().length;
    await reviewBy('cx');
    await waitFor((s) => idle(s) && calls().length > before, 8000, 'review');
    const p = calls()[before].prompt;
    assert(p.includes('SECOND-TASK') && !p.includes('Úloha.'), 'only the new task: ' + p.slice(0, 600));
  });

  await test('Graceful shutdown ends the server and the agent (SIGHUP on macOS, IPC on Windows)', async () => {
    ctrl({ scenario: 'agree', delay: 5000 });
    await post('/api/new');
    const before = calls().length;
    await msg('Dlhá úloha.', ['cl']);
    await waitFor((s) => s.busy.cl && calls().length > before, 4000, 'running');
    const pids = calls().slice(before).map((c) => c.pid);
    assert(pids.length, 'agent running');
    if (process.platform === 'win32') await stopServer(server);
    else await new Promise((r) => { server.once('exit', r); server.kill('SIGHUP'); });
    await sleep(700);
    const alive = pids.filter((p) => { try { process.kill(Number(p), 0); return true; } catch { return false; } });
    eq(alive, [], 'the agent did not survive');
    ctrl({ scenario: 'agree' });
    server = await startServer();
  });

  await test('Implement: without a review, code check only on request', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await msg('Priama úloha.', ['cl']);
    let s = await waitFor(done(1), 8000, 'proposal');
    const author = s.messages.find((m) => m.kind === 'agent');
    eq((await post('/api/implement', { id: 'zle' })).status, 409, 'invalid message');
    const before = calls().length;
    eq((await post('/api/implement', { id: author.id })).status, 200, 'implement');
    s = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'check offer');
    eq(calls().slice(before).map((c) => `${c.tool}:${c.role}:${c.write}`), ['claude:implement:true'], 'only implementation, by the author');
    assert(calls()[before].prompt.includes('Priama úloha.'), 'task in the prompt');
    eq([s.wf.done, s.wf.skip, sysTexts(s.messages).pop()], [true, [1, 2, 4, 5], 'done'], 'done without a review');
    eq((await post('/api/implement', { id: author.id })).status, 409, 'the same proposal not twice');
    const offer = lastCard(s, 'offer');
    eq((await decide({ id: offer.id, value: 'check' })).status, 200, 'requested check');
    s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'question after the check');
    eq(calls().slice(before + 1).map((c) => `${c.tool}:${c.role}:${c.write}`), ['codex:codereview:false', 'claude:triage:false'], 'the other agent checks');
    eq(s.wf.skip, [1, 2], 'check steps appeared');
    eq((await decide({ id: offer.id, value: 'check' })).status, 409, 'the offer can be used once');
  });

  await test('A new workflow cancels the old check offer', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await msg('Prvá.', ['cl']);
    let s = await waitFor(done(1), 8000, 'proposal');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    s = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'offer');
    const offer = lastCard(s, 'offer');
    await msg('Druhá.', ['cx']);
    await waitFor((s) => idle(s) && s.messages[s.messages.length - 1].status === 'done', 8000, 'answer');
    await reviewBy('cl');
    s = await waitFor((s) => idle(s) && lastCard(s, 'decision') && s, 8000, 'review');
    eq([s.messages.find((m) => m.id === offer.id).picked, s.wf.skip], ['stale', []], 'offer cancelled');
    eq((await decide({ id: offer.id, value: 'check' })).status, 409, 'no longer valid');
    assert(calls().filter((c) => c.role === 'review').pop().prompt.includes('nie je chyba'), 'the reviewer knows it is a proposal');
    assert(calls().filter((c) => c.tool === 'claude' && !c.write).pop().args.some((a) => a.startsWith('--allowedTools=') && a.includes('git ls-files')), 'claude may run git ls-files');
  });

  await test('Done: commit only the files of the workflow, older and foreign changes stay', async () => {
    ctrl({ scenario: 'agree', touch: ['task.js', 'new fïlé.js'] });
    await post('/api/new');
    const proj = path.join(TMP, 'commit');
    fs.mkdirSync(proj, { recursive: true });
    const git = (...a) => execFileSync('git', a, { cwd: proj }).toString();
    const w = (f, t) => fs.writeFileSync(path.join(proj, f), t);
    git('init', '-q'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t'); git('config', 'commit.gpgsign', 'false');
    w('task.js', 'a\n'); w('foreign.txt', 'a\n'); w('staged.txt', 'a\n'); git('add', '.'); git('commit', '-qm', 'init');
    w('task.js', 'moja staršia zmena\n'); w('foreign.txt', 'cudzia\n'); w('staged.txt', 'v indexe\n'); git('add', 'staged.txt');
    eq((await post('/api/project', { path: proj })).status, 200, 'project');
    await msg('Uprav úlohu.\nDruhý riadok.', ['cl']);
    let s = await waitFor(done(1), 8000, 'proposal');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    s = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'done');
    const d = s.messages.filter((m) => m.key === 'done').pop();
    eq([d.params.files.map((f) => `${f.path}:${f.pre}`).sort(), d.params.message], [['new fïlé.js:false', 'task.js:true'], 'Uprav úlohu'], 'summary');
    eq((await post('/api/commit', { id: d.id, message: '  ' })).status, 409, 'no message');
    eq((await post('/api/commit', { id: 'm0', message: 'x' })).status, 409, 'invalid message');
    // A failed commit leaves nothing half done.
    fs.writeFileSync(path.join(proj, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho HOOK-FAILED >&2\nexit 1\n', { mode: 0o755 });
    const bad = await post('/api/commit', { id: d.id, message: 'x' });
    eq([bad.status, bad.json.error, bad.json.detail.includes('HOOK-FAILED')], [409, 'commitFail', true], 'error from git');
    assert(git('status', '--porcelain').includes('??'), 'the new file stayed unadded');
    fs.rmSync(path.join(proj, '.git', 'hooks', 'pre-commit'));
    const ok = await post('/api/commit', { id: d.id, message: 'Moja správa' });
    eq(ok.status, 200, 'commit: ' + ok.text);
    eq(git('log', '-1', '--format=%s').trim(), 'Moja správa', 'commit message');
    eq(git('-c', 'core.quotePath=false', 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), ['new fïlé.js', 'task.js'], 'only the files of the workflow');
    eq(git('status', '--porcelain').split('\n').filter(Boolean).sort(), [' M foreign.txt', 'M  staged.txt'], 'foreign changes and the index stayed');
    eq((await state()).messages.find((m) => m.id === d.id).params.commit.sha, ok.json.sha, 'the card remembers the commit');
    eq((await post('/api/commit', { id: d.id, message: 'znova' })).status, 409, 'not a second time');
    // A check requested only after the commit looks at the commit, not at an empty diff.
    eq((await decide({ id: lastCard(await state(), 'offer').id, value: 'check' })).status, 200, 'check after the commit');
    s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'check');
    const cr = calls().filter((c) => c.role === 'codereview').pop().prompt;
    assert(cr.includes('git show ' + ok.json.sha) && cr.includes('- task.js'), 'prompt for checking the commit: ' + cr);
    ctrl({ scenario: 'agree' });
  });

  await test('Done without git is a plain notice', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    const plain = path.join(TMP, 'no-commit');
    fs.mkdirSync(plain, { recursive: true });
    eq((await post('/api/project', { path: plain })).status, 200, 'project');
    await msg('Úloha.', ['cl']);
    let s = await waitFor(done(1), 8000, 'proposal');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    s = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'done');
    eq(s.messages.filter((m) => m.key === 'done').pop().params, { fresh: true, pending: true, review: 'none' }, 'no files');
  });

  // New chat in a git project with direct implementation up to the done card.
  async function toDone(name, setup) {
    const proj = path.join(TMP, name);
    fs.mkdirSync(proj, { recursive: true });
    const git = (...a) => execFileSync('git', a, { cwd: proj, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    git('init', '-q', '-b', 'main'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t'); git('config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(proj, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-qm', 'init');
    if (setup) setup(git, proj);
    await post('/api/new');
    eq((await post('/api/project', { path: proj })).status, 200, 'project');
    await msg('Úloha.', ['cl']);
    const s = await waitFor(done(1), 8000, 'proposal');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    const after = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'done');
    return { git, proj, s: after, done: after.messages.filter((m) => m.key === 'done').pop() };
  }

  await test('Clean agent memory after done; can be switched off', async () => {
    ctrl({ scenario: 'agree' });
    let r = await toDone('memory1');
    let before = calls().length;
    await msg('Ďalšia úloha.', ['cl']);
    let s = await waitFor((s) => idle(s) && calls().length > before && s.messages[s.messages.length - 1].status === 'done' && s, 8000, 'answer');
    eq(calls()[before].sid, null, 'new session');
    assert(s.messages.some((m) => m.key === 'freshMemory'), 'notice');
    eq(s.messages.find((m) => m.id === lastCard(r.s, 'offer').id).picked, 'stale', 'old check offer cancelled');
    eq((await post('/api/fresh', { id: r.done.id, on: false })).status, 409, 'cannot be changed later');
    r = await toDone('memory2');
    eq((await post('/api/fresh', { id: r.done.id, on: false })).status, 200, 'switching off');
    before = calls().length;
    await msg('Doplňujúca otázka.', ['cl']);
    await waitFor((s) => idle(s) && calls().length > before && s.messages[s.messages.length - 1].status === 'done', 8000, 'answer');
    assert(calls()[before].sid, 'the session continues');
    await stopServer(server);
    server = await startServer();
    eq(readJson('state.json').fresh, false, 'the choice is remembered');
    r = await toDone('memory3');
    eq(r.done.params.fresh, false, 'the next done card takes it over');
    await post('/api/fresh', { id: r.done.id, on: true });
  });

  await test('Commit and push; a push error is shown and can be retried', async () => {
    ctrl({ scenario: 'agree' });
    const remote = path.join(TMP, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    const r = await toDone('push1', (git) => { git('remote', 'add', 'origin', remote); git('push', '-qu', 'origin', 'main'); });
    eq(r.done.params.target, { name: 'origin/main', url: remote }, 'push target');
    fs.renameSync(remote, remote + '.prec');
    eq((await post('/api/commit', { id: r.done.id, message: 'S pushom', push: true })).status, 200, 'commit');
    let c = (await state()).messages.find((m) => m.id === r.done.id).params.commit;
    assert(!c.pushed && c.pushError, 'push error: ' + JSON.stringify(c));
    fs.renameSync(remote + '.prec', remote);
    eq((await post('/api/push', { id: r.done.id })).status, 200, 'push again');
    c = (await state()).messages.find((m) => m.id === r.done.id).params.commit;
    eq([c.pushed, c.pushError], ['origin/main', undefined], 'pushed');
    eq(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: remote }).toString().trim(), 'S pushom', 'the commit is in the remote');
    eq((await post('/api/push', { id: r.done.id })).status, 409, 'not a second time');
    const n = await toDone('push2');
    eq(n.done.params.target, null, 'no push without a remote');
    await post('/api/commit', { id: n.done.id, message: 'Bez pushu' });
    eq((await state()).messages.find((m) => m.id === n.done.id).params.commit.pushed, undefined, 'commit only');
  });

  // ---------- agent question, resume, messages, revert ----------

  await test('An agent question is not lost even if it also changed something', async () => {
    ctrl({ scenario: 'ask' });
    let s = await toImplement('question1');
    const before = calls().length;
    // toImplement waits for the no-changes card; here a file changed, so wait for the question.
    const card = lastCard(s, 'blocked');
    eq([card.question, card.options.map((o) => o.label), s.wf.resumable], ['Ktorý formát?', ['CSV', 'JSON'], false], 'question card');
    assert(!s.messages.some((m) => m.role === 'codeReviewer' || m.key === 'done'), 'the workflow does not continue without an answer');
    eq((await decide({ id: card.id, value: 'own', text: ' ' })).status, 409, 'empty answer');
    eq((await decide({ id: card.id, value: 'own', text: 'ANSWER: CSV' })).status, 200, 'answer');
    s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'check after completion');
    const again = calls()[before];
    assert(again.write && again.prompt.includes('ANSWER: CSV') && again.prompt.includes('Ktorý formát?') && again.prompt.includes('už raz bežal') && again.sid, 'the same step continues with the answer');
    eq(calls().slice(before).map((c) => c.role), ['implement', 'codereview', 'triage'], 'order');
    await decide({ id: lastCard(s, 'question').id, value: '0' });
    s = await waitFor((s) => idle(s) && s.wf.done && s, 8000, 'done');
    eq(donePill(s).params.files.map((f) => f.path), ['impl.txt'], 'changes of both attempts');
  });

  await test('A question during fixes pauses the workflow; it can also be ended', async () => {
    ctrl({ scenario: 'askfix' });
    let r = await toDone('question2');
    await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
    let s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'question from triage');
    await decide({ id: lastCard(s, 'question').id, value: '0' });
    s = await waitFor((s) => idle(s) && lastCard(s, 'blocked') && s, 8000, 'question during fixes');
    eq([lastCard(s, 'blocked').phase, s.wf.done], ['fix', false], 'waiting');
    await decide({ id: lastCard(s, 'blocked').id, value: 'end' });
    s = await waitFor((s) => idle(s) && s.wf.done && s, 8000, 'ended with a done card');
    assert(donePill(s).params.files.length === 1 && donePill(s).params.undo, 'changes can be committed or reverted');
    eq(donePill(s).params.review, 'pending', 'the check did not finish');
  });

  await test('Agent without a status block: one repair prompt, then it continues', async () => {
    ctrl({ scenario: 'noblock' });
    const before = calls().length;
    const r = await toDone('no-block');
    eq(calls().slice(before).map((c) => c.role), ['author', 'implement', 'repair'], 'order');
    eq(r.s.messages.find((m) => m.role === 'implementing').invalid, false, 'no error');
    eq(r.done.params.unconfirmed, true, 'the card admits unconfirmed completion');
  });

  await test('A stopped workflow can be finished and sees the changes of both attempts', async () => {
    ctrl({ scenario: 'agree', delay: 400, touch: ['first.txt'] });
    await post('/api/new');
    const proj = path.join(TMP, 'resume');
    fs.mkdirSync(proj, { recursive: true });
    const git = (...a) => execFileSync('git', a, { cwd: proj }).toString();
    git('init', '-q'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t'); git('config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(proj, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-qm', 'init');
    await post('/api/project', { path: proj });
    await msg('Úloha.', ['cl']);
    let s = await waitFor(done(1), 8000, 'proposal');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    // The first attempt writes a file and then we stop it.
    await waitFor((s) => s.busy.cl && fs.existsSync(path.join(proj, 'first.txt')), 8000, 'running');
    await post('/api/stop');
    s = await waitFor((s) => idle(s) && s.wf.resumable && s, 8000, 'stopped');
    await stopServer(server);
    server = await startServer();
    eq((await state()).wf.resumable, true, 'also after restart');
    ctrl({ scenario: 'agree', touch: ['second.txt'] });
    const before = calls().length;
    eq((await post('/api/resume')).status, 200, 'continue');
    eq((await post('/api/resume')).status, 409, 'not a second time');
    s = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'done');
    assert(calls()[before].write && calls()[before].prompt.includes('už raz bežal'), 'the agent knows it continues');
    eq(donePill(s).params.files.map((f) => f.path).sort(), ['first.txt', 'second.txt'], 'files from both attempts');
    assert(s.messages.some((m) => m.key === 'resumed'), 'notice');
    eq((await post('/api/resume')).status, 409, 'finished workflow');
  });

  await test('A message written during a task belongs to it; a stopped review continues', async () => {
    ctrl({ scenario: 'agree', delay: 800 });
    await post('/api/new');
    await msg('Úloha.', ['cl']);
    await waitFor(done(1), 8000, 'proposal');
    await reviewBy('cx');
    await waitFor((s) => s.busy.cx, 4000, 'reviewing');
    await post('/api/stop');
    await waitFor((s) => idle(s) && s.wf.resumable, 4000, 'stopped');
    ctrl({ scenario: 'agree' });
    let n0 = calls().length;
    await msg('NOTE-BEFORE', ['cl']);
    let st = await waitFor((s) => idle(s) && calls().length > n0 && s.messages[s.messages.length - 1].status === 'done' && s, 8000, 'answer');
    eq([calls()[n0].role, calls()[n0].write, st.messages[st.messages.length - 1].reply, st.wf.resumable], ['free', false, 'answer', true], 'the agent answers, the task stays stopped');
    const before = calls().length;
    await post('/api/resume');
    let s = await waitFor((s) => idle(s) && lastCard(s, 'decision') && s, 8000, 'decision card');
    assert(calls()[before].role === 'review' && calls()[before].prompt.includes('NOTE-BEFORE'), 'the reviewer sees it');
    n0 = calls().length;
    await msg('NOTE-CARD', ['cx']);
    st = await waitFor((s) => idle(s) && calls().length > n0 && s.messages[s.messages.length - 1].status === 'done' && s, 8000, 'answer during a card');
    eq([calls()[n0].role, lastCard(st, 'decision').picked], ['free', null], 'the card stays valid');
    const n = calls().length;
    await decide({ id: lastCard(s, 'decision').id, value: 'cl' });
    s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'question');
    assert(['implement', 'codereview', 'triage'].every((role) => calls().slice(n).find((c) => c.role === role).prompt.includes('NOTE-CARD')), 'later steps see it');
    await decide({ id: lastCard(s, 'question').id, value: '0' });
    await waitFor((s) => idle(s) && s.wf.done, 8000, 'done');
    const roles = calls().slice(n).map((c) => `${c.role}:${c.write}`);
    eq(roles, ['implement:true', 'codereview:false', 'triage:false', 'fix:true', 'recheck:false'], 'one check after the fixes');
    assert(calls().slice(n).find((c) => c.role === 'fix').prompt.includes('NOTE-CARD'), 'the fixes too');
    assert(calls().slice(n).find((c) => c.role === 'implement').prompt.includes('Otázky a bežný rozhovor nie sú pokyny'), 'questions are not instructions');
  });

  await test('An unfixed and a skipped serious finding show on the done card', async () => {
    for (const [scenario, name, calledRecheck] of [['unfixed', 'open1', true], ['nofix', 'open2', false]]) {
      ctrl({ scenario });
      const r = await toDone(name);
      const before = calls().length;
      await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
      let s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'question');
      await decide({ id: lastCard(s, 'question').id, value: '0' });
      s = await waitFor((s) => idle(s) && s.wf.done && s, 8000, 'done');
      const left = scenario === 'nofix' ? ['F1:unfixed:high', 'F3:nochange:medium'] : ['F1:unfixed:high'];
      eq(donePill(s).params.open.map((o) => `${o.id}:${o.why}:${o.severity}`), left, scenario);
      eq(donePill(s).params.review, 'done', scenario + ' checked');
      eq(calls().slice(before).some((c) => c.role === 'recheck'), calledRecheck, scenario + ' fix check');
    }
    // A skipped serious finding does not disappear silently.
    ctrl({ scenario: 'skiphigh' });
    const r = await toDone('open3');
    await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
    const s = await waitFor((s) => idle(s) && s.wf.done && donePill(s).params.open && s, 8000, 'done');
    eq(donePill(s).params.open.map((o) => [o.id, o.why, o.reason]), [['F1', 'skipped', 'Nie je to chyba.']], 'skipped');
    ctrl({ scenario: 'agree' });
  });

  await test('Revert changes: state before the task, own work stays', async () => {
    const files = ['clean.txt', 'in-progress.txt', 'my new.txt', 'created.txt', '.env', '.gitignore'];
    ctrl({ scenario: 'agree', touch: files });
    const r = await toDone('revert', (git, p) => {
      fs.writeFileSync(path.join(p, 'clean.txt'), 'čistý\n'); fs.writeFileSync(path.join(p, 'in-progress.txt'), 'v1\n');
      fs.writeFileSync(path.join(p, '.gitignore'), '.env\n'); git('add', '.'); git('commit', '-qm', 'subory');
      fs.writeFileSync(path.join(p, 'in-progress.txt'), 'moja rozpracovaná zmena\n');
      fs.writeFileSync(path.join(p, 'my new.txt'), 'môj nový súbor\n');
      fs.writeFileSync(path.join(p, '.env'), 'SECRET\n');
    });
    const at = (f) => path.join(r.proj, f);
    const pill = r.done;
    assert(pill.params.undo && pill.params.undoFiles.length >= 4, 'revert offered');
    // A file changed after the task: nothing is reverted.
    const kept = read(at('clean.txt'));
    fs.writeFileSync(at('clean.txt'), 'upravil som neskôr\n');
    let res = await post('/api/undo', { id: pill.id });
    eq([res.status, res.json.error, res.json.detail], [409, 'undoChanged', 'clean.txt'], 'refused');
    assert(read(at('in-progress.txt')) !== 'moja rozpracovaná zmena\n', 'nothing was reverted');
    fs.writeFileSync(at('clean.txt'), kept);
    res = await post('/api/undo', { id: pill.id });
    eq(res.status, 200, 'revert: ' + res.text);
    eq([read(at('clean.txt')), read(at('in-progress.txt')), read(at('my new.txt')), read(at('.gitignore'))], ['čistý\n', 'moja rozpracovaná zmena\n', 'môj nový súbor\n', '.env\n'], 'original content');
    eq([fs.existsSync(at('created.txt')), fs.existsSync(at('.env'))], [false, true], 'new one deleted, ignored one kept');
    eq(r.git('status', '--porcelain', '--', 'clean.txt').trim(), '', 'git unchanged');
    const m = (await state()).messages.find((x) => x.id === pill.id);
    eq([m.params.undo, m.params.files, m.params.undone.count > 0], [undefined, undefined, true], 'card after revert');
    eq((await post('/api/undo', { id: pill.id })).status, 409, 'not a second time');
    // No reverting after a commit.
    ctrl({ scenario: 'agree' });
    const c = await toDone('revert2');
    await post('/api/commit', { id: c.done.id, message: 'commit' });
    eq((await post('/api/undo', { id: c.done.id })).status, 409, 'after commit');
    eq(fs.readdirSync(path.join(HOME_DIR, 'undo')).filter((n) => n.endsWith('-' + c.done.id)).length, 0, 'no backup');
  });

  await test('Revert changes: not offered after a manual edit between done and the check', async () => {
    for (const [name, edited] of [['revert3', true], ['revert4', false]]) {
      ctrl({ scenario: 'agree' });
      const r = await toDone(name);
      if (edited) fs.appendFileSync(path.join(r.proj, 'impl.txt'), 'moja úprava\n');
      await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
      let s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'question');
      await decide({ id: lastCard(s, 'question').id, value: '0' });
      s = await waitFor((s) => idle(s) && s.wf.done && s, 8000, 'done');
      const d = donePill(s);
      eq(!!d.params.undo, !edited, name);
      if (!edited) {
        eq((await post('/api/undo', { id: d.id })).status, 200, 'revert after fixes');
        eq(fs.existsSync(path.join(r.proj, 'impl.txt')), false, 'new file deleted');
      }
    }
  });

  await test('Long silent agent: warning, wait, disappears after an answer', async () => {
    await stopServer(server);
    server = await startServer({ DUO_IDLE_MS: '300' });
    ctrl({ scenario: 'agree', delay: 2500 });
    await post('/api/new');
    await msg('Dlhá úloha.', ['cx']);
    let s = await waitFor((s) => s.messages.find((m) => m.kind === 'agent' && m.idle) && s, 4000, 'warning');
    const m = s.messages.find((x) => x.kind === 'agent');
    eq([m.status, (await post('/api/wait', { id: m.id })).status], ['running', 200], 'the agent keeps running');
    eq((await state()).messages.find((x) => x.id === m.id).idle, 0, 'disappears after Wait');
    s = await waitFor((s) => idle(s) && s, 15000, 'finished');
    eq([s.messages.find((x) => x.id === m.id).idle || 0, (await post('/api/wait', { id: m.id })).status], [0, 409], 'after the end');
    ctrl({ scenario: 'agree' });
    await stopServer(server);
    server = await startServer();
  });

  await test('Missing CLI → error in the chat', async () => {
    await stopServer(server);
    const fakeHome = path.join(TMP, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    server = await startServer({ HOME: fakeHome, USERPROFILE: fakeHome, APPDATA: fakeHome, LOCALAPPDATA: fakeHome, PATH: process.platform === 'win32' ? fakeHome : '/usr/bin:/bin', DUO_BIN_DIR: path.join(TMP, 'empty') });
    const start = (await state()).messages.length;
    await msg('Ahoj', ['cx']);
    const s = await waitFor((s) => idle(s) && since(s, start).some((m) => m.errKey) && s, 5000, 'error');
    eq(since(s, start).find((m) => m.errKey).errKey, 'notFoundCx', 'message');
    const h = (await req('GET', '/api/health')).json;
    eq(h.codex.ok, false, 'health codex not found');
  });

  await stopServer(server);
  const ok = results.filter((r) => r[0]).length;
  console.log(`\n${ok} of ${results.length} tests passed.`);
  process.exit(ok === results.length ? 0 : 1);
})().catch(async (e) => {
  console.error(e);
  await stopServer(server);
  process.exit(1);
});
