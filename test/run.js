'use strict';
// Testy DUO s náhradnými CLI (test/bin). Spustenie: node test/run.js
// Nepoužíva skutočné claude ani codex a nemení žiadny skutočný projekt.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// Testy bežia na inom porte ako aplikácia, aby sa nikdy nepripojili k bežiacemu DUO.
const PORT = Number(process.env.DUO_TEST_PORT) || 4599;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-test-'));
// Dočasný priečinok sa po skončení vždy zmaže (aj pri chybe).
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* ostane v dočasných súboroch */ } });
const HOME_DIR = path.join(TMP, 'duo-home');
const PROJ = path.join(TMP, 'projekt');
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
    const p = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const t = setTimeout(() => reject(new Error('server sa nespustil: ' + out)), 5000);
    p.stdout.on('data', (d) => { out += d; if (/už beží/.test(out)) { clearTimeout(t); reject(new Error('port ' + PORT + ' je obsadený')); } else if (/beží na/.test(out)) { clearTimeout(t); resolve(p); } });
    p.stderr.on('data', (d) => { out += d; process.stderr.write('[server] ' + d); });
    p.on('exit', (c) => { clearTimeout(t); if (!/beží na/.test(out)) reject(new Error('server skončil ' + c + ': ' + out)); });
  });
}
function stopServer(p) {
  return new Promise((r) => { if (!p || p.exitCode !== null) return r(); p.on('exit', r); p.kill('SIGTERM'); });
}

function req(method, p, body, headers = {}, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host, port: PORT, method, path: p, headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch { /* nie JSON */ } resolve({ status: res.statusCode, json: j, text: d }); });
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
  throw new Error('čas vypršal: ' + what + '\n        wf=' + JSON.stringify(s && s.wf) + ' busy=' + JSON.stringify(s && s.busy) + '\n        ' + tail.join('\n        '));
}
const idle = (s) => !s.busy.cl && !s.busy.cx && !s.messages.some((m) => m.kind === 'agent' && m.status === 'running');
const since = (s, n) => s.messages.slice(n);
const sysTexts = (ms) => ms.filter((m) => m.kind === 'sys').map((m) => m.key);
const lastCard = (s, ctype) => [...s.messages].reverse().find((m) => m.kind === 'card' && m.ctype === ctype && (!m.picked || m.ctype === 'summary'));

function assert(c, m) { if (!c) throw new Error(m); }
function eq(a, b, m) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: očakávané ${JSON.stringify(b)}, je ${JSON.stringify(a)}`); }

async function test(name, fn) {
  try { await fn(); results.push([true, name]); console.log('  ✓ ' + name); }
  catch (e) { results.push([false, name, e.message]); console.log('  ✗ ' + name + '\n      ' + e.message); }
}

// Zmena projektu tam a späť otvorí nový prázdny chat bez postupu a relácií.
async function reset() {
  const p2 = path.join(TMP, 'projekt2');
  fs.mkdirSync(p2, { recursive: true });
  assert((await req('POST', '/api/project', { path: p2 })).status === 200, 'projekt 2');
  assert((await state()).wf.active === false, 'postup resetovaný');
  await setProject();
}

// Klik na „Dať posúdiť …“ pod poslednou odpoveďou druhého agenta.
async function reviewBy(r) {
  const a = r === 'cx' ? 'cl' : 'cx';
  const s = await state();
  const m = [...s.messages].reverse().find((x) => x.kind === 'agent' && x.agent === a && x.role === '' && x.status === 'done');
  assert(m, 'chýba odpoveď na posúdenie');
  const res = await req('POST', '/api/review', { id: m.id });
  assert(res.status === 200, 'posúdenie: ' + res.text);
}

async function setProject() {
  const r = await req('POST', '/api/project', { path: PROJ });
  assert(r.status === 200, 'projekt: ' + r.text);
}

(async () => {
  console.log('DUO testy (dočasný priečinok ' + TMP + ')\n');
  ctrl({ scenario: 'agree' });
  server = await startServer();

  await test('1. Server počúva iba na 127.0.0.1 (test na porte ' + PORT + ', predvolený 4545)', async () => {
    const lsof = execFileSync('lsof', ['-nP', '-a', '-p', String(server.pid), '-iTCP', '-sTCP:LISTEN']).toString();
    assert(lsof.includes('127.0.0.1:' + PORT), 'lsof: ' + lsof);
    assert(!/\*:\d+|0\.0\.0\.0|\[::\]/.test(lsof), 'počúva aj na iných adresách: ' + lsof);
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (lan) {
      const err = await req('GET', '/api/state', null, {}, lan.address).then(() => null, (e) => e);
      assert(err && err.code === 'ECONNREFUSED', 'dostupný cez ' + lan.address);
    }
  });

  await test('2. Origin http://example.com → 403 (aj zlý Host)', async () => {
    eq((await req('GET', '/api/state', null, { Origin: 'http://example.com' })).status, 403, 'GET');
    eq((await req('POST', '/api/message', { text: 'x', to: ['cl'] }, { Origin: 'http://example.com' })).status, 403, 'POST');
    eq((await req('GET', '/api/state', null, { Host: 'evil.example:' + PORT })).status, 403, 'Host');
    eq((await req('GET', '/api/state', null, { Origin: `http://localhost:${PORT}` })).status, 200, 'povolený origin');
    eq((await req('GET', '/api/state', null, { Origin: `http://127.0.0.1:${PORT}` })).status, 200, 'povolený origin');
  });

  await test('3. Náhradné CLI sa používajú (health)', async () => {
    const h = (await req('GET', '/api/health')).json;
    eq(h.claude, { ok: true, version: '9.9.1' }, 'claude');
    eq(h.codex, { ok: true, version: '0.99.0' }, 'codex');
    await setProject();
  });

  let n0 = 0;
  await test('5. Celý postup so zhodou → rozhodnutie → implementácia → review → otázka → hotovo', async () => {
    ctrl({ scenario: 'agree' });
    await msg('Chcem export do CSV.', ['cl']);
    let s = await waitFor((s) => idle(s) && s.messages.some((m) => m.kind === 'agent' && m.status === 'done') && s, 8000, 'návrh');
    eq(s.wf.active, false, 'prvá správa je rozhovor bez fáz');
    eq(s.messages.find((m) => m.kind === 'agent').role, '', 'bez roly');
    await reviewBy('cx');
    s = await waitFor((s) => lastCard(s, 'decision') && s, 8000, 'karta rozhodnutia');
    eq(s.wf.step, 3, 'fáza Implementácia');
    const review = s.messages.find((m) => m.role === 'reviewer');
    eq(review.agent, 'cx', 'posudzovateľ je Codex');
    eq(review.data.items.map((i) => i.chip), ['ok'], 'čipy posudku');
    assert(!sysTexts(s.messages).includes('discStart'), 'pri zhode nemá byť diskusia');
    const card = lastCard(s, 'decision');
    eq(card.options.map((o) => o.v), ['cl', 'cx'], 'tlačidlá');
    eq((await decide({ id: card.id, value: 'cl' })).status, 200, 'rozhodnutie');
    eq((await decide({ id: card.id, value: 'cx' })).status, 409, 'druhé kliknutie sa odmietne');
    s = await waitFor((s) => lastCard(s, 'question') && idle(s) && s, 8000, 'otázka');
    const roles = s.messages.filter((m) => m.kind === 'agent').map((m) => `${m.agent}:${m.role}`);
    eq(roles, ['cl:author', 'cx:reviewer', 'cl:implementing', 'cx:codeReviewer', 'cl:triaging'], 'poradie rolí');
    const impl = s.messages.find((m) => m.role === 'implementing');
    eq(impl.diff, [{ path: 'impl.txt', add: 2, del: 0, isNew: true }], 'súhrn zmien');
    const sy = sysTexts(s.messages);
    assert(s.messages.some((m) => m.key === 'permission' && m.params.a === 'cl'), 'pill povolenie');
    assert(s.messages.some((m) => m.key === 'toReviewer' && m.params.a === 'cx'), 'pill code reviewer');
    eq(s.wf.step, 5, 'fáza Opravy');
    n0 = s.messages.length;
  });

  await test('8. Code review: triedenie fix / skip / ask a otázka používateľovi', async () => {
    let s = await state();
    const cr = s.messages.find((m) => m.role === 'codeReviewer');
    eq(cr.data.items.map((i) => i.chip), ['sev:high', 'sev:low', 'sev:medium'], 'závažnosť');
    eq(cr.data.items[0].text, 'impl.txt:1 – Chýba escapovanie.', 'detail nálezu');
    const tr = s.messages.find((m) => m.role === 'triaging');
    eq(tr.data.items.map((i) => i.chip), ['tri:fix', 'tri:skip', 'tri:ask'], 'čipy triedenia');
    const q = lastCard(s, 'question');
    eq(q.question, 'Má mať export limit?', 'otázka');
    eq(q.options.map((o) => o.label), ['Bez limitu', 'Limit 10 000'], 'voľby');
    eq((await decide({ id: q.id, value: '0' })).status, 200, 'odpoveď');
    s = await waitFor((s) => s.wf.done && idle(s) && s, 8000, 'hotovo');
    const fix = s.messages.find((m) => m.role === 'fixing');
    assert(fix && fix.agent === 'cl', 'opravuje Claude');
    const fixCall = calls().filter((c) => c.role === 'fix').pop();
    assert(fixCall.prompt.includes('F1') && fixCall.prompt.includes('Bez limitu') && !/- F2:/.test(fixCall.prompt), 'výzva na opravy');
    eq(sysTexts(s.messages).pop(), 'done', 'posledný pill');
    eq([s.wf.active, s.wf.step, s.wf.done], [true, 6, true], 'všetky fázy hotové');
  });

  await test('7. Iba implementujúci má právo zapisovať (acceptEdits / workspace-write)', async () => {
    const cs = calls();
    assert(cs.length >= 6, 'málo volaní');
    for (const c of cs) {
      const shouldWrite = c.role === 'implement' || c.role === 'fix';
      eq(c.write, shouldWrite, `${c.tool} ${c.role} zápis`);
      if (c.tool === 'claude') {
        assert(c.args.includes('-p') && c.args.includes('stream-json') && c.args.includes('--verbose'), 'príznaky claude');
        if (!shouldWrite) assert(c.args.some((a) => a.startsWith('--disallowedTools=') && a.includes('Edit') && a.includes('--output')), 'claude bez Edit');
        eq(c.args[c.args.indexOf('--permission-mode') + 1], shouldWrite ? 'acceptEdits' : 'dontAsk', 'režim práv');
      } else {
        eq(c.args.slice(0, 5), ['exec', '--json', '--skip-git-repo-check', '--sandbox', shouldWrite ? 'workspace-write' : 'read-only'], 'príznaky codex');
        assert(!c.args.includes('--full-auto'), 'bez --full-auto');
        if (c.sid) eq(c.args.indexOf('resume'), 5, 'resume až za príznakmi');
      }
      eq(c.cwd, fs.realpathSync(PROJ), 'cwd je projekt');
    }
  });

  await test('4. Prevod udalostí claude a codex', async () => {
    const s = await state();
    const author = s.messages.find((m) => m.role === 'author');
    eq(author.acts, ['read src/app.js', 'grep "export"'], 'claude tool_use → aktivita');
    assert(author.text.startsWith('## Návrh: export do CSV'), 'claude text');
    const cr = s.messages.find((m) => m.role === 'codeReviewer');
    eq(cr.acts, ['$ git status', '$ git diff'], 'codex command_execution → aktivita');
    assert(!cr.text.includes('```duo'), 'blok duo sa nezobrazuje');
    eq(cr.text, 'Našiel som 3 veci:', 'codex agent_message → text');
    assert(!s.messages.some((m) => m.err), 'varovanie item.type=error nie je chyba');
    const saved = readJson('chats', readJson('state.json').current + '.json');
    assert(saved.sessions.cl && saved.sessions.cx, 'session ID uložené');
    const cs = calls();
    const cx = cs.filter((c) => c.tool === 'codex');
    assert(cx.length > 1 && cx.slice(1).every((c) => c.sid === saved.sessions.cx), 'codex pokračuje v relácii (thread_id)');
    const cl = cs.filter((c) => c.tool === 'claude');
    assert(cl.length > 1 && cl.slice(1).every((c) => c.sid === saved.sessions.cl), 'claude --resume session_id');
    const { claudeActivity, commandActivity } = require('../server.js');
    eq(claudeActivity('Edit', { file_path: '/x/a.js' }).label, 'editing', 'Edit');
    eq(claudeActivity('Write', { file_path: '/x/a.js' }).label, 'creating', 'Write');
    eq(commandActivity("/bin/zsh -lc 'npm test'"), { label: 'testing', detail: '$ npm test' }, 'test');
    eq(commandActivity("/bin/bash -lc 'rg foo src'").label, 'searching', 'rg');
    eq(commandActivity("/bin/zsh -lc 'cat README.md math.js math.test.js package.json'").label, 'reading', 'cat s test v názve súboru');
    eq(commandActivity('ls -la && git ls-files | head -50').label, 'searching', 'ls');
    eq(commandActivity('node --test').label, 'testing', 'node --test');
    eq(commandActivity('cd app && npm run test').label, 'testing', 'npm run test');
    eq(commandActivity('node scripts/test-data.js').label, 'running', 'skript s test v názve');
  });

  await test('Markdown text sa prenáša bez úprav (HTML escapuje UI)', async () => {
    const s = await state();
    assert(s.messages.find((m) => m.role === 'author').text.includes('<b>x</b>'), 'surový text');
  });

  await test('5b. Diskusia so zhodou po 1 kole', async () => {
    ctrl({ scenario: 'converge' });
    await reset();
    const start = (await state()).messages.length;
    await msg('Nová funkcia.', ['cl']);
    await waitFor((s) => idle(s) && !s.wf.active && since(s, start).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'návrh');
    await reviewBy('cx');
    const s = await waitFor((s) => lastCard(s, 'decision') && s, 8000, 'karta');
    const ms = since(s, start);
    const sy = sysTexts(ms);
    eq(sy, ['reviewStart', 'discStart', 'agreeAfter'], 'pilly');
    eq(ms.filter((m) => m.kind === 'sys').map((m) => m.params), [{ r: 'cx', a: 'cl' }, { n: 2, r: 1, max: 3 }, { r: 1 }], 'parametre pillov');
    const d = ms.filter((m) => m.role === 'discussion');
    eq(d.map((m) => m.agent), ['cl', 'cx'], 'najprv autor, potom posudzovateľ');
    eq(d[0].data.items.map((i) => i.id + ':' + i.chip), ['P1:ok', 'P2:no'], 'kolo 1 Claude');
    eq(d[1].data.items.map((i) => i.id + ':' + i.chip), ['P2:ok'], 'Codex dostane len otvorený bod');
    assert(d.every((m) => m.data.items.every((i) => i.prev === undefined)), 'stanovisko druhého sa neopakuje');
    eq(d.map((m) => m.text), ['', ''], 'iba tabuľka, bez opakovaného textu');
    assert(calls().filter((c) => c.role === 'discuss').pop().prompt.includes('najviac 2 vety'), 'výzva žiada stručnosť');
    assert(calls().filter((c) => c.role === 'review').pop().prompt.includes('najviac 2 vety'), 'stručný aj posudok');
    assert(calls().filter((c) => c.role === 'discuss').pop().prompt.includes('- P2 „Formát CSV“'), 'výzva len so sporným bodom');
  });

  await test('Správa druhému agentovi je iba rozhovor; posúdenie spustí tlačidlo', async () => {
    ctrl({ scenario: 'agree' });
    await reset();
    const start = (await state()).messages.length;
    const before = calls().length;
    await msg('Úloha.', ['cl']);
    await waitFor((s) => idle(s) && since(s, start).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'odpoveď');
    await msg('Čo si o tom myslíš?', ['cx']);
    let s = await waitFor((s) => idle(s) && since(s, start).filter((m) => m.kind === 'agent' && m.status === 'done').length === 2 && s, 8000, 'odpoveď Codexu');
    eq(calls().slice(before).filter((c) => c.role === 'review').length, 0, 'žiadne skryté posúdenie');
    eq(s.wf.active, false, 'bez fáz');
    const autor = since(s, start).find((m) => m.agent === 'cl');
    await reviewBy('cx');
    s = await waitFor((s) => since(s, start).some((m) => m.ctype === 'decision') && idle(s) && s, 8000, 'posúdenie');
    const rv = calls().slice(before).filter((c) => c.role === 'review');
    assert(rv.length === 1 && rv[0].tool === 'codex', 'posúdenie po kliknutí');
    eq((await req('POST', '/api/review', { id: autor.id })).status, 409, 'odpoveď s rolou Autor sa znova posúdiť nedá');
  });

  await test('Zadanie obom → obaja odpovedia → správa jednému = posúdenie odpovede druhého', async () => {
    ctrl({ scenario: 'agree' });
    await reset();
    const start = (await state()).messages.length;
    const before = calls().length;
    await msg('Navrhnite export do CSV.', ['cl', 'cx']);
    let s = await waitFor((s) => idle(s) && since(s, start).filter((m) => m.kind === 'agent' && m.status === 'done').length === 2 && s, 8000, 'dve odpovede');
    eq(s.wf.active, false, 'zatiaľ bez fáz');
    const auth = calls().slice(before).filter((c) => c.role === 'author');
    eq(auth.map((c) => c.tool).sort(), ['claude', 'codex'], 'obaja dostali zadanie');
    assert(auth.every((c) => c.prompt.includes('Rovnakú správu dostal aj druhý agent')), 'vedia o sebe');
    await reviewBy('cx');
    s = await waitFor((s) => since(s, start).some((m) => m.ctype === 'decision') && idle(s) && s, 8000, 'karta rozhodnutia');
    const rv = calls().slice(before).filter((c) => c.role === 'review');
    eq(rv.map((c) => c.tool), ['codex'], 'posudzuje ten, komu ide správa');
    assert(rv[0].prompt.includes('Agent Claude napísal') && rv[0].prompt.includes('Autor: claude') && !rv[0].prompt.includes('Autor: codex'), 'posudzuje odpoveď druhého agenta');
    assert(rv[0].prompt.includes('aj vlastný návrh'), 'pripomenie vlastný návrh');
    const roles = since(s, start).filter((m) => m.kind === 'agent').map((m) => `${m.agent}:${m.role}`);
    eq(roles.sort(), ['cl:author', 'cx:', 'cx:reviewer'], 'roly');
    eq(s.wf.step, 3, 'fáza Implementácia');
  });

  await test('Zadanie obom → správa Claudovi = Claude posudzuje Codex', async () => {
    ctrl({ scenario: 'agree' });
    await reset();
    const start = (await state()).messages.length;
    const before = calls().length;
    await msg('Úloha pre oboch.', ['cl', 'cx']);
    await waitFor((s) => idle(s) && since(s, start).filter((m) => m.kind === 'agent' && m.status === 'done').length === 2, 8000, 'odpovede');
    await reviewBy('cl');
    const s = await waitFor((s) => since(s, start).some((m) => m.ctype === 'decision') && idle(s) && s, 8000, 'karta');
    const rv = calls().slice(before).filter((c) => c.role === 'review');
    assert(rv.length === 1 && rv[0].tool === 'claude' && rv[0].prompt.includes('Agent Codex napísal'), 'Claude posudzuje Codex');
    eq(since(s, start).filter((m) => m.role === 'author').map((m) => m.agent), ['cx'], 'autor je Codex');
  });

  await test('Zadanie obom, jeden zlyhá → pokračuje sa s odpoveďou druhého', async () => {
    ctrl({ scenario: 'cxfail' });
    await reset();
    const start = (await state()).messages.length;
    const before = calls().length;
    await msg('Úloha pre oboch.', ['cl', 'cx']);
    await waitFor((s) => idle(s) && since(s, start).filter((m) => m.kind === 'agent' && m.status !== 'running').length === 2, 8000, 'odpovede');
    ctrl({ scenario: 'agree' });
    await reviewBy('cx');
    const s = await waitFor((s) => since(s, start).some((m) => m.ctype === 'decision') && idle(s) && s, 8000, 'karta');
    const rv = calls().slice(before).filter((c) => c.role === 'review');
    assert(rv.length === 1 && rv[0].tool === 'codex' && rv[0].prompt.includes('Agent Claude napísal') && !rv[0].prompt.includes('aj vlastný návrh'), 'Codex posudzuje Claudov návrh ako pri zadaní jednému');
    assert(since(s, start).some((m) => m.agent === 'cx' && m.errKey === 'exitCode'), 'chyba Codexu je zobrazená');
  });

  await test('6. Diskusia bez zhody: stop po 3 kolách a prehľad', async () => {
    await reset();
    ctrl({ scenario: 'stuck' });
    const st2 = (await state()).messages.length;
    await msg('Ďalšia funkcia.', ['cl']);
    await waitFor((s) => idle(s) && !s.wf.active && since(s, st2).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'návrh');
    await reviewBy('cx');
    let s = await waitFor((s) => lastCard(s, 'summary') && idle(s) && s, 12000, 'prehľad');
    const ms = since(s, st2);
    eq(ms.filter((m) => m.role === 'discussion').length, 6, 'počet diskusných správ (3 kolá × 2)');
    eq(sysTexts(ms), ['reviewStart', 'discStart', 'round', 'round'], 'pilly kôl');
    const sum = lastCard(s, 'summary');
    eq(sum.n, 2, 'počet otvorených bodov');
    eq(sum.rows.map((r) => [r.id, r.cl, r.cx]), [['P1', 'claude trvá na svojom (P1).', 'codex trvá na svojom (P1).'], ['P2', 'claude trvá na svojom (P2).', 'codex trvá na svojom (P2).']], 'pozície');
    eq(s.wf.step, 2, 'fáza Diskusia');
    eq((await decide({ id: sum.id, row: 'P1', value: 'cl' })).status, 200, 'P1');
    s = await state();
    assert(!since(s, st2).some((m) => m.ctype === 'decision'), 'ešte nemá byť karta rozhodnutia');
    eq((await decide({ id: sum.id, row: 'P2', value: 'own', text: 'Oddeľovač ;' })).status, 200, 'P2');
    s = await waitFor((s) => since(s, st2).some((m) => m.ctype === 'decision') && s, 4000, 'karta rozhodnutia');
    eq(lastCard(s, 'summary').rows.map((r) => r.picked), ['cl', 'own'], 'rozhodnutia uložené');
    // Rozhodnutia idú implementujúcemu.
    ctrl({ scenario: 'agree' });
    await decide({ id: lastCard(s, 'decision').id, value: 'cx' });
    await waitFor((s) => lastCard(s, 'question'), 8000, 'otázka');
    const ic = calls().filter((c) => c.role === 'implement').pop();
    assert(ic.tool === 'codex' && ic.prompt.includes('Oddeľovač ;') && ic.prompt.includes('podľa agenta Claude'), 'rozhodnutia vo výzve implementujúcemu');
    await req('POST', '/api/stop', {});
  });

  await test('9. Neplatný blok duo: jedna opravná výzva, potom stop', async () => {
    ctrl({ scenario: 'invalid' });
    const before = calls().length;
    await reset();
    const start = (await state()).messages.length;
    ctrl({ scenario: 'agree' });
    await msg('Úloha.', ['cl']);
    await waitFor((s) => idle(s) && since(s, start).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'návrh');
    ctrl({ scenario: 'invalid' });
    await reviewBy('cx');
    const s = await waitFor((s) => idle(s) && since(s, start).some((m) => m.role === 'reviewer' && m.status === 'done') && s, 8000, 'posudok');
    const rv = since(s, start).find((m) => m.role === 'reviewer');
    eq(rv.invalid, true, 'označené ako neplatné');
    eq(rv.text, 'Posudok bez platného bloku.', 'text odpovede je zobrazený');
    const cs = calls().slice(before);
    eq(cs.filter((c) => c.role === 'repair').length, 1, 'práve jedna opravná výzva');
    eq(cs.filter((c) => c.role === 'repair')[0].tool, 'codex', 'oprava ide tomu istému agentovi');
    await sleep(200);
    const s2 = await state();
    assert(!sysTexts(since(s2, start)).includes('discStart'), 'automatika sa zastavila');
    eq(s2.messages.length, s.messages.length, 'nič ďalšie sa nespustilo');
  });

  await test('Zastaviť: ukončí proces a automatiku, pill „Zastavené“', async () => {
    await reset();
    ctrl({ scenario: 'agree', delay: 400 });
    const start = (await state()).messages.length;
    await msg('Pomalá úloha.', ['cl']);
    await waitFor((s) => s.busy.cl, 4000, 'beží');
    await req('POST', '/api/stop', {});
    const s = await waitFor((s) => idle(s) && s, 4000, 'zastavené');
    const ms = since(s, start);
    eq(ms.find((m) => m.kind === 'agent').status, 'stopped', 'správa zastavená');
    eq(sysTexts(ms), ['stopped'], 'pill');
  });

  await test('Správa počas automatického kroku ho zastaví', async () => {
    ctrl({ scenario: 'stuck', delay: 0 });
    await reset();
    const start = (await state()).messages.length;
    await msg('Úloha.', ['cl']);
    await waitFor((s) => idle(s) && since(s, start).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'návrh');
    ctrl({ scenario: 'stuck', delay: 400 });
    await reviewBy('cx');
    await waitFor((s) => since(s, start).some((m) => m.role === 'discussion' && m.status === 'running'), 8000, 'diskusia beží');
    ctrl({ scenario: 'stuck', delay: 0 });
    await msg('Počkaj, zmena.', ['cx']);
    // Prerušená diskusia: na správu odpovie vybraný agent, úloha sa dá dokončiť.
    const s = await waitFor((s) => idle(s) && since(s, start).filter((m) => m.kind === 'agent' && m.role === '' && m.status === 'done').length === 1 && since(s, start).some((m) => m.role === 'discussion') && s, 8000, 'odpoveď po prerušení');
    const ms = since(s, start);
    eq(ms.filter((m) => m.role === 'discussion').map((m) => m.status), ['stopped'], 'diskusia zastavená');
    eq(ms.filter((m) => m.kind === 'agent').pop().agent, 'cx', 'správa išla vybranému agentovi');
    eq(s.wf.halted, true, 'postup je zastavený');
    await sleep(300);
    assert(!since(await state(), start).some((m) => m.ctype === 'summary'), 'prehľad sa nezobrazil');
  });

  await test('Prepínač jazyka: agenti dostávajú výzvy v zvolenom jazyku', async () => {
    ctrl({ scenario: 'agree' });
    await reset();
    eq((await req('POST', '/api/lang', { lang: 'xx' })).status, 400, 'neplatný jazyk');
    eq((await req('POST', '/api/lang', { lang: 'en' })).json.lang, 'en', 'nastavená angličtina');
    eq((await state()).lang, 'en', 'jazyk v stave');
    const before = calls().length;
    const start = (await state()).messages.length;
    await msg('Task.', ['cl']);
    await waitFor((s) => idle(s) && since(s, start).some((m) => m.kind === 'agent' && m.status === 'done'), 8000, 'odpoveď');
    await reviewBy('cx');
    await waitFor((s) => since(s, start).some((m) => m.ctype === 'decision') && idle(s), 8000, 'posúdenie');
    const cs = calls().slice(before);
    assert(cs.find((c) => c.role === 'author').prompt.includes('Write in English'), 'návrh po anglicky');
    const rvEn = cs.find((c) => c.role === 'review').prompt;
    assert(rvEn.includes('in the role REVIEWER') && rvEn.includes("The user's request") && rvEn.includes('Task.'), 'posúdenie po anglicky so zadaním');
    eq((await req('POST', '/api/lang', { lang: 'sk' })).json.lang, 'sk', 'späť slovenčina');
  });

  await test('Screenshot v správe: uloží sa, Codex ho dostane cez --image, Claude cez cestu v texte', async () => {
    ctrl({ scenario: 'agree' });
    await reset();
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    eq((await req('POST', '/api/upload', { data: 'data:text/plain;base64,aGk=' })).status, 400, 'iný typ ako obrázok sa odmietne');
    const up = await req('POST', '/api/upload', { data: png });
    assert(up.status === 200 && /^[a-f0-9]{24}\.png$/.test(up.json.id), 'nahratie: ' + up.text);
    const file = path.join(HOME_DIR, 'uploads', up.json.id);
    assert(fs.existsSync(file), 'súbor v data/uploads');
    const g = await new Promise((r) => http.get({ host: '127.0.0.1', port: PORT, path: '/uploads/' + up.json.id }, (res) => { res.resume(); r(res); }));
    eq([g.statusCode, g.headers['content-type']], [200, 'image/png'], 'obrázok sa dá zobraziť');
    eq((await req('GET', '/uploads/../state.json')).status, 404, 'iné súbory sa cez /uploads nedajú čítať');
    const before = calls().length;
    const start = (await state()).messages.length;
    await req('POST', '/api/message', { text: '', to: ['cl', 'cx'], images: [up.json.id, 'zly.png'] });
    const s = await waitFor((s) => idle(s) && since(s, start).filter((m) => m.kind === 'agent' && m.status === 'done').length === 2 && s, 8000, 'odpovede');
    eq(since(s, start)[0].images, [up.json.id], 'správa má obrázok (neplatné id vynechané)');
    assert(since(s, start)[0].text.length > 0, 'prázdny text s obrázkom dostane predvolený text');
    const cs = calls().slice(before);
    const cx = cs.find((c) => c.tool === 'codex');
    assert(cx.args.includes('--image=' + fs.realpathSync(file)) || cx.args.includes('--image=' + file), 'codex --image: ' + cx.args.join(' '));
    const cl = cs.find((c) => c.tool === 'claude');
    assert(cl.args.some((a) => a.startsWith('--add-dir=')) && cl.prompt.includes(file) && cl.prompt.includes('nástrojom Read'), 'claude: prístup k priečinku a cesta vo výzve');
    const id = (await state()).chat;
    await req('POST', '/api/new', {});
    assert(fs.existsSync(file), 'Nový chat obrázky ponechá');
    eq((await post('/api/delete', { id })).status, 200, 'zmazanie chatu');
    assert(!fs.existsSync(file), 'zmazanie chatu zmaže obrázky');
  });

  await test('10. Obnovenie stránky a reštart servera: celá história', async () => {
    ctrl({ scenario: 'agree', delay: 500 });
    const s1 = await state();
    // SSE snímka obsahuje celú históriu
    const snap = await new Promise((resolve, reject) => {
      const r = http.get({ host: '127.0.0.1', port: PORT, path: '/api/events' }, (res) => {
        let d = '';
        res.on('data', (c) => { d += c; const m = d.match(/data: (.*)\n\n/); if (m) { r.destroy(); resolve(JSON.parse(m[1])); } });
      });
      r.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
    });
    eq(snap.messages.length, s1.messages.length, 'SSE snímka');
    await msg('Úloha počas reštartu.', ['cl']);
    await waitFor((s) => s.busy.cl, 4000, 'beží');
    await sleep(300);
    const before = await state();
    await stopServer(server);
    server = await startServer();
    const after = await state();
    eq(after.messages.length, before.messages.length, 'počet správ po reštarte');
    eq(after.messages.map((m) => m.id), before.messages.map((m) => m.id), 'tie isté správy');
    const last = after.messages.filter((m) => m.kind === 'agent').pop();
    eq(last.status, 'stopped', 'bežiaca správa je po reštarte zastavená');
    eq(after.project, PROJ, 'projekt zachovaný');
    ctrl({ scenario: 'agree', delay: 0 });
  });

  const done = (n) => (s) => idle(s) && s.messages.filter((m) => m.kind === 'agent' && m.status === 'done').length === n && s;
  let first, second;
  await test('História: nový chat uloží doterajší a otvorí prázdny', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await msg('Prvý chat.', ['cl']);
    first = (await waitFor(done(1), 8000, 'odpoveď')).chat;
    eq((await post('/api/new')).status, 200, 'POST /api/new');
    const s = await state();
    eq([s.messages.length, s.wf.active, s.project], [0, false, PROJ], 'prázdny chat, rovnaký projekt');
    assert(s.chat !== first, 'nové id');
    const item = s.chats.find((c) => c.id === first);
    eq([item.title, item.name, item.waiting], ['Prvý chat.', 'projekt', false], 'položka v histórii');
    assert(!s.chats.some((c) => c.id === s.chat), 'prázdny chat v zozname nie je');
    await post('/api/new');
    eq((await state()).chat, s.chat, 'druhý Nový chat nad prázdnym nič nerobí');
  });

  await test('História: otvorenie chatu obnoví správy a relácie agentov', async () => {
    await msg('Druhý chat.', ['cl']);
    second = (await waitFor(done(1), 8000, 'odpoveď')).chat;
    eq((await state()).chats.map((c) => c.id).slice(0, 2), [second, first], 'najnovší hore');
    const sid = readJson('chats', first + '.json').sessions.cl;
    eq((await post('/api/open', { id: first })).status, 200, 'POST /api/open');
    let s = await state();
    eq([s.chat, s.messages[0].text], [first, 'Prvý chat.'], 'obsah prvého chatu');
    eq(s.chats.map((c) => c.id).slice(0, 2), [second, first], 'otvorenie nemení poradie');
    const before = calls().length;
    await msg('Pokračujeme.', ['cl']);
    s = await waitFor(done(2), 8000, 'pokračovanie');
    eq(calls().slice(before)[0].sid, sid, 'claude --resume relácie toho chatu');
    const ids = [first, second].flatMap((id) => readJson('chats', id + '.json').messages.map((m) => m.id));
    eq(new Set(ids).size, ids.length, 'čísla správ sú jedinečné');
    eq((await post('/api/open', { id: '../state' })).status, 409, 'neplatné id');
  });

  await test('História: prepnutie počas práce zastaví agenta a nič nepretečie do druhého chatu', async () => {
    ctrl({ scenario: 'agree', delay: 1500 });
    await msg('Dlhá úloha.', ['cl']);
    await waitFor((s) => s.busy.cl, 4000, 'beží');
    eq((await post('/api/open', { id: second })).status, 200, 'prepnutie');
    const s = await state();
    eq([s.chat, s.busy, s.messages.length], [second, { cl: false, cx: false }, 2], 'druhý chat bez cudzích správ');
    await sleep(600);
    eq((await state()).messages.length, 2, 'ani neskôr nič nepribudne');
    const old = readJson('chats', first + '.json').messages;
    eq(old.filter((m) => m.kind === 'agent').pop().status, 'stopped', 'zastavená odpoveď ostala v prvom chate');
    eq(old.pop().key, 'stopped', 'hlásenie Zastavené');
    ctrl({ scenario: 'agree', delay: 0 });
  });

  await test('História: čakajúce rozhodnutie funguje aj po návrate a po reštarte', async () => {
    await reviewBy('cx');
    await waitFor((s) => lastCard(s, 'decision') && idle(s), 8000, 'karta');
    await post('/api/new');
    eq((await state()).chats.find((c) => c.id === second).waiting, true, 'označenie čaká na rozhodnutie');
    await stopServer(server);
    server = await startServer();
    eq((await state()).chats.length >= 2, true, 'história po reštarte');
    await post('/api/open', { id: second });
    const card = lastCard(await state(), 'decision');
    eq((await decide({ id: card.id, value: 'cl' })).status, 200, 'rozhodnutie');
    await waitFor((s) => lastCard(s, 'question') && idle(s), 8000, 'implementácia pokračuje');
  });

  await test('História: zmena projektu začne nový chat, starý si svoj projekt pamätá', async () => {
    const p3 = path.join(TMP, 'projekt3');
    fs.mkdirSync(p3, { recursive: true });
    eq((await post('/api/project', { path: p3 })).status, 200, 'zmena projektu');
    let s = await state();
    eq([s.messages.length, s.project], [0, p3], 'nový chat v novom projekte');
    await post('/api/open', { id: second });
    s = await state();
    eq(s.project, PROJ, 'projekt chatu');
    fs.rmSync(p3, { recursive: true });
  });

  await test('História: zmazanie chatu (aj otvoreného)', async () => {
    eq((await post('/api/delete', { id: first })).status, 200, 'zmazanie');
    assert(!fs.existsSync(path.join(HOME_DIR, 'chats', first + '.json')), 'súbor zmazaný');
    eq((await post('/api/delete', { id: second })).status, 200, 'zmazanie otvoreného');
    const s = await state();
    eq([s.messages.length, s.chats.some((c) => c.id === first || c.id === second)], [0, false], 'prázdny chat');
    assert(!fs.existsSync(path.join(HOME_DIR, 'chats', second + '.json')), 'súbor sa neobnovil');
    eq((await post('/api/delete', { id: second })).status, 409, 'neexistujúci chat');
  });

  await test('História: starý state.json (jeden chat) sa presunie do histórie', async () => {
    await stopServer(server);
    const home = path.join(TMP, 'stary');
    fs.mkdirSync(home, { recursive: true });
    const old = { v: 1, seq: 2, project: PROJ, lang: 'en', sessions: { cl: 's-cl', cx: null }, wf: null, messages: [{ kind: 'user', to: ['cl'], text: 'Starý chat', id: 'm1', ts: 1000 }, { kind: 'agent', agent: 'cl', role: '', status: 'done', acts: [], text: 'Ahoj', id: 'm2', ts: 2000 }] };
    fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify(old));
    server = await startServer({ DUO_HOME: home });
    const s = await state();
    eq([s.lang, s.project, s.messages.length, s.chats.length, s.chats[0].title, s.chats[0].updated], ['en', PROJ, 2, 1, 'Starý chat', 2000], 'presunutý chat');
    const chat = JSON.parse(fs.readFileSync(path.join(home, 'chats', s.chat + '.json'), 'utf8'));
    eq([chat.sessions.cl, chat.messages.length], ['s-cl', 2], 'súbor chatu');
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
    eq([saved.v, saved.current, saved.messages], [2, s.chat, undefined], 'nový state.json');
  });

  await test('Výber priečinka (okno macOS) nastaví projekt', async () => {
    await stopServer(server);
    const picked = path.join(TMP, 'vybrany');
    fs.mkdirSync(picked, { recursive: true });
    server = await startServer({ DUO_FAKE_PICK: picked });
    const r = await req('POST', '/api/pick', {});
    eq([r.status, r.json.project], [200, picked], 'vybraný priečinok');
    await stopServer(server);
    server = await startServer({ DUO_FAKE_PICK: '' });
    const c = await req('POST', '/api/pick', {});
    eq([c.status, c.json.cancelled, (await state()).project], [200, true, picked], 'zrušenie nič nezmení');
  });

  await test('Terminál sa otvorí v priečinku otvoreného projektu', async () => {
    await stopServer(server);
    const opened = path.join(TMP, 'terminal.txt');
    server = await startServer({ DUO_FAKE_TERMINAL: opened });
    await setProject();
    eq((await post('/api/terminal', { path: '/etc' })).status, 200, 'POST /api/terminal');
    eq(fs.readFileSync(opened, 'utf8'), PROJ, 'priečinok projektu, nie z požiadavky');
  });

  await test('Panel Projekt: strom súborov a zmeny z gitu', async () => {
    const repo = path.join(TMP, 'repo');
    const w = (f, t) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t); };
    const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: repo });
    w('src/app.js', 'a\nb\nc\n'); w('src/old.js', 'x\n'); w('same.txt', 'rovnaké\n'); w('.gitignore', '.env\n'); w('.env', 'TAJNE=1\n');
    git('init', '-q'); git('add', '.'); git('commit', '-qm', 'init');
    w('src/app.js', 'a\nB\nc\n'); fs.rmSync(path.join(repo, 'src/old.js')); w('src/new súbor.js', '1\n2\n'); fs.writeFileSync(path.join(repo, 'obr.bin'), Buffer.from([1, 0, 2]));
    eq((await post('/api/project', { path: repo })).status, 200, 'projekt');
    const get = (p) => req('GET', p);
    const list = (await get('/api/files')).json;
    const by = Object.fromEntries(list.files.map((f) => [f.path, f]));
    eq([list.git, by['src/app.js'].status, by['src/app.js'].add, by['src/app.js'].del, by['src/old.js'].status, by['src/new súbor.js'].status, by['src/new súbor.js'].add, by['same.txt'].status], [true, 'M', 1, 1, 'D', 'A', 2, undefined], 'stavy súborov');
    assert(!by['.env'], 'ignorovaný súbor v zozname nie je');
    const diff = async (f) => (await get('/api/diff?path=' + encodeURIComponent(f)));
    eq((await diff('src/app.js')).json.rows.slice(1), [[' ', 1, 'a'], ['-', 2, 'b'], ['+', 2, 'B'], [' ', 3, 'c']], 'diff zmeneného');
    eq((await diff('src/new súbor.js')).json.rows, [['+', 1, '1'], ['+', 2, '2']], 'nový súbor');
    eq((await diff('src/old.js')).json.rows.slice(1), [['-', 1, 'x']], 'zmazaný súbor');
    eq((await diff('obr.bin')).json.binary, true, 'binárny');
    for (const bad of ['.env', '../duo-home/state.json', '/etc/hosts', 'same.txt', '']) eq((await diff(bad)).status, 400, 'odmietnuté: ' + bad);
    eq((await req('GET', '/api/files', null, { Origin: 'http://example.com' })).status, 403, 'cudzí origin');
  });

  await test('Panel Projekt: priečinok bez gitu sa prechádza po jednom', async () => {
    const plain = path.join(TMP, 'bezgitu');
    fs.mkdirSync(path.join(plain, 'dnu'), { recursive: true });
    fs.writeFileSync(path.join(plain, 'dnu', 'a.txt'), 'a');
    fs.symlinkSync('/etc', path.join(plain, 'von'));
    eq((await post('/api/project', { path: plain })).status, 200, 'projekt');
    const top = (await req('GET', '/api/files')).json;
    eq([top.git, top.files.map((f) => [f.path, !!f.dir]).sort()], [false, [['dnu', true], ['von', false]]], 'vrchná úroveň');
    eq((await req('GET', '/api/files?dir=dnu')).json.files.map((f) => f.path), ['dnu/a.txt'], 'podpriečinok');
    for (const bad of ['..', 'von', '/etc']) eq((await req('GET', '/api/files?dir=' + encodeURIComponent(bad))).status, 400, 'mimo projektu: ' + bad);
  });

  await test('Posudzovateľ, implementujúci aj code reviewer dostanú zadanie, dohodu, obrázky a zoznam zmien', async () => {
    ctrl({ scenario: 'stuck' });
    await stopServer(server);
    server = await startServer();
    const proj = path.join(TMP, 'kontext');
    const w = (f, t) => fs.writeFileSync(path.join(proj, f), t);
    const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: proj });
    fs.mkdirSync(proj, { recursive: true });
    w('moje.txt', 'a\n'); w('impl.txt', 'x\n'); git('init', '-q'); git('add', '.'); git('commit', '-qm', 'init');
    // Staršie nekomitnuté zmeny používateľa: jedna mimo úlohy, druhá v súbore, ktorý agent prepíše.
    w('moje.txt', 'moja zmena\n'); w('impl.txt', 'y\n');
    eq((await post('/api/project', { path: proj })).status, 200, 'projekt');
    const img = (await post('/api/upload', { data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' })).json.id;
    const before = calls().length;
    await post('/api/message', { text: 'ZADANIE-EXPORT podľa obrázka', to: ['cl'], images: [img] });
    await waitFor(done(1), 8000, 'návrh');
    await msg('DOPLNENIE-BOM', ['cl']);
    await waitFor(done(2), 8000, 'doplnenie');
    await reviewBy('cx');
    let s = await waitFor((s) => idle(s) && lastCard(s, 'summary') && s, 15000, 'prehľad');
    const sum = lastCard(s, 'summary');
    for (const r of sum.rows) await decide({ id: sum.id, row: r.id, value: 'own', text: 'ROZHODNUTIE-' + r.id });
    s = await state();
    await decide({ id: lastCard(s, 'decision').id, value: 'cx' });
    await waitFor((s) => idle(s) && lastCard(s, 'question'), 15000, 'otázka');
    const cs = calls().slice(before);
    const of = (role) => cs.find((c) => c.role === role);
    const has = (c, ...t) => t.every((x) => c.prompt.includes(x));
    assert(has(of('review'), 'ZADANIE-EXPORT', 'DOPLNENIE-BOM', 'Staršie odpovede agenta Claude'), 'posudzovateľ: zadanie a staršie odpovede');
    assert(of('review').args.some((a) => a.startsWith('--image=') && a.endsWith(img)), 'posudzovateľ dostal obrázok');
    assert(!of('implement').args.some((a) => a.startsWith('--image=')), 'ten istý obrázok sa neposiela dvakrát');
    assert(has(of('implement'), 'ZADANIE-EXPORT', 'ROZHODNUTIE-P1'), 'implementujúci: zadanie a rozhodnutia');
    const cr = of('codereview');
    assert(has(cr, 'ZADANIE-EXPORT', 'ROZHODNUTIE-P2', '- impl.txt (mal nekomitnuté zmeny už predtým)'), 'code reviewer: ' + cr.prompt);
    assert(!cr.prompt.includes('moje.txt'), 'cudzie zmeny code reviewer nedostane');
  });

  await test('Spotreba tokenov pri odpovediach (codex: rozdiel súčtov relácie)', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await msg('Prvá.', ['cl', 'cx']);
    await waitFor(done(2), 8000, 'odpovede');
    await msg('Druhá.', ['cx']);
    const s = await waitFor(done(3), 8000, 'druhá');
    const u = s.messages.filter((m) => m.kind === 'agent').map((m) => [m.agent, m.usage]);
    eq(u.find((x) => x[0] === 'cl')[1], { in: 24404, cached: 22000, out: 650 }, 'claude');
    eq(u.filter((x) => x[0] === 'cx').map((x) => x[1]), [{ in: 31000, cached: 24000, out: 480 }, { in: 31000, cached: 24000, out: 480 }], 'codex po ťahoch');
    await sleep(400); // chat sa ukladá s krátkym oneskorením
    eq(readJson('chats', s.chat + '.json').codexTotal.in, 62000, 'súčet relácie sa pamätá');
  });

  // Nový chat v čistom git projekte až po výber agenta.
  async function toImplement(name) {
    const proj = path.join(TMP, name);
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 'a.txt'), 'a\n');
    for (const a of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'init']]) execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: proj });
    eq((await post('/api/project', { path: proj })).status, 200, 'projekt');
    await msg('Úloha.', ['cl']);
    await waitFor(done(1), 8000, 'návrh');
    await reviewBy('cx');
    const s = await waitFor((s) => idle(s) && lastCard(s, 'decision') && s, 8000, 'karta');
    await decide({ id: lastCard(s, 'decision').id, value: 'cl' });
    return waitFor((s) => idle(s) && (lastCard(s, 'unchanged') || lastCard(s, 'blocked')) && s, 8000, 'karta bez zmien alebo otázka');
  }

  await test('Model pri odpovedi: Claude z úvodnej udalosti, Codex zo záznamu relácie (aj počas práce)', async () => {
    ctrl({ scenario: 'agree', delay: 2500 });
    await post('/api/new');
    await msg('Aký si model?', ['cl', 'cx']);
    const running = await waitFor((s) => s.messages.filter((m) => m.kind === 'agent' && m.status === 'running' && m.model).length === 2 && s, 6000, 'model počas práce');
    eq(running.messages.filter((m) => m.kind === 'agent').map((m) => `${m.agent}:${m.model}`).sort(), ['cl:claude-opus-5-5', 'cx:gpt-6.1-sol'], 'modely');
    const s = await waitFor((s) => idle(s) && s, 10000, 'dobehli');
    assert(s.messages.filter((m) => m.kind === 'agent').every((m) => m.model), 'model ostal');
    ctrl({ scenario: 'agree' });
  });

  await test('Odpoveď v chate povie, či je to návrh, otázka alebo odpoveď', async () => {
    for (const kind of ['question', 'answer', 'proposal', 'nezmysel', undefined]) {
      ctrl({ scenario: 'agree', kind });
      await post('/api/new');
      const before = calls().length;
      await msg('Úloha.', ['cl']);
      const s = await waitFor(done(1), 8000, 'odpoveď');
      const m = s.messages.find((x) => x.kind === 'agent');
      eq(m.reply, ['question', 'answer', 'proposal'].includes(kind) ? kind : undefined, String(kind));
      assert(!m.text.includes('```duo'), 'blok sa nezobrazuje');
      eq(calls().slice(before).length, 1, 'bez opravnej výzvy');
      assert(calls()[before].prompt.includes('"kind":"proposal|question|answer"'), 'výzva žiada druh');
    }
    ctrl({ scenario: 'agree' });
  });

  await test('Kontrolór dostane správu agenta; „Hotovo“ povie, či sa kontrolovalo', async () => {
    ctrl({ scenario: 'agree' });
    const r = await toDone('sprava1');
    eq([r.done.params.review, r.done.params.unconfirmed], ['none', undefined], 'zatiaľ bez kontroly');
    const before = calls().length;
    await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
    let s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'otázka');
    const cr = calls().slice(before).find((c) => c.role === 'codereview').prompt;
    assert(cr.includes('Záverečná správa agenta') && cr.includes('Testy: 3 z 3 prešli.'), 'správa z implementácie');
    await decide({ id: lastCard(s, 'question').id, value: '0' });
    s = await waitFor((s) => idle(s) && s.wf.done && s, 8000, 'hotovo');
    const rc = calls().slice(before).find((c) => c.role === 'recheck').prompt;
    assert(rc.includes('Záverečná správa agenta') && rc.includes('Opravené F1.'), 'správa z opráv');
    eq(s.messages.filter((m) => m.key === 'done').pop().params.review, 'done', 'skontrolované');
  });

  await test('Hľadanie v histórii: text správ, bez diakritiky; výzva na opravy začína jazykom', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await msg('Žltučký kôň HLADANE1', ['cl']);
    const first = (await waitFor(done(1), 8000, 'odpoveď')).chat;
    await post('/api/new');
    await msg('Iná vec.', ['cl']);
    const second = (await waitFor(done(1), 8000, 'odpoveď')).chat;
    const find = async (q) => (await req('GET', '/api/search?q=' + encodeURIComponent(q))).json.ids;
    eq(await find('zltucky kon hladane1'), [first], 'bez diakritiky, v uloženom chate');
    eq(await find('Iná vec'), [second], 'v otvorenom chate');
    eq([await find('toto-nikde-nie-je'), await find('')], [[], []], 'nič');
    assert((await find('návrh')).includes(second), 'aj v odpovedi agenta');
    eq((await req('GET', '/api/search?q=a', null, { Origin: 'http://example.com' })).status, 403, 'cudzí pôvod');
    const fixes = calls().filter((c) => c.role === 'fix').map((c) => c.prompt);
    assert(fixes.length && fixes.every((p) => /^(Celú odpoveď píš po slovensky|Write the whole answer in English)/.test(p)), 'jazyk na začiatku výzvy na opravy');
  });

  const donePill = (s) => s.messages.filter((m) => m.key === 'done').pop();
  const read = (p) => fs.readFileSync(p, 'utf8');

  await test('Označovač bodu od agenta nemôže niesť HTML', async () => {
    const { parseDuo } = require(path.join(ROOT, 'server.js'));
    const block = (o) => '```duo\n' + JSON.stringify(o) + '\n```';
    const bad = 'P1" autofocus onfocus="x';
    eq([parseDuo(block({ verdict: 'agree', points: [{ id: bad, status: 'agree' }] }), 'points'), parseDuo(block({ findings: [{ id: '<b>', text: 'x' }] }), 'findings'), parseDuo(block({ triage: [{ id: 'F'.repeat(17), decision: 'fix' }] }), 'triage')], [null, null, null], 'odmietnuté');
    eq(parseDuo(block({ findings: [{ id: 'N1', text: 'x' }] }), 'findings').findings[0].id, 'N1', 'bežný prejde');
  });

  await test('Počas komitu sa neprepne chat ani projekt; prázdna cesta sa odmietne', async () => {
    ctrl({ scenario: 'agree' });
    const r = await toDone('zamok');
    fs.writeFileSync(path.join(r.proj, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nsleep 1.5\n', { mode: 0o755 });
    const commit = post('/api/commit', { id: r.done.id, message: 'Pomalý komit' });
    await sleep(500);
    for (const [url, body] of [['/api/new', {}], ['/api/project', { path: PROJ }], ['/api/message', { text: 'x', to: ['cl'] }]]) {
      const res = await post(url, body);
      eq([res.status, res.json.error], [409, 'commitBusy'], url);
    }
    eq((await commit).status, 200, 'komit dobehol');
    eq((await state()).project, r.proj, 'projekt ostal');
    for (const bad of ['', '  ', 'relativna/cesta']) {
      const res = await post('/api/project', { path: bad });
      eq([res.status, res.json.error], [400, 'folderMissing'], JSON.stringify(bad));
    }
  });

  await test('Ručná úprava počas čakania: cudzí súbor sa nepripíše agentovi, upravený súbor úlohy sa nevracia', async () => {
    // Úprava iného súboru počas otázky agenta.
    ctrl({ scenario: 'ask' });
    await post('/api/new');
    const proj = path.join(TMP, 'rucne1');
    fs.mkdirSync(proj, { recursive: true });
    const git = (...a) => execFileSync('git', a, { cwd: proj }).toString();
    git('init', '-q'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t'); git('config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(proj, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-qm', 'init');
    await post('/api/project', { path: proj });
    await msg('Úloha.', ['cl']);
    let s = await waitFor(done(1), 8000, 'návrh');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    s = await waitFor((s) => idle(s) && lastCard(s, 'blocked') && s, 8000, 'otázka');
    fs.writeFileSync(path.join(proj, 'a.txt'), 'moja úprava\n');
    await decide({ id: lastCard(s, 'blocked').id, value: '0' });
    // Odpoveď nesplní podmienku náhradného agenta, otázka príde znova; po druhej sa dokončí.
    s = await waitFor((s) => idle(s) && lastCard(s, 'blocked') && s, 8000, 'druhá otázka');
    await decide({ id: lastCard(s, 'blocked').id, value: 'own', text: 'ODPOVED: hotovo' });
    s = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'hotovo');
    let d = donePill(s);
    eq([d.params.files.map((f) => f.path), !!d.params.undo], [['impl.txt'], true], 'iba súbor agenta');
    eq((await post('/api/undo', { id: d.id })).status, 200, 'vrátenie');
    eq(read(path.join(proj, 'a.txt')), 'moja úprava\n', 'moja úprava ostala');
    // Úprava súboru, ktorý menil agent, počas otázky z triedenia.
    ctrl({ scenario: 'agree' });
    const r = await toDone('rucne2');
    await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
    s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'otázka po kontrole');
    fs.appendFileSync(path.join(r.proj, 'impl.txt'), 'ručne\n');
    await decide({ id: lastCard(s, 'question').id, value: '0' });
    s = await waitFor((s) => idle(s) && s.wf.done && s, 8000, 'hotovo');
    d = donePill(s);
    eq(d.params.undo, undefined, 'vrátenie sa neponúka');
    assert(read(path.join(r.proj, 'impl.txt')).includes('ručne'), 'úprava ostala');
  });

  await test('Obrázok poslaný počas úlohy dostane aj agent pri opravách', async () => {
    ctrl({ scenario: 'agree' });
    const r = await toDone('obrazok');
    await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
    let s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'otázka');
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const id = (await req('POST', '/api/upload', { data: png })).json.id;
    await req('POST', '/api/message', { text: 'Takto to vyzerá.', to: ['cx'], images: [id] });
    s = await waitFor((s) => idle(s) && s.messages[s.messages.length - 1].status === 'done' && s, 8000, 'odpoveď');
    const before = calls().length;
    await decide({ id: lastCard(s, 'question').id, value: '0' });
    await waitFor((s) => idle(s) && s.wf.done, 8000, 'hotovo');
    const fix = calls().slice(before).find((c) => c.role === 'fix');
    assert(fix.tool === 'claude' && fix.prompt.includes(id), 'claude pri opravách dostal obrázok');
    assert(!calls().slice(before).find((c) => c.role === 'recheck').args.some((a) => a.includes(id)), 'codex ho už dostal so správou');
  });

  await test('Zmena iba práv súboru sa zistí', async () => {
    ctrl({ scenario: 'agree', chmod: ['skript.sh'] });
    const r = await toDone('prava', (git, p) => {
      fs.writeFileSync(path.join(p, 'skript.sh'), 'a\n'); git('add', '.'); git('commit', '-qm', 'skript');
      fs.writeFileSync(path.join(p, 'skript.sh'), 'moja zmena\n');
    });
    eq(r.done.params.files.map((f) => f.path), ['skript.sh'], 'súbor v zozname');
    eq((await post('/api/undo', { id: r.done.id })).status, 200, 'vrátenie');
    eq([fs.statSync(path.join(r.proj, 'skript.sh')).mode & 0o111, read(path.join(r.proj, 'skript.sh'))], [0, 'moja zmena\n'], 'práva aj obsah ako predtým');
    ctrl({ scenario: 'agree' });
  });

  await test('Vnútorná chyba: úloha ostane zastavená a dá sa dokončiť', async () => {
    const flag = path.join(TMP, 'zlyhaj');
    await stopServer(server);
    server = await startServer({ DUO_FAKE_FAIL: flag });
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await setProject();
    await msg('Úloha.', ['cl']);
    let s = await waitFor(done(1), 8000, 'návrh');
    fs.writeFileSync(flag, '1');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    s = await waitFor((s) => idle(s) && s.messages.some((m) => m.key === 'internalError') && s.wf.resumable && s, 8000, 'chyba a Pokračovať');
    fs.rmSync(flag);
    eq((await post('/api/resume')).status, 200, 'pokračovať');
    await waitFor((s) => idle(s) && (s.wf.done || lastCard(s, 'unchanged')), 8000, 'dokončené');
  });

  await test('Stop po odpovedi Codexu nespustí opravnú výzvu', async () => {
    await stopServer(server);
    server = await startServer({ DUO_FAKE_SLOW_MODEL: '1200' });
    ctrl({ scenario: 'invalid' });
    await post('/api/new');
    await setProject();
    await msg('Úloha.', ['cl']);
    await waitFor(done(1), 8000, 'návrh');
    const before = calls().length;
    await reviewBy('cx');
    // Proces už skončil, správa ešte beží (číta sa model).
    await waitFor((s) => calls().length > before && !s.busy.cx && s.messages.some((m) => m.role === 'reviewer' && m.status === 'running'), 8000, 'medzi procesmi');
    await post('/api/stop');
    const s = await waitFor((s) => idle(s) && s, 8000, 'zastavené');
    await sleep(500);
    eq([calls().slice(before).map((c) => c.role), s.messages.find((m) => m.role === 'reviewer').status], [['review'], 'stopped'], 'bez opravnej výzvy');
    ctrl({ scenario: 'agree' });
    await stopServer(server);
    server = await startServer();
  });

  await test('Bez zmeny súborov sa kontrola nespustí; odpoveď spustí úlohu znova', async () => {
    ctrl({ scenario: 'nochange' });
    let s = await toImplement('nic1');
    const before = calls().length;
    assert(!s.messages.some((m) => m.role === 'codeReviewer'), 'code review sa nespustil');
    const card = [...s.messages].reverse().find((m) => m.ctype === 'unchanged');
    eq((await decide({ id: card.id, value: 'own', text: '  ' })).status, 409, 'prázdna odpoveď');
    eq((await decide({ id: card.id, value: 'own', text: 'ODPOVED: obnov ich' })).status, 200, 'odpoveď');
    eq((await decide({ id: card.id, value: 'end' })).status, 409, 'druhýkrát sa nedá');
    s = await waitFor((s) => idle(s) && s.wf.step === 5 && lastCard(s, 'question') && s, 8000, 'otázky po kontrole');
    const cs = calls().slice(before);
    eq(cs.map((c) => `${c.role}:${c.write}`), ['implement:true', 'codereview:false', 'triage:false'], 'poradie');
    assert(cs[0].prompt.includes('ODPOVED: obnov ich') && cs[1].prompt.includes('ODPOVED: obnov ich'), 'odpoveď dostane agent aj kontrolór');
    const qs = s.messages.filter((m) => m.ctype === 'question');
    eq(qs.map((q) => q.fids), [['F1', 'F2'], ['F3']], 'rovnaká otázka iba raz');
    await decide({ id: qs[0].id, value: '0' });
    await decide({ id: qs[1].id, value: '1' });
    await waitFor((s) => idle(s) && s.wf.done, 8000, 'hotovo');
    const fix = calls().filter((c) => c.role === 'fix').pop().prompt;
    assert(/F1:.*Áno/.test(fix) && /F2:.*Áno/.test(fix) && /F3:.*Nie/.test(fix), 'odpoveď platí pre všetky spojené nálezy: ' + fix);
  });

  await test('Bez zmeny súborov: ukončiť alebo skontrolovať aj tak', async () => {
    ctrl({ scenario: 'nochange' });
    await post('/api/new');
    let s = await toImplement('nic2');
    await decide({ id: lastCard(s, 'unchanged').id, value: 'end' });
    s = await state();
    eq([s.wf.active, sysTexts(s.messages).pop()], [false, 'endedNoChange'], 'ukončené');
    await post('/api/new');
    s = await toImplement('nic3');
    await decide({ id: lastCard(s, 'unchanged').id, value: 'review' });
    await waitFor((s) => idle(s) && s.messages.some((m) => m.role === 'codeReviewer' && m.status === 'done'), 8000, 'kontrola');
  });

  await test('Chybná požiadavka server nezhodí', async () => {
    eq((await req('GET', '//[')).status, 400, 'neplatná adresa');
    eq((await req('GET', '/api/state')).status, 200, 'server beží ďalej');
  });

  await test('Správa počas posúdenia ho zastaví a rozhranie sa o tom dozvie', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await msg('Úloha.', ['cl']);
    await waitFor(done(1), 8000, 'návrh');
    const events = [];
    const sse = http.get({ host: '127.0.0.1', port: PORT, path: '/api/events' }, (res) => res.on('data', (c) => { for (const l of String(c).split('\n')) if (l.startsWith('data: ')) { const e = JSON.parse(l.slice(6)); if (e.t === 'wf') events.push(e.wf); } }));
    sse.on('error', () => {});
    ctrl({ scenario: 'agree', delay: 1500 });
    await reviewBy('cx');
    await waitFor((s) => s.busy.cx, 4000, 'posudzovateľ beží');
    ctrl({ scenario: 'agree' });
    await msg('Počkaj.', ['cl']);
    const s = await waitFor((s) => idle(s) && s, 6000, 'dobehnutie');
    await sleep(100);
    sse.destroy();
    eq(s.messages.find((m) => m.role === 'reviewer').status, 'stopped', 'posudzovateľ zastavený');
    eq([s.wf.halted, events.pop().halted], [true, true], 'zastavený postup aj v udalosti');
  });

  await test('Zmeny sa zistia pri diakritike aj pri stovkách nových súborov', async () => {
    const proj = path.join(TMP, 'zmeny');
    fs.mkdirSync(proj, { recursive: true });
    const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: proj });
    fs.writeFileSync(path.join(proj, 'účet.js'), 'a\n'); git('init', '-q'); git('add', '.'); git('commit', '-qm', 'init');
    fs.writeFileSync(path.join(proj, 'účet.js'), 'b\n');
    for (let i = 0; i < 350; i++) fs.writeFileSync(path.join(proj, 'n' + String(i).padStart(3, '0')), 'x\n');
    // Náhradný agent prepíše súbor, ktorý bol upravený už predtým, a posledný z nových.
    ctrl({ scenario: 'agree', touch: ['účet.js', 'n349'] });
    eq((await post('/api/project', { path: proj })).status, 200, 'projekt');
    await msg('Úloha.', ['cl']);
    await waitFor(done(1), 8000, 'návrh');
    await reviewBy('cx');
    await waitFor((s) => idle(s) && lastCard(s, 'decision'), 8000, 'karta');
    await decide({ id: lastCard(await state(), 'decision').id, value: 'cl' });
    const s = await waitFor((s) => idle(s) && s.messages.some((m) => m.role === 'codeReviewer' && m.status === 'done') && s, 8000, 'kontrola');
    const diff = s.messages.find((m) => m.role === 'implementing').diff.map((r) => r.path).sort();
    eq(diff, ['n349', 'účet.js'], 'zistené zmeny');
  });

  await test('Po „Ukončiť bez zmien“ sa staré zadanie neprenáša', async () => {
    ctrl({ scenario: 'nochange' });
    await post('/api/new');
    await toImplement('nic4');
    await decide({ id: lastCard(await state(), 'unchanged').id, value: 'end' });
    ctrl({ scenario: 'agree' });
    await msg('DRUHA-ULOHA', ['cl']);
    await waitFor((s) => idle(s) && s.messages[s.messages.length - 1].status === 'done', 8000, 'druhý návrh');
    const before = calls().length;
    await reviewBy('cx');
    await waitFor((s) => idle(s) && calls().length > before, 8000, 'posúdenie');
    const p = calls()[before].prompt;
    assert(p.includes('DRUHA-ULOHA') && !p.includes('Úloha.'), 'iba nové zadanie: ' + p.slice(0, 600));
  });

  await test('Zatvorenie Terminálu (SIGHUP) ukončí server aj agenta', async () => {
    ctrl({ scenario: 'agree', delay: 5000 });
    await post('/api/new');
    await msg('Dlhá úloha.', ['cl']);
    await waitFor((s) => s.busy.cl, 4000, 'beží');
    await sleep(200);
    const agents = () => { try { return execFileSync('pgrep', ['-P', String(server.pid)]).toString().trim().split('\n'); } catch { return []; } };
    const pids = agents();
    assert(pids.length, 'agent beží');
    await new Promise((r) => { server.once('exit', r); server.kill('SIGHUP'); });
    await sleep(700);
    const alive = pids.filter((p) => { try { process.kill(Number(p), 0); return true; } catch { return false; } });
    eq(alive, [], 'agent neprežil');
    ctrl({ scenario: 'agree' });
    server = await startServer();
  });

  await test('Implementovať: bez posúdenia, kontrola kódu iba na vyžiadanie', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await msg('Priama úloha.', ['cl']);
    let s = await waitFor(done(1), 8000, 'návrh');
    const author = s.messages.find((m) => m.kind === 'agent');
    eq((await post('/api/implement', { id: 'zle' })).status, 409, 'neplatná správa');
    const before = calls().length;
    eq((await post('/api/implement', { id: author.id })).status, 200, 'implementovať');
    s = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'ponuka kontroly');
    eq(calls().slice(before).map((c) => `${c.tool}:${c.role}:${c.write}`), ['claude:implement:true'], 'iba implementácia, autorom');
    assert(calls()[before].prompt.includes('Priama úloha.'), 'zadanie vo výzve');
    eq([s.wf.done, s.wf.skip, sysTexts(s.messages).pop()], [true, [1, 2, 4, 5], 'done'], 'hotovo bez posúdenia');
    eq((await post('/api/implement', { id: author.id })).status, 409, 'ten istý návrh druhýkrát nie');
    const offer = lastCard(s, 'offer');
    eq((await decide({ id: offer.id, value: 'check' })).status, 200, 'vyžiadaná kontrola');
    s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'otázka po kontrole');
    eq(calls().slice(before + 1).map((c) => `${c.tool}:${c.role}:${c.write}`), ['codex:codereview:false', 'claude:triage:false'], 'kontroluje druhý agent');
    eq(s.wf.skip, [1, 2], 'fázy kontroly pribudli');
    eq((await decide({ id: offer.id, value: 'check' })).status, 409, 'ponuka sa dá použiť raz');
  });

  await test('Nový postup zruší starú ponuku kontroly', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    await msg('Prvá.', ['cl']);
    let s = await waitFor(done(1), 8000, 'návrh');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    s = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'ponuka');
    const offer = lastCard(s, 'offer');
    await msg('Druhá.', ['cx']);
    await waitFor((s) => idle(s) && s.messages[s.messages.length - 1].status === 'done', 8000, 'odpoveď');
    await reviewBy('cl');
    s = await waitFor((s) => idle(s) && lastCard(s, 'decision') && s, 8000, 'posúdenie');
    eq([s.messages.find((m) => m.id === offer.id).picked, s.wf.skip], ['stale', []], 'ponuka zrušená');
    eq((await decide({ id: offer.id, value: 'check' })).status, 409, 'už neplatí');
    assert(calls().filter((c) => c.role === 'review').pop().prompt.includes('nie je chyba'), 'posudzovateľ vie, že ide o návrh');
    assert(calls().filter((c) => c.tool === 'claude' && !c.write).pop().args.some((a) => a.startsWith('--allowedTools=') && a.includes('git ls-files')), 'claude smie git ls-files');
  });

  await test('Hotovo: komit iba súborov postupu, staršie a cudzie zmeny ostanú', async () => {
    ctrl({ scenario: 'agree', touch: ['uloha.js', 'nový súbor.js'] });
    await post('/api/new');
    const proj = path.join(TMP, 'komit');
    fs.mkdirSync(proj, { recursive: true });
    const git = (...a) => execFileSync('git', a, { cwd: proj }).toString();
    const w = (f, t) => fs.writeFileSync(path.join(proj, f), t);
    git('init', '-q'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t'); git('config', 'commit.gpgsign', 'false');
    w('uloha.js', 'a\n'); w('cudzi.txt', 'a\n'); w('pripraveny.txt', 'a\n'); git('add', '.'); git('commit', '-qm', 'init');
    w('uloha.js', 'moja staršia zmena\n'); w('cudzi.txt', 'cudzia\n'); w('pripraveny.txt', 'v indexe\n'); git('add', 'pripraveny.txt');
    eq((await post('/api/project', { path: proj })).status, 200, 'projekt');
    await msg('Uprav úlohu.\nDruhý riadok.', ['cl']);
    let s = await waitFor(done(1), 8000, 'návrh');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    s = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'hotovo');
    const d = s.messages.filter((m) => m.key === 'done').pop();
    eq([d.params.files.map((f) => `${f.path}:${f.pre}`).sort(), d.params.message], [['nový súbor.js:false', 'uloha.js:true'], 'Uprav úlohu'], 'súhrn');
    eq((await post('/api/commit', { id: d.id, message: '  ' })).status, 409, 'bez správy');
    eq((await post('/api/commit', { id: 'm0', message: 'x' })).status, 409, 'neplatná správa');
    // Zlyhaný komit nič nenechá napoly.
    fs.writeFileSync(path.join(proj, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho HOOK-ZLYHAL >&2\nexit 1\n', { mode: 0o755 });
    const bad = await post('/api/commit', { id: d.id, message: 'x' });
    eq([bad.status, bad.json.error, bad.json.detail.includes('HOOK-ZLYHAL')], [409, 'commitFail', true], 'chyba z gitu');
    assert(git('status', '--porcelain').includes('??'), 'nový súbor ostal nepridaný');
    fs.rmSync(path.join(proj, '.git', 'hooks', 'pre-commit'));
    const ok = await post('/api/commit', { id: d.id, message: 'Moja správa' });
    eq(ok.status, 200, 'komit: ' + ok.text);
    eq(git('log', '-1', '--format=%s').trim(), 'Moja správa', 'správa komitu');
    eq(git('-c', 'core.quotePath=false', 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), ['nový súbor.js', 'uloha.js'], 'iba súbory postupu');
    eq(git('status', '--porcelain').split('\n').filter(Boolean).sort(), [' M cudzi.txt', 'M  pripraveny.txt'], 'cudzie zmeny aj index ostali');
    eq((await state()).messages.find((m) => m.id === d.id).params.commit.sha, ok.json.sha, 'karta si pamätá komit');
    eq((await post('/api/commit', { id: d.id, message: 'znova' })).status, 409, 'druhýkrát nie');
    // Kontrola vyžiadaná až po komite pozerá na komit, nie na prázdny diff.
    eq((await decide({ id: lastCard(await state(), 'offer').id, value: 'check' })).status, 200, 'kontrola po komite');
    s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'kontrola');
    const cr = calls().filter((c) => c.role === 'codereview').pop().prompt;
    assert(cr.includes('git show ' + ok.json.sha) && cr.includes('- uloha.js'), 'výzva na kontrolu komitu: ' + cr);
    ctrl({ scenario: 'agree' });
  });

  await test('Hotovo bez gitu je obyčajné hlásenie', async () => {
    ctrl({ scenario: 'agree' });
    await post('/api/new');
    const plain = path.join(TMP, 'bezkomitu');
    fs.mkdirSync(plain, { recursive: true });
    eq((await post('/api/project', { path: plain })).status, 200, 'projekt');
    await msg('Úloha.', ['cl']);
    let s = await waitFor(done(1), 8000, 'návrh');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    s = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'hotovo');
    eq(s.messages.filter((m) => m.key === 'done').pop().params, { fresh: true, pending: true, review: 'none' }, 'bez súborov');
  });

  // Nový chat v git projekte s priamou implementáciou až po „Hotovo“.
  async function toDone(name, setup) {
    const proj = path.join(TMP, name);
    fs.mkdirSync(proj, { recursive: true });
    const git = (...a) => execFileSync('git', a, { cwd: proj, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    git('init', '-q', '-b', 'main'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t'); git('config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(proj, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-qm', 'init');
    if (setup) setup(git, proj);
    await post('/api/new');
    eq((await post('/api/project', { path: proj })).status, 200, 'projekt');
    await msg('Úloha.', ['cl']);
    const s = await waitFor(done(1), 8000, 'návrh');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    const after = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'hotovo');
    return { git, proj, s: after, done: after.messages.filter((m) => m.key === 'done').pop() };
  }

  await test('Po „Hotovo“ čistá pamäť agentov; dá sa vypnúť', async () => {
    ctrl({ scenario: 'agree' });
    let r = await toDone('pamat1');
    let before = calls().length;
    await msg('Ďalšia úloha.', ['cl']);
    let s = await waitFor((s) => idle(s) && calls().length > before && s.messages[s.messages.length - 1].status === 'done' && s, 8000, 'odpoveď');
    eq(calls()[before].sid, null, 'nová relácia');
    assert(s.messages.some((m) => m.key === 'freshMemory'), 'hlásenie');
    eq(s.messages.find((m) => m.id === lastCard(r.s, 'offer').id).picked, 'stale', 'stará ponuka kontroly zrušená');
    eq((await post('/api/fresh', { id: r.done.id, on: false })).status, 409, 'neskôr sa už nedá meniť');
    r = await toDone('pamat2');
    eq((await post('/api/fresh', { id: r.done.id, on: false })).status, 200, 'vypnutie');
    before = calls().length;
    await msg('Doplňujúca otázka.', ['cl']);
    await waitFor((s) => idle(s) && calls().length > before && s.messages[s.messages.length - 1].status === 'done', 8000, 'odpoveď');
    assert(calls()[before].sid, 'relácia pokračuje');
    await stopServer(server);
    server = await startServer();
    eq(readJson('state.json').fresh, false, 'voľba sa pamätá');
    r = await toDone('pamat3');
    eq(r.done.params.fresh, false, 'ďalšie Hotovo ju preberie');
    await post('/api/fresh', { id: r.done.id, on: true });
  });

  await test('Komitnúť a pushnúť; chyba pushu sa ukáže a dá sa zopakovať', async () => {
    ctrl({ scenario: 'agree' });
    const remote = path.join(TMP, 'vzdialeny.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    const r = await toDone('push1', (git) => { git('remote', 'add', 'origin', remote); git('push', '-qu', 'origin', 'main'); });
    eq(r.done.params.target, { name: 'origin/main', url: remote }, 'cieľ pushu');
    fs.renameSync(remote, remote + '.prec');
    eq((await post('/api/commit', { id: r.done.id, message: 'S pushom', push: true })).status, 200, 'komit');
    let c = (await state()).messages.find((m) => m.id === r.done.id).params.commit;
    assert(!c.pushed && c.pushError, 'chyba pushu: ' + JSON.stringify(c));
    fs.renameSync(remote + '.prec', remote);
    eq((await post('/api/push', { id: r.done.id })).status, 200, 'push znova');
    c = (await state()).messages.find((m) => m.id === r.done.id).params.commit;
    eq([c.pushed, c.pushError], ['origin/main', undefined], 'pushnuté');
    eq(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: remote }).toString().trim(), 'S pushom', 'komit je vo vzdialenom');
    eq((await post('/api/push', { id: r.done.id })).status, 409, 'druhýkrát nie');
    const n = await toDone('push2');
    eq(n.done.params.target, null, 'bez vzdialeného repozitára push nie je');
    await post('/api/commit', { id: n.done.id, message: 'Bez pushu' });
    eq((await state()).messages.find((m) => m.id === n.done.id).params.commit.pushed, undefined, 'iba komit');
  });

  // ---------- otázka agenta, pokračovanie, správy, vrátenie ----------

  await test('Otázka agenta sa nestratí, aj keď popritom niečo zmenil', async () => {
    ctrl({ scenario: 'ask' });
    let s = await toImplement('otazka1');
    const before = calls().length;
    // toImplement čaká na kartu „bez zmien“; tu sa zmenil súbor, preto čakáme na otázku.
    const card = lastCard(s, 'blocked');
    eq([card.question, card.options.map((o) => o.label), s.wf.resumable], ['Ktorý formát?', ['CSV', 'JSON'], false], 'karta s otázkou');
    assert(!s.messages.some((m) => m.role === 'codeReviewer' || m.key === 'done'), 'postup nepokračuje bez odpovede');
    eq((await decide({ id: card.id, value: 'own', text: ' ' })).status, 409, 'prázdna odpoveď');
    eq((await decide({ id: card.id, value: 'own', text: 'ODPOVED: CSV' })).status, 200, 'odpoveď');
    s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'kontrola po dokončení');
    const again = calls()[before];
    assert(again.write && again.prompt.includes('ODPOVED: CSV') && again.prompt.includes('Ktorý formát?') && again.prompt.includes('už raz bežal') && again.sid, 'ten istý krok pokračuje s odpoveďou');
    eq(calls().slice(before).map((c) => c.role), ['implement', 'codereview', 'triage'], 'poradie');
    await decide({ id: lastCard(s, 'question').id, value: '0' });
    s = await waitFor((s) => idle(s) && s.wf.done && s, 8000, 'hotovo');
    eq(donePill(s).params.files.map((f) => f.path), ['impl.txt'], 'zmeny oboch pokusov');
  });

  await test('Otázka pri opravách pozastaví postup; dá sa aj ukončiť', async () => {
    ctrl({ scenario: 'askfix' });
    let r = await toDone('otazka2');
    await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
    let s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'otázka z triedenia');
    await decide({ id: lastCard(s, 'question').id, value: '0' });
    s = await waitFor((s) => idle(s) && lastCard(s, 'blocked') && s, 8000, 'otázka pri opravách');
    eq([lastCard(s, 'blocked').phase, s.wf.done], ['fix', false], 'čaká');
    await decide({ id: lastCard(s, 'blocked').id, value: 'end' });
    s = await waitFor((s) => idle(s) && s.wf.done && s, 8000, 'ukončené s kartou Hotovo');
    assert(donePill(s).params.files.length === 1 && donePill(s).params.undo, 'zmeny sa dajú komitnúť alebo vrátiť');
    eq(donePill(s).params.review, 'pending', 'kontrola sa nedokončila');
  });

  await test('Agent bez bloku so stavom: jedna opravná výzva, potom sa pokračuje', async () => {
    ctrl({ scenario: 'noblock' });
    const before = calls().length;
    const r = await toDone('bezbloku');
    eq(calls().slice(before).map((c) => c.role), ['author', 'implement', 'repair'], 'poradie');
    eq(r.s.messages.find((m) => m.role === 'implementing').invalid, false, 'bez chyby');
    eq(r.done.params.unconfirmed, true, 'karta prizná nepotvrdené dokončenie');
  });

  await test('Zastavený postup sa dá dokončiť a vidí zmeny z oboch pokusov', async () => {
    ctrl({ scenario: 'agree', delay: 400, touch: ['prvy.txt'] });
    await post('/api/new');
    const proj = path.join(TMP, 'pokracuj');
    fs.mkdirSync(proj, { recursive: true });
    const git = (...a) => execFileSync('git', a, { cwd: proj }).toString();
    git('init', '-q'); git('config', 'user.name', 't'); git('config', 'user.email', 't@t'); git('config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(proj, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-qm', 'init');
    await post('/api/project', { path: proj });
    await msg('Úloha.', ['cl']);
    let s = await waitFor(done(1), 8000, 'návrh');
    await post('/api/implement', { id: s.messages.find((m) => m.kind === 'agent').id });
    // Prvý pokus zapíše súbor a potom ho zastavíme.
    await waitFor((s) => s.busy.cl && fs.existsSync(path.join(proj, 'prvy.txt')), 8000, 'beží');
    await post('/api/stop');
    s = await waitFor((s) => idle(s) && s.wf.resumable && s, 8000, 'zastavený');
    await stopServer(server);
    server = await startServer();
    eq((await state()).wf.resumable, true, 'aj po reštarte');
    ctrl({ scenario: 'agree', touch: ['druhy.txt'] });
    const before = calls().length;
    eq((await post('/api/resume')).status, 200, 'pokračovať');
    eq((await post('/api/resume')).status, 409, 'druhýkrát nie');
    s = await waitFor((s) => idle(s) && lastCard(s, 'offer') && s, 8000, 'hotovo');
    assert(calls()[before].write && calls()[before].prompt.includes('už raz bežal'), 'agent vie, že pokračuje');
    eq(donePill(s).params.files.map((f) => f.path).sort(), ['druhy.txt', 'prvy.txt'], 'súbory z oboch pokusov');
    assert(s.messages.some((m) => m.key === 'resumed'), 'hlásenie');
    eq((await post('/api/resume')).status, 409, 'hotový postup');
  });

  await test('Správa napísaná počas úlohy patrí k nej; zastavené posúdenie pokračuje', async () => {
    ctrl({ scenario: 'agree', delay: 800 });
    await post('/api/new');
    await msg('Úloha.', ['cl']);
    await waitFor(done(1), 8000, 'návrh');
    await reviewBy('cx');
    await waitFor((s) => s.busy.cx, 4000, 'posudzuje');
    await post('/api/stop');
    await waitFor((s) => idle(s) && s.wf.resumable, 4000, 'zastavené');
    ctrl({ scenario: 'agree' });
    let n0 = calls().length;
    await msg('POZNAMKA-PRED', ['cl']);
    let st = await waitFor((s) => idle(s) && calls().length > n0 && s.messages[s.messages.length - 1].status === 'done' && s, 8000, 'odpoveď');
    eq([calls()[n0].role, calls()[n0].write, st.messages[st.messages.length - 1].reply, st.wf.resumable], ['free', false, 'answer', true], 'agent odpovie, úloha ostáva zastavená');
    const before = calls().length;
    await post('/api/resume');
    let s = await waitFor((s) => idle(s) && lastCard(s, 'decision') && s, 8000, 'karta rozhodnutia');
    assert(calls()[before].role === 'review' && calls()[before].prompt.includes('POZNAMKA-PRED'), 'posudzovateľ ju vidí');
    n0 = calls().length;
    await msg('POZNAMKA-KARTA', ['cx']);
    st = await waitFor((s) => idle(s) && calls().length > n0 && s.messages[s.messages.length - 1].status === 'done' && s, 8000, 'odpoveď počas karty');
    eq([calls()[n0].role, lastCard(st, 'decision').picked], ['free', null], 'karta ostáva platná');
    const n = calls().length;
    await decide({ id: lastCard(s, 'decision').id, value: 'cl' });
    s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'otázka');
    assert(['implement', 'codereview', 'triage'].every((role) => calls().slice(n).find((c) => c.role === role).prompt.includes('POZNAMKA-KARTA')), 'ďalšie kroky ju vidia');
    await decide({ id: lastCard(s, 'question').id, value: '0' });
    await waitFor((s) => idle(s) && s.wf.done, 8000, 'hotovo');
    const roles = calls().slice(n).map((c) => `${c.role}:${c.write}`);
    eq(roles, ['implement:true', 'codereview:false', 'triage:false', 'fix:true', 'recheck:false'], 'po opravách jedna kontrola');
    assert(calls().slice(n).find((c) => c.role === 'fix').prompt.includes('POZNAMKA-KARTA'), 'aj opravy');
    assert(calls().slice(n).find((c) => c.role === 'implement').prompt.includes('Otázky a bežný rozhovor nie sú pokyny'), 'otázky nie sú pokyny');
  });

  await test('Neopravený a preskočený závažný nález sa ukáže na „Hotovo“', async () => {
    for (const [scenario, name, calledRecheck] of [['unfixed', 'otvorene1', true], ['nofix', 'otvorene2', false]]) {
      ctrl({ scenario });
      const r = await toDone(name);
      const before = calls().length;
      await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
      let s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'otázka');
      await decide({ id: lastCard(s, 'question').id, value: '0' });
      s = await waitFor((s) => idle(s) && s.wf.done && s, 8000, 'hotovo');
      const left = scenario === 'nofix' ? ['F1:unfixed:high', 'F3:nochange:medium'] : ['F1:unfixed:high'];
      eq(donePill(s).params.open.map((o) => `${o.id}:${o.why}:${o.severity}`), left, scenario);
      eq(donePill(s).params.review, 'done', scenario + ' skontrolované');
      eq(calls().slice(before).some((c) => c.role === 'recheck'), calledRecheck, scenario + ' kontrola opráv');
    }
    // Preskočený závažný nález nezmizne potichu.
    ctrl({ scenario: 'skiphigh' });
    const r = await toDone('otvorene3');
    await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
    const s = await waitFor((s) => idle(s) && s.wf.done && donePill(s).params.open && s, 8000, 'hotovo');
    eq(donePill(s).params.open.map((o) => [o.id, o.why, o.reason]), [['F1', 'skipped', 'Nie je to chyba.']], 'preskočený');
    ctrl({ scenario: 'agree' });
  });

  await test('Vrátiť zmeny: stav pred úlohou, vlastná práca ostane', async () => {
    const files = ['cisty.txt', 'rozpracovany.txt', 'moj novy.txt', 'vytvoreny.txt', '.env', '.gitignore'];
    ctrl({ scenario: 'agree', touch: files });
    const r = await toDone('vratit', (git, p) => {
      fs.writeFileSync(path.join(p, 'cisty.txt'), 'čistý\n'); fs.writeFileSync(path.join(p, 'rozpracovany.txt'), 'v1\n');
      fs.writeFileSync(path.join(p, '.gitignore'), '.env\n'); git('add', '.'); git('commit', '-qm', 'subory');
      fs.writeFileSync(path.join(p, 'rozpracovany.txt'), 'moja rozpracovaná zmena\n');
      fs.writeFileSync(path.join(p, 'moj novy.txt'), 'môj nový súbor\n');
      fs.writeFileSync(path.join(p, '.env'), 'TAJNE\n');
    });
    const at = (f) => path.join(r.proj, f);
    const pill = r.done;
    assert(pill.params.undo && pill.params.undoFiles.length >= 4, 'ponuka vrátenia');
    // Súbor zmenený po úlohe: nevráti sa nič.
    const kept = read(at('cisty.txt'));
    fs.writeFileSync(at('cisty.txt'), 'upravil som neskôr\n');
    let res = await post('/api/undo', { id: pill.id });
    eq([res.status, res.json.error, res.json.detail], [409, 'undoChanged', 'cisty.txt'], 'odmietnuté');
    assert(read(at('rozpracovany.txt')) !== 'moja rozpracovaná zmena\n', 'nič sa nevrátilo');
    fs.writeFileSync(at('cisty.txt'), kept);
    res = await post('/api/undo', { id: pill.id });
    eq(res.status, 200, 'vrátenie: ' + res.text);
    eq([read(at('cisty.txt')), read(at('rozpracovany.txt')), read(at('moj novy.txt')), read(at('.gitignore'))], ['čistý\n', 'moja rozpracovaná zmena\n', 'môj nový súbor\n', '.env\n'], 'pôvodný obsah');
    eq([fs.existsSync(at('vytvoreny.txt')), fs.existsSync(at('.env'))], [false, true], 'nový zmazaný, ignorovaný ponechaný');
    eq(r.git('status', '--porcelain', '--', 'cisty.txt').trim(), '', 'git bez zmeny');
    const m = (await state()).messages.find((x) => x.id === pill.id);
    eq([m.params.undo, m.params.files, m.params.undone.count > 0], [undefined, undefined, true], 'karta po vrátení');
    eq((await post('/api/undo', { id: pill.id })).status, 409, 'druhýkrát nie');
    // Po komite sa vrátiť nedá.
    ctrl({ scenario: 'agree' });
    const c = await toDone('vratit2');
    await post('/api/commit', { id: c.done.id, message: 'komit' });
    eq((await post('/api/undo', { id: c.done.id })).status, 409, 'po komite');
    eq(fs.readdirSync(path.join(HOME_DIR, 'undo')).filter((n) => n.endsWith('-' + c.done.id)).length, 0, 'bez zálohy');
  });

  await test('Vrátiť zmeny: po ručnej úprave medzi „Hotovo“ a kontrolou sa už neponúka', async () => {
    for (const [name, edited] of [['vratit3', true], ['vratit4', false]]) {
      ctrl({ scenario: 'agree' });
      const r = await toDone(name);
      if (edited) fs.appendFileSync(path.join(r.proj, 'impl.txt'), 'moja úprava\n');
      await decide({ id: lastCard(r.s, 'offer').id, value: 'check' });
      let s = await waitFor((s) => idle(s) && lastCard(s, 'question') && s, 8000, 'otázka');
      await decide({ id: lastCard(s, 'question').id, value: '0' });
      s = await waitFor((s) => idle(s) && s.wf.done && s, 8000, 'hotovo');
      const d = donePill(s);
      eq(!!d.params.undo, !edited, name);
      if (!edited) {
        eq((await post('/api/undo', { id: d.id })).status, 200, 'vrátenie po opravách');
        eq(fs.existsSync(path.join(r.proj, 'impl.txt')), false, 'nový súbor zmazaný');
      }
    }
  });

  await test('Dlho tichý agent: upozornenie, počkať, zmiznutie po odpovedi', async () => {
    await stopServer(server);
    server = await startServer({ DUO_IDLE_MS: '300' });
    ctrl({ scenario: 'agree', delay: 2500 });
    await post('/api/new');
    await msg('Dlhá úloha.', ['cx']);
    let s = await waitFor((s) => s.messages.find((m) => m.kind === 'agent' && m.idle) && s, 4000, 'upozornenie');
    const m = s.messages.find((x) => x.kind === 'agent');
    eq([m.status, (await post('/api/wait', { id: m.id })).status], ['running', 200], 'agent beží ďalej');
    eq((await state()).messages.find((x) => x.id === m.id).idle, 0, 'po „počkať“ zmizne');
    s = await waitFor((s) => idle(s) && s, 15000, 'dobehol');
    eq([s.messages.find((x) => x.id === m.id).idle || 0, (await post('/api/wait', { id: m.id })).status], [0, 409], 'po skončení');
    ctrl({ scenario: 'agree' });
    await stopServer(server);
    server = await startServer();
  });

  await test('Chýbajúce CLI → chyba v chate', async () => {
    await stopServer(server);
    const fakeHome = path.join(TMP, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    server = await startServer({ HOME: fakeHome, PATH: '/usr/bin:/bin', DUO_BIN_DIR: path.join(TMP, 'empty') });
    const start = (await state()).messages.length;
    await msg('Ahoj', ['cx']);
    const s = await waitFor((s) => idle(s) && since(s, start).some((m) => m.errKey) && s, 5000, 'chyba');
    eq(since(s, start).find((m) => m.errKey).errKey, 'notFoundCx', 'správa');
    const h = (await req('GET', '/api/health')).json;
    eq(h.codex.ok, false, 'health codex nenájdené');
  });

  await stopServer(server);
  const ok = results.filter((r) => r[0]).length;
  console.log(`\n${ok} z ${results.length} testov prešlo.`);
  process.exit(ok === results.length ? 0 : 1);
})().catch(async (e) => {
  console.error(e);
  await stopServer(server);
  process.exit(1);
});
