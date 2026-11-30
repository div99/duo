'use strict';
require('./git-env');
// UI test in headless Chrome: light and dark mode, 390 px width, console errors, screenshots.
// Run: node test/ui.js [screenshot-folder]
// Uses stand-in CLIs (test/bin) and temporary folders.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// Tests run on another port than the app, so they never connect to a running DUO.
const PORT = Number(process.env.DUO_TEST_PORT) || 4599;
const CDP_PORT = 9339;
const CHROME = require('./chrome')();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-ui-'));
// The temporary folder is always removed at the end (also on error).
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* stays in the temporary files */ } });
const OUT = path.resolve(process.argv[2] || path.join(TMP, 'shots'));
const PROJ = path.join(TMP, 'projects', 'invoices-app');
const CTRL = path.join(TMP, 'ctrl.json');
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(PROJ, { recursive: true });
fs.writeFileSync(path.join(PROJ, 'README.md'), '# test\n');
execFileSync('git', ['init', '-q'], { cwd: PROJ });
execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'], { cwd: PROJ });
execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: PROJ });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ctrl = (o) => fs.writeFileSync(CTRL, JSON.stringify(o));

function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: data ? { 'Content-Type': 'application/json' } : {} }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(d); } });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
const state = () => req('GET', '/api/state');
async function waitFor(fn, ms = 10000) {
  const end = Date.now() + ms;
  let s;
  while (Date.now() < end) { s = await state(); const v = fn(s); if (v) return v; await sleep(50); }
  throw new Error('timed out: ' + JSON.stringify(s.wf) + '\n' + s.messages.slice(-5).map((m) => [m.kind, m.agent, m.role, m.ctype, m.status, (m.text || '').slice(0, 40), m.to].join(' ')).join('\n'));
}
const idle = (s) => !s.busy.cl && !s.busy.cx;
const card = (s, t) => [...s.messages].reverse().find((m) => m.ctype === t);

function getJSON(url) {
  return new Promise((resolve, reject) => http.get(url, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); }).on('error', reject));
}

class CDP {
  async until(expression, timeout = 5000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await this.eval(expression)) return;
      await sleep(50);
    }
    throw new Error('UI timed out: ' + expression);
  }
  constructor(url) {
    this.id = 0; this.wait = new Map(); this.problems = [];
    this.ws = new WebSocket(url);
    this.ready = new Promise((r) => { this.ws.onopen = r; });
    this.ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.wait.has(m.id)) { const w = this.wait.get(m.id); this.wait.delete(m.id); m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result); return; }
      if (m.method === 'Runtime.exceptionThrown') this.problems.push('výnimka: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
      if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(m.params.type)) this.problems.push('console.' + m.params.type + ': ' + m.params.args.map((a) => a.value ?? a.description).join(' '));
      if (m.method === 'Log.entryAdded' && ['error', 'warning'].includes(m.params.entry.level)) {
        const entry = m.params.entry;
        // Browser/antivirus extensions can inject external scripts. Their policy
        // warnings are not diagnostics from DUO; runtime exceptions still count.
        const external = entry.url && /^https?:/.test(entry.url) && new URL(entry.url).origin !== `http://127.0.0.1:${PORT}`;
        if (!external) this.problems.push('log: ' + entry.text + ' ' + (entry.url || ''));
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.wait.set(id, { resolve, reject }));
  }
  async eval(expr) { const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); return r.result.value; }
}

async function shot(cdp, name, { width, height, dark }) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: width < 600 });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
  await cdp.eval(`(document.documentElement.dataset.theme === 'dark') !== ${!!dark} && document.getElementById('thm').click()`);
  await sleep(400);
  await cdp.eval('document.getElementById("thread").scrollTop = 1e9');
  await sleep(200);
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(r.data, 'base64'));
}

(async () => {
  const results = [];
  const check = (ok, name, info = '') => { results.push(ok); console.log(`  ${ok ? '✓' : '✗'} ${name}${info ? ' – ' + info : ''}`); };

  ctrl({ scenario: 'stuck' });
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, HOME: TMP, DUO_HOME: path.join(TMP, 'home'), DUO_PORT: String(PORT), DUO_NO_OPEN: '1', DUO_BIN_DIR: path.join(__dirname, 'bin'), DUO_FAKE_CTRL: CTRL, CODEX_HOME: path.join(TMP, 'codex'), DUO_FAKE_TERMINAL: path.join(TMP, 'terminal.txt') },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const started = await new Promise((resolve) => { let o = ''; server.stdout.on('data', (d) => { o += d; if (/already running/.test(o)) resolve(false); else if (/running at/.test(o)) resolve(true); }); server.on('exit', () => resolve(false)); });
  if (!started) { console.error('Port ' + PORT + ' is in use – the test will not start.'); process.exit(1); }
  await req('POST', '/api/project', { path: PROJ });

  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(TMP, 'chrome')}`, '--disable-component-update', '--disable-background-networking', '--disable-features=OptimizationGuideModelDownloading,OptimizationHints,OptimizationTargetPrediction', '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank'], { stdio: 'ignore' });
  let pages;
  for (let i = 0; i < 50; i++) { try { pages = await getJSON(`http://127.0.0.1:${CDP_PORT}/json/list`); if (pages.some((p) => p.type === 'page')) break; } catch { /* wait */ } await sleep(200); }
  const cdp = new CDP(pages.find((p) => p.type === 'page').webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Page.enable');
  const url = `http://127.0.0.1:${PORT}/`;

  async function actionError(selector, endpoint) {
    await cdp.eval(`(() => {
      const original = window.fetch;
      window.duoActionTest = { calls: 0, restore: () => { window.fetch = original; delete window.duoActionTest; } };
      window.fetch = (url, ...args) => url === ${JSON.stringify(endpoint)}
        ? new Promise(resolve => { window.duoActionTest.calls++; window.duoActionTest.resolve = resolve; })
        : original(url, ...args);
    })()`);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        check(await cdp.eval(`(() => {
          const b = document.querySelector(${JSON.stringify(selector)}), row = b.closest('.next');
          b.click(); b.click();
          return !row.querySelector('.err') && [...row.querySelectorAll('button')].every(b => b.disabled) && window.duoActionTest.calls === ${attempt + 1};
        })()`), endpoint + ': during the attempt no old error and no repeated clicks');
        await cdp.eval(`(async () => {
          window.duoActionTest.resolve(new Response(JSON.stringify({ error: 'cannotReview' }), { status: 409 }));
          await new Promise(resolve => setTimeout(resolve, 0));
        })()`);
        check(await cdp.eval(`(() => {
          const row = document.querySelector(${JSON.stringify(selector)}).closest('.next'), err = row.querySelector('.err');
          return err?.textContent === 'Túto odpoveď sa nedá posúdiť.' && err.getAttribute('role') === 'alert'
            && getComputedStyle(err).display !== 'none' && err.getBoundingClientRect().height > 0
            && err.getBoundingClientRect().top >= Math.max(...[...row.querySelectorAll('button')].map(b => b.getBoundingClientRect().bottom))
            && [...row.querySelectorAll('button')].every(b => !b.disabled);
        })()`), endpoint + ': error visible under the buttons, another attempt allowed');
      }
    } finally {
      await cdp.eval('window.duoActionTest.restore()');
    }
  }

  try {
    // Empty state
    await cdp.send('Page.navigate', { url });
    await sleep(1200);
    check(await cdp.eval(`document.documentElement.lang === 'sk'`), 'Slovak by default (also in an English browser)');
    check(await cdp.eval('!!document.querySelector("#intro h1") && document.querySelector("#intro p").textContent'), 'empty state', await cdp.eval('document.querySelector("#intro p")?.textContent'));
    check(await cdp.eval(`document.getElementById('intro').classList.contains('hello')`), 'empty state: the opening animation plays');
    await cdp.eval(`document.querySelector('#lang button[data-l="en"]').click()`);
    await sleep(300);
    check(await cdp.eval(`!!document.getElementById('intro') && !document.getElementById('intro').classList.contains('hello')`), 'empty state: no replay after a language switch');
    await cdp.eval(`document.querySelector('#lang button[data-l="sk"]').click()`);
    await sleep(300);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    check(await cdp.eval(`document.documentElement.dataset.theme === 'light' && getComputedStyle(document.body).backgroundColor === 'rgb(255, 255, 255)'`), 'light mode by default even with a dark system');
    check(await cdp.eval(`(() => { const c = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; }; const a = [c(document.getElementById('ic-cl')), c(document.getElementById('ta')), c(document.getElementById('send'))]; return Math.max(...a) - Math.min(...a) < 1.5; })()`), 'input: icons, text and button on one axis');
    // The text line (not only the field) must be centred between the icons.
    const line = await cdp.eval(`(() => { const t = document.getElementById('ta'), s = getComputedStyle(t), r = t.getBoundingClientRect(), i = document.getElementById('ic-cl').getBoundingClientRect(); return { font: s.fontSize + '/' + s.lineHeight, off: r.top + parseFloat(s.paddingTop) + parseFloat(s.lineHeight) / 2 - (i.top + i.height / 2) }; })()`);
    check(line.font === '16px/24px' && Math.abs(line.off) < 1.5, 'input: text line centred', JSON.stringify(line));
    check(await cdp.eval(`(() => { const r = document.getElementById('steps').getBoundingClientRect(); const t = document.querySelector('.top').getBoundingClientRect(); return t.top === 0 && t.height > 30 && document.scrollingElement.scrollTop === 0; })()`), 'top bar visible');
    await cdp.eval(`document.getElementById('thm').click()`);
    check(await cdp.eval(`document.documentElement.dataset.theme === 'dark' && localStorage.getItem('duo.theme') === 'dark'`), 'the switch turns on dark mode and remembers it');
    await cdp.send('Page.reload');
    await sleep(800);
    check(await cdp.eval(`document.documentElement.dataset.theme === 'dark'`), 'dark mode stays after reload');
    await cdp.eval(`document.getElementById('thm').click()`);
    // The screenshot is taken after the opening animation.
    await sleep(1000);
    await shot(cdp, '01-prazdny-desktop-light', { width: 1280, height: 800 });
    await shot(cdp, '01-prazdny-desktop-dark', { width: 1280, height: 800, dark: true });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
    await cdp.eval(`document.documentElement.dataset.theme === 'dark' && document.getElementById('thm').click()`);
    await cdp.eval(`document.getElementById('path').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
    await sleep(200);
    check(await cdp.eval(`(() => { const i = document.querySelector('.proj input'); const st = getComputedStyle(i); return document.activeElement === i && st.outlineStyle === 'none' && st.height === '30px'; })()`), 'path field: no thick outline');
    const clip = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 700, height: 70, scale: 2 } });
    fs.writeFileSync(path.join(OUT, '00-cesta-uprava.png'), Buffer.from(clip.data, 'base64'));
    await cdp.eval(`document.querySelector('.proj input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

    // The whole workflow through the UI: sending from the input (Enter).
    await cdp.eval(`(() => { const t = document.getElementById('ta'); t.value = 'Chcem pridať export faktúr do CSV s filtrom podľa dátumu.'; t.dispatchEvent(new Event('input')); t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    await waitFor((s) => idle(s) && s.messages.some((m) => m.kind === 'agent' && m.status === 'done'));
    // Switch icons: select Codex, deselect Claude (clicking as a user).
    await cdp.eval(`document.getElementById('ic-cx').click(); document.getElementById('ic-cl').click();`);
    check(await cdp.eval(`document.getElementById('ic-cx').getAttribute('aria-pressed') === 'true' && document.getElementById('ic-cl').getAttribute('aria-pressed') === 'false'`), 'icon selection (aria-pressed)');
    await cdp.eval(`document.getElementById('ic-cx').click()`);
    check(await cdp.eval(`document.getElementById('ic-cx').getAttribute('aria-pressed') === 'true'`), 'the last selected icon cannot be deselected');
    await sleep(300);
    check(await cdp.eval(`document.querySelectorAll('.rvbtn').length === 1 && document.querySelector('.rvbtn').textContent.trim() === 'Dať posúdiť Codexu'`), 'a Codex review button is under the answer', await cdp.eval(`[...document.querySelectorAll('.rvbtn')].map(b => b.textContent).join('|')`));
    const rb = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 200, y: 0, width: 880, height: 520, scale: 2 } });
    fs.writeFileSync(path.join(OUT, '00-tlacidlo-posudit.png'), Buffer.from(rb.data, 'base64'));
    await actionError('.rvbtn', '/api/review');
    await cdp.eval(`document.querySelector('.rvbtn').click()`);
    await waitFor((s) => card(s, 'summary') && idle(s));
    check(await cdp.eval(`!document.querySelector('.next .err')`), 'after an error the review continues without an error');
    await sleep(300);
    await shot(cdp, '02-diskusia-desktop-light', { width: 1280, height: 900 });
    await shot(cdp, '02-diskusia-mobil-light', { width: 390, height: 844 });

    // Decide the points of the summary in the UI: choices can change, the implementer button sends them all.
    ctrl({ scenario: 'agree' });
    const sumState = `(() => { const c = [...document.querySelectorAll('.card')].find(x => x.querySelector('.btns[data-impl]')); const impl = [...c.querySelectorAll('.btns[data-impl] button')]; return { picks: [...c.querySelectorAll('.btns[data-row] button.pick')].map(b => b.closest('.btns').dataset.row + ':' + b.dataset.v), own: [...c.querySelectorAll('.reply.own.pick input')].map(i => i.name), impl: impl.map(b => b.textContent.trim() + (b.disabled ? ':off' : ':on')), hint: !c.querySelector('.hint').hidden, sends: c.querySelectorAll('.reply .send').length }; })()`;
    check(await cdp.eval(`JSON.stringify(${sumState})`) === JSON.stringify({ picks: [], own: [], impl: ['Claude:off', 'Codex:off'], hint: true, sends: 0 }), 'summary: implementer waits for all points', await cdp.eval(`JSON.stringify(${sumState})`));
    check(await cdp.eval(`JSON.stringify([...document.querySelectorAll('.card table.sum tbody tr')].map(tr => [...tr.querySelectorAll('.why')].map(w => w.textContent)))`) === JSON.stringify([['claude má dôvod (P1).', 'codex má dôvod (P1).'], ['claude má dôvod (P2).', 'codex má dôvod (P2).']]), 'summary: the reason of each agent under its position');
    await cdp.eval(`document.querySelector('.card .btns[data-row="P1"] button[data-v="cx"]').click()`);
    await cdp.eval(`document.querySelector('.card .btns[data-row="P1"] button[data-v="cl"]').click()`);
    await cdp.eval(`(() => { const i = document.querySelector('.card input[name="r-P2"]'); i.value = 'Oddeľovač ; a BOM'; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    await sleep(300);
    check(await cdp.eval(`JSON.stringify(${sumState})`) === JSON.stringify({ picks: ['P1:cl'], own: ['r-P2'], impl: ['Claude:on', 'Codex:on'], hint: false, sends: 0 }), 'summary: a choice can change, Enter sends nothing', await cdp.eval(`JSON.stringify(${sumState})`));
    check((await state()).messages.find((m) => m.ctype === 'summary').rows.every((r) => !r.picked), 'summary: nothing sent before the implementer');
    check(await cdp.eval(`JSON.stringify([[...document.querySelectorAll('.card .btns[data-row] button')].map(b => b.getAttribute('aria-pressed')), document.activeElement.closest('.btns[data-impl]') ? document.activeElement.dataset.v : null])`) === JSON.stringify([['true', 'false', 'false', 'false'], 'cl']), 'summary: the choice is announced, Enter moves to the implementer', await cdp.eval(`document.activeElement.outerHTML.slice(0, 80)`));
    // Unsent choices survive a language switch, a reload and a chat switch.
    const draft = `JSON.stringify((() => { const c = [...document.querySelectorAll('.card')].find(x => x.querySelector('.btns[data-impl]')); return [[...c.querySelectorAll('.btns[data-row] button.pick')].map(b => b.closest('.btns').dataset.row + ':' + b.dataset.v), [...c.querySelectorAll('.reply.own input')].map(i => i.value), [...c.querySelectorAll('.btns[data-impl] button')].map(b => b.disabled)]; })())`;
    const kept = JSON.stringify([['P1:cl'], ['', 'Oddeľovač ; a BOM'], [false, false]]);
    await cdp.eval(`document.querySelector('#lang button[data-l="en"]').click()`);
    await sleep(400);
    check(await cdp.eval(draft) === kept, 'summary: the choice stays after a language switch', await cdp.eval(draft));
    await cdp.eval(`document.querySelector('#lang button[data-l="sk"]').click()`);
    await sleep(400);
    await cdp.send('Page.reload');
    await sleep(1200);
    check(await cdp.eval(draft) === kept, 'summary: the choice stays after a reload', await cdp.eval(draft));
    const sumChat = (await state()).chat;
    await req('POST', '/api/new');
    await sleep(400);
    await req('POST', '/api/open', { id: sumChat });
    await sleep(600);
    check(await cdp.eval(draft) === kept, 'summary: the choice stays after switching chats', await cdp.eval(draft));
    await shot(cdp, '03-rozhodnutie-desktop-light', { width: 1280, height: 900 });
    await shot(cdp, '03-rozhodnutie-desktop-dark', { width: 1280, height: 900, dark: true });
    await cdp.eval(`[...document.querySelectorAll('.card')].pop().querySelector('.btns[data-impl] button[data-v="cl"]').click()`);
    await waitFor((s) => card(s, 'question') && idle(s));
    const sum = (await state()).messages.find((m) => m.ctype === 'summary');
    check(JSON.stringify([sum.rows.map((r) => [r.picked, r.answer || null]), sum.implementer]) === JSON.stringify([[['cl', null], ['own', 'Oddeľovač ; a BOM']], 'cl']), 'summary: decisions and implementer sent at once', JSON.stringify(sum.rows));
    check(!(await state()).messages.some((m) => m.ctype === 'decision'), 'summary: no separate implementer card');
    check(await cdp.eval(`!Object.keys(localStorage).some(k => k.startsWith('duo.draft.'))`), 'summary: the draft is removed after the decision');
    await sleep(300);
    check(await cdp.eval(`[...document.querySelectorAll('.card button.pick')].some(b => b.textContent.trim() === 'Claude')`), 'the chosen option is filled');
    check(await cdp.eval(`(() => { const c = [...document.querySelectorAll('.card')].find(x => x.querySelector('.btns[data-impl]')); return !!c && [...c.querySelectorAll('.btns[data-impl] button')].map(b => b.textContent.trim() + (b.disabled ? ':off' : '')).join('|') === 'Claude:off|Codex:off' && [...c.querySelectorAll('input')].every(i => i.disabled); })()`), 'summary after the decision: locked, implementer buttons with names');
    check(await cdp.eval(`[...document.querySelectorAll('.st')].map(s => s.className).join(',') === 'st done,st done,st done,st done,st done,st on'`), 'steps: Fixes current', await cdp.eval(`[...document.querySelectorAll('.st')].map(s => s.className + ':' + s.textContent).join(' | ')`));
    await shot(cdp, '05-otazka-desktop-light', { width: 1280, height: 900 });
    await shot(cdp, '05-otazka-desktop-dark', { width: 1280, height: 900, dark: true });
    await shot(cdp, '05-otazka-mobil-light', { width: 390, height: 844 });

    // 390 px width: steps do not overlap, the page does not scroll horizontally.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(300);
    const lay = await cdp.eval(`(() => {
      const st = [...document.querySelectorAll('.st')].map(e => e.getBoundingClientRect());
      let overlap = false; for (let i = 1; i < st.length; i++) if (st[i].left < st[i-1].right - 0.5 || Math.abs(st[i].top - st[0].top) > 1) overlap = true;
      const nav = document.getElementById('steps').getBoundingClientRect(), proj = document.querySelector('.proj').getBoundingClientRect();
      return { overlap, secondLine: nav.top >= proj.bottom - 1, hscroll: document.documentElement.scrollWidth > innerWidth, projWord: getComputedStyle(document.querySelector('.proj span')).display };
    })()`);
    check(!lay.overlap, '390 px: steps do not overlap (one row, scrolling)');
    check(lay.secondLine, '390 px: steps on the second row');
    check(!lay.hscroll, '390 px: no horizontal page scroll');
    check(lay.projWord === 'none', '390 px: the Project label is hidden');

    // Answer the question with own text.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });
    await cdp.eval(`(() => { const i = [...document.querySelectorAll('.card input[name="q"]')].pop(); i.value = 'Bez limitu'; i.nextElementSibling.click(); })()`);
    await waitFor((s) => s.wf.done && idle(s));
    await sleep(300);
    check(await cdp.eval(`[...document.querySelectorAll('.st')].every(s => s.className === 'st done')`), 'all steps done at the end');
    check(await cdp.eval(`[...document.querySelectorAll('.donecard .dh b')].pop()?.textContent === 'Hotovo'`), 'done at the end');
    check(await cdp.eval(`!document.getElementById('col').textContent.includes('duo') && !document.getElementById('col').textContent.includes('"verdict"')`), 'the duo block is not shown');
    check(await cdp.eval(`!!document.querySelector('.txt table') && document.querySelector('.txt table td:last-child').textContent === '<b>x</b>'`), 'Markdown table and escaped HTML');
    check(await cdp.eval(`document.querySelector('.diff')?.textContent.includes('impl.txt')`), 'summary of changes');
    // Step list: click opens it, aria-expanded
    const logOk = await cdp.eval(`(() => { const a = document.querySelector('.act.end'); const t0 = a.textContent; a.click(); const r = a.getAttribute('aria-expanded') === 'true' && a.nextElementSibling.classList.contains('open'); return r ? t0 : ''; })()`);
    check(!!logOk, 'the step row opens the list', logOk);
    await shot(cdp, '06-hotovo-desktop-light', { width: 1280, height: 900 });
    await shot(cdp, '06-hotovo-desktop-dark', { width: 1280, height: 900, dark: true });
    await shot(cdp, '06-hotovo-mobil-light', { width: 390, height: 844 });

    // Running agent: indicator, Stop, pulsing icon.
    ctrl({ scenario: 'agree', delay: 20000 });
    await cdp.eval(`(() => { const t = document.getElementById('ta'); t.value = 'Ešte otázka.'; t.dispatchEvent(new Event('input')); document.getElementById('send').click(); })()`);
    await sleep(800);
    check(await cdp.eval(`document.getElementById('ic-cx').classList.contains('busy') && !!document.querySelector('.stop')`), 'working agent: pulse, Stop');
    const sel = await cdp.eval(`(() => { const cl = document.getElementById('ic-cl'), cx = document.getElementById('ic-cx'); const v = () => cl.getAttribute('aria-pressed') + '/' + cx.getAttribute('aria-pressed'); const start = v(); cl.click(); cx.click(); const off = v(); cx.click(); cl.click(); return { start, off, end: v() }; })()`);
    check(sel.off === 'true/false' && sel.end === sel.start, 'a working agent can be removed from recipients', JSON.stringify(sel));
    await shot(cdp, '04-pracuje-desktop-light', { width: 1280, height: 900 });
    await shot(cdp, '04-pracuje-desktop-dark', { width: 1280, height: 900, dark: true });
    await cdp.eval(`document.querySelector('.stop').click()`);
    await waitFor((s) => idle(s));
    await sleep(300);
    check(await cdp.eval(`[...document.querySelectorAll('.sys')].pop().textContent === 'Zastavené' && !document.querySelector('.stop')`), 'Stop → Stopped pill');

    // Page reload: the whole history
    const n1 = await cdp.eval(`document.querySelectorAll('#col > *').length`);
    await cdp.send('Page.reload');
    await sleep(1200);
    const n2 = await cdp.eval(`document.querySelectorAll('#col > *').length`);
    check(n1 === n2 && n1 > 20, 'page reload shows the whole history', `${n1} → ${n2}`);
    await shot(cdp, '07-cely-chat-desktop-light', { width: 1280, height: 900 });

    // Copy a message to the clipboard.
    await cdp.send('Browser.grantPermissions', { origin: `http://127.0.0.1:${PORT}`, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    const cpInfo = await cdp.eval(`(() => { const u = document.querySelector('.msg.me .cp'); const a = [...document.querySelectorAll('.ag > .cprow:not([hidden]) .cp')]; return { user: !!u, agents: a.length, hiddenOpacity: getComputedStyle(u).opacity }; })()`);
    check(cpInfo.user && cpInfo.agents > 3 && cpInfo.hiddenOpacity === '0', 'copying: buttons on messages, hidden without the mouse', JSON.stringify(cpInfo));
    // Click as a user (userGesture), so the browser allows writing to the clipboard.
    await cdp.send('Page.bringToFront');
    await cdp.send('Runtime.evaluate', { expression: `[...document.querySelectorAll('.msg')].find(x => x.querySelector('.role')?.textContent === 'Autor').querySelector('.ag > .cprow .cp').click()`, userGesture: true, awaitPromise: true });
    await sleep(400);
    const done = await cdp.eval(`[...document.querySelectorAll('.cp.done')].map(b => b.textContent).join('|')`);
    const clipRes = await cdp.send('Runtime.evaluate', { expression: 'navigator.clipboard.readText()', userGesture: true, awaitPromise: true, returnByValue: true });
    const clipText = clipRes.result && clipRes.result.value || '';
    check(done === 'Skopírované' && clipText.startsWith('## Návrh: export do CSV') && !clipText.includes('```duo'), 'copying: agent answer in the clipboard as Markdown', JSON.stringify({ done, clip: clipText.slice(0, 40), err: clipRes.exceptionDetails && clipRes.exceptionDetails.exception && clipRes.exceptionDetails.exception.description }));

    // Screenshot with Cmd+V into the input.
    ctrl({ scenario: 'agree' });
    await cdp.eval(`(async () => {
      const c = document.createElement('canvas'); c.width = 320; c.height = 200;
      const g = c.getContext('2d'); g.fillStyle = '#1e1e1e'; g.fillRect(0, 0, 320, 200); g.fillStyle = '#f48771'; g.fillRect(20, 40, 200, 14);
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      const dt = new DataTransfer(); dt.items.add(new File([blob], 'screenshot.png', { type: 'image/png' }));
      const ta = document.getElementById('ta'); ta.focus();
      ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    })()`);
    await sleep(800);
    check(await cdp.eval(`document.querySelectorAll('#att .th img').length === 1 && !document.getElementById('att').hidden && !document.getElementById('send').disabled`), 'Cmd+V: screenshot preview above the text');
    await shot(cdp, '10-screenshot-composer', { width: 1280, height: 900 });
    await cdp.eval(`(() => { const t = document.getElementById('ta'); t.value = 'Čo je na obrázku?'; t.dispatchEvent(new Event('input')); document.getElementById('send').click(); })()`);
    await sleep(1200);
    const sent = await cdp.eval(`(() => { const b = [...document.querySelectorAll('.msg.me')].pop(); const img = b.querySelector('.uimgs img'); return { att: document.getElementById('att').hidden, img: !!img && img.naturalWidth === 320, text: b.querySelector('.utxt').textContent }; })()`);
    check(sent.att && sent.img && sent.text === 'Čo je na obrázku?', 'Cmd+V: image in the sent message, input cleared', JSON.stringify(sent));
    await waitFor((s) => idle(s));

    // SK | EN language switch: redraws the interface and older messages.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });
    await cdp.eval(`document.querySelector('#lang button[data-l="en"]').click()`);
    await sleep(500);
    const en = await cdp.eval(`({ lang: document.documentElement.lang, ph: document.getElementById('ta').placeholder, proj: document.getElementById('projLbl').textContent, steps: [...document.querySelectorAll('.st')].map(s => s.textContent).join(','), sys: [...document.querySelectorAll('.sys, .donecard .dh b')].map(s => s.textContent), roles: [...document.querySelectorAll('.role')].map(r => r.textContent).filter(Boolean), pressed: document.querySelector('#lang button[data-l="en"]').getAttribute('aria-pressed') })`);
    check(en.lang === 'en' && en.ph === 'Write a message…' && en.proj === 'Project' && en.pressed === 'true', 'EN: static texts', JSON.stringify([en.lang, en.ph, en.proj]));
    check(en.steps === 'Proposal,Review,Discussion,Implementation,Code review,Fixes', 'EN: steps', en.steps);
    check(en.sys.includes('Done') && en.sys.includes('Codex is reviewing Claude\'s proposal') && en.roles.includes('Author') && en.roles.includes('Reviewer'), 'EN: older messages in English', en.sys.slice(0, 3).join(' | '));
    check((await state()).lang === 'en', 'EN: language saved on the server');
    await shot(cdp, '09-en-desktop-light', { width: 1280, height: 900 });
    await shot(cdp, '09-en-mobile-light', { width: 390, height: 844 });
    const layEn = await cdp.eval(`({ hscroll: document.documentElement.scrollWidth > innerWidth, oneRow: ['#histBtn', '.tmark', '.proj', '#term', '#lang', '#new', '#thm'].every((q) => Math.abs(document.querySelector(q).getBoundingClientRect().top - document.querySelector('#lang').getBoundingClientRect().top) < 12) })`);
    check(!layEn.hscroll && layEn.oneRow, '390 px: logo, path, SK|EN, + and theme in one row', JSON.stringify(layEn));
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });
    await cdp.eval(`document.querySelector('#lang button[data-l="sk"]').click()`);
    await sleep(500);
    check(await cdp.eval(`document.getElementById('ta').placeholder === 'Napíš správu…' && [...document.querySelectorAll('.donecard .dh b')].some(s => s.textContent === 'Hotovo')`), 'SK: back to Slovak');

    // Even long Windows paths must leave enough room for all workflow steps.
    for (const [width, l] of [[1280, 'sk'], [1280, 'en'], [1200, 'sk'], [1200, 'en']]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 2, mobile: false });
      await cdp.eval(`document.querySelector('#lang button[data-l="${l}"]').click()`);
      await sleep(300);
      await cdp.eval(`document.getElementById('path').textContent = ${JSON.stringify('C:\\Users\\Lukáš\\Documents\\A very long project folder\\Nested folder\\invoices-app')}`);
      const fit = await cdp.eval(`(() => { const n = document.getElementById('steps'); return { rows: new Set([...n.children].map(s => Math.round(s.getBoundingClientRect().top))).size, over: n.scrollWidth - n.clientWidth, head: document.querySelector('.top').offsetHeight }; })()`);
      check(fit.rows === 1 && fit.over <= 0 && fit.head < 60, `${width} px (${l}): all steps in one row`, JSON.stringify(fit));
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });
    await cdp.eval(`document.querySelector('#lang button[data-l="sk"]').click()`);
    await cdp.eval(`document.getElementById('term').click()`);
    await sleep(500);
    const opened = path.join(TMP, 'terminal.txt');
    check(fs.existsSync(opened) && fs.readFileSync(opened, 'utf8') === PROJ, 'the Terminal icon opens the project folder');

    // Sending waits for the image upload; text with an image is pasted; an error is visible.
    const paste = await cdp.eval(`(async () => {
      const original = window.fetch;
      window.fetch = (url, ...a) => (url === '/api/upload' ? new Promise((r) => setTimeout(r, 700)).then(() => original(url, ...a)) : original(url, ...a));
      const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
      const make = (text) => { const dt = new DataTransfer(); dt.items.add(new File([png], 'a.png', { type: 'image/png' })); if (text) dt.setData('text/plain', text); return new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }); };
      const t = document.getElementById('ta');
      const mixed = make('text'), only = make('');
      t.value = 'S obrázkom'; t.dispatchEvent(new Event('input'));
      t.dispatchEvent(only);
      t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 1500));
      const sent = [...document.querySelectorAll('.msg.me')].pop();
      const result = { only: only.defaultPrevented, text: sent.querySelector('.utxt').textContent, images: sent.querySelectorAll('.uimgs img').length, left: document.querySelectorAll('#att .th').length };
      t.dispatchEvent(mixed);
      result.mixed = mixed.defaultPrevented;
      await new Promise((r) => setTimeout(r, 1000));
      document.querySelector('#att .thx').click();
      window.fetch = (url, ...a) => (url === '/api/message' ? Promise.resolve(new Response('{"error":"switching"}', { status: 409 })) : original(url, ...a));
      t.value = 'Neodošle sa'; t.dispatchEvent(new Event('input'));
      document.getElementById('send').click();
      await new Promise((r) => setTimeout(r, 300));
      const box = document.getElementById('compErr');
      result.error = box.getBoundingClientRect().height > 0 ? box.textContent : '';
      result.kept = t.value;
      window.fetch = original;
      t.value = ''; t.dispatchEvent(new Event('input'));
      result.cleared = box.hidden;
      return result;
    })()`);
    check(paste.only && !paste.mixed && paste.text === 'S obrázkom' && paste.images === 1 && paste.left === 0, 'an image pasted right before Enter is sent; text is not lost when pasting', JSON.stringify(paste));
    check(paste.error.includes('prepína') && paste.kept === 'Neodošle sa' && paste.cleared, 'a send error is visible', JSON.stringify(paste));
    await waitFor((s) => idle(s));
    await sleep(400);

    // Chat history.
    const H = `document.getElementById('hist')`;
    const closed = await cdp.eval(`({ hidden: ${H}.hidden, btn: !document.getElementById('histBtn').hidden, left: document.querySelector('.top').getBoundingClientRect().left })`);
    check(closed.hidden && closed.btn && closed.left === 0, 'history: closed, only the button remains', JSON.stringify(closed));
    await shot(cdp, '11-historia-zatvorena', { width: 1280, height: 900 });
    await cdp.eval(`document.getElementById('new').click()`);
    await sleep(600);
    check(await cdp.eval(`!!document.getElementById('intro') && !document.querySelector('.msg')`), 'new chat without confirmation');
    check(await cdp.eval(`document.getElementById('intro').classList.contains('hello')`), 'new chat: the opening animation plays');
    await cdp.eval(`(() => { const t = document.getElementById('ta'); t.value = 'Druhý chat'; t.dispatchEvent(new Event('input')); document.getElementById('send').click(); })()`);
    await sleep(500);
    await waitFor((s) => idle(s));
    await cdp.eval(`document.getElementById('histBtn').click()`);
    await sleep(400);
    const open = await cdp.eval(`({ w: ${H}.getBoundingClientRect().width, left: document.querySelector('.top').getBoundingClientRect().left, items: [...document.querySelectorAll('.itt')].map(e => e.textContent), on: document.querySelector('.it.on .itt')?.textContent, grp: document.querySelector('.grp')?.textContent })`);
    check(open.w === 300 && open.left === 300 && open.items.length === 2 && open.on === 'Druhý chat' && open.grp === 'Dnes', 'history: open panel with the list', JSON.stringify(open));
    await shot(cdp, '11-historia-otvorena', { width: 1280, height: 900 });
    await shot(cdp, '11-historia-otvorena-dark', { width: 1280, height: 900, dark: true });
    // Search in the history.
    const search = async (q) => {
      await cdp.eval(`(() => { const i = document.getElementById('hq'); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event('input')); })()`);
      await sleep(600);
      return cdp.eval(`({ n: document.querySelectorAll('.hlist .it').length, none: document.querySelector('.hlist .hnone')?.textContent || '' })`);
    };
    const all = await cdp.eval(`document.querySelectorAll('.hlist .it').length`);
    const hit = await search('export faktur');
    const miss = await search('toto-nikde-nie-je');
    await shot(cdp, '11-historia-hladanie', { width: 1280, height: 900 });
    await cdp.eval(`document.getElementById('hq').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await sleep(300);
    const cleared = await cdp.eval(`({ n: document.querySelectorAll('.hlist .it').length, q: document.getElementById('hq').value, open: !document.getElementById('hist').hidden })`);
    check(hit.n >= 1 && miss.n === 0 && miss.none === 'Nič sa nenašlo.' && cleared.n === all && cleared.q === '' && cleared.open, 'history: search, Esc clears the text', JSON.stringify({ all, hit, miss, cleared }));
    await cdp.eval(`document.getElementById('thm').click()`);
    await cdp.eval(`document.querySelectorAll('.itx')[1].click()`);
    await sleep(600);
    check(await cdp.eval(`document.querySelectorAll('.msg').length > 3 && !!document.querySelector('.card') && document.querySelectorAll('.it')[1].classList.contains('on')`), 'history: an older chat opens whole');
    await cdp.send('Page.reload');
    await sleep(1000);
    check(await cdp.eval(`!${H}.hidden`), 'history: the open panel is remembered');
    await cdp.eval(`window.confirm = () => true; document.querySelectorAll('.idel')[0].click()`);
    await sleep(500);
    check(await cdp.eval(`document.querySelectorAll('.it').length === 1`), 'history: chat deletion');
    await cdp.eval(`document.getElementById('histClose').click()`);
    check(await cdp.eval(`${H}.hidden && document.querySelector('.top').getBoundingClientRect().left === 0`), 'history: the close button closes the panel');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(300);
    await cdp.eval(`document.getElementById('histBtn').click()`);
    await sleep(400);
    check(await cdp.eval(`getComputedStyle(${H}).position === 'fixed' && !document.getElementById('shade').hidden && document.documentElement.scrollWidth <= innerWidth`), '390 px: the panel covers the chat');
    await shot(cdp, '11-historia-mobil', { width: 390, height: 844 });
    await cdp.eval(`document.querySelector('.itx').click()`);
    await sleep(300);
    check(await cdp.eval(`${H}.hidden && document.getElementById('shade').hidden`), '390 px: the panel closes after a selection');

    // Model in small grey text next to the name.
    const md = await cdp.eval(`(() => { const v = (a) => [...document.querySelectorAll('.msg .hd')].filter(h => h.querySelector('b').textContent === a).map(h => h.querySelector('.model').textContent).filter(Boolean).pop(); const e = [...document.querySelectorAll('.model')].find(x => x.textContent); return { cl: v('Claude'), cx: v('Codex'), size: getComputedStyle(e).fontSize, title: e.title }; })()`);
    check(md.cl === 'Opus 5.5' && md.cx === 'gpt-6.1-sol' && md.size === '11px' && !!md.title, 'model next to an answer', JSON.stringify(md));

    // Token usage next to an answer.
    const tok = await cdp.eval(`(() => { const t = [...document.querySelectorAll('.tok:not([hidden])')].pop(); return t ? { text: t.textContent, title: t.title } : null; })()`);
    check(tok && /^vstup [\d,]+k · výstup \d+/.test(tok.text) && tok.title.startsWith('Spotrebované tokeny'), 'token usage next to an answer', JSON.stringify(tok));

    // Project panel: tree and diff.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });
    fs.writeFileSync(path.join(PROJ, 'README.md'), '# app\n\nNový riadok.\n');
    const P = `document.getElementById('files')`;
    await cdp.eval(`document.getElementById('filesBtn').click()`);
    await cdp.until(`!!document.querySelector('.dl.p')`);
    const panel = await cdp.eval(`({ w: ${P}.getBoundingClientRect().width, right: Math.round(${P}.getBoundingClientRect().right), badges: [...document.querySelectorAll('.badge')].map(b => b.textContent).join(''), sel: document.querySelector('.tr.on .n')?.textContent, plus: [...document.querySelectorAll('.dl.p')].map(l => l.textContent).join('|'), hscroll: document.documentElement.scrollWidth > innerWidth })`);
    check(panel.w === 420 && panel.right === 1280 && panel.badges.includes('M') && panel.sel && panel.plus && !panel.hscroll, 'Project panel: tree with changes and diff', JSON.stringify(panel));
    await cdp.eval(`[...document.querySelectorAll('.tr[data-file]')].find(b => b.dataset.file === 'README.md').click()`);
    await cdp.until(`[...document.querySelectorAll('.dl.p')].some(l => l.textContent.includes('Nový riadok.'))`);
    check(await cdp.eval(`[...document.querySelectorAll('.dl.p')].some(l => l.textContent.includes('Nový riadok.'))`), 'Project panel: clicking a file shows its diff');
    await shot(cdp, '12-panel-projekt', { width: 1280, height: 900 });
    fs.writeFileSync(path.join(PROJ, 'clean.txt'), 'x\n');
    execFileSync('git', ['add', 'clean.txt'], { cwd: PROJ });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'cisty', '--', 'clean.txt'], { cwd: PROJ });
    await cdp.eval(`document.getElementById('filesReload').click()`);
    await sleep(700);
    await cdp.eval(`[...document.querySelectorAll('.tr[data-file]')].find(b => b.dataset.file === 'clean.txt').click()`);
    await sleep(400);
    const clean = await cdp.eval(`document.getElementById('dcode').textContent`);
    check(clean === 'Súbor nemá zmeny.', 'Project panel: unchanged file', clean);
    await cdp.eval(`[...document.querySelectorAll('.tr[data-file]')].find(b => b.dataset.file === 'README.md').click()`);
    await sleep(400);
    await shot(cdp, '12-panel-projekt-dark', { width: 1280, height: 900, dark: true });
    await cdp.eval(`document.getElementById('thm').click()`);
    await cdp.eval(`document.getElementById('histBtn').click()`);
    await sleep(400);
    const both = await cdp.eval(`({ app: document.querySelector('.app').getBoundingClientRect().width, head: [...document.querySelectorAll('.top > button, .top > .lang')].every(b => b.getBoundingClientRect().top < 40), hscroll: document.documentElement.scrollWidth > innerWidth })`);
    check(both.app === 560 && both.head && !both.hscroll, '1280 px: both panels at once, buttons stay in the first row', JSON.stringify(both));
    await shot(cdp, '12-oba-panely', { width: 1280, height: 900 });
    await cdp.eval(`document.getElementById('histClose').click(); document.getElementById('filesClose').click()`);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(300);
    const mob = await cdp.eval(`({ oneRow: ['#histBtn', '.proj', '#term', '#lang', '#new', '#thm', '#filesBtn'].every((q) => document.querySelector(q).getBoundingClientRect().top < 30), path: Math.round(document.getElementById('path').getBoundingClientRect().width) })`);
    check(mob.oneRow && mob.path >= 50, '390 px: top bar with the new button in one row', JSON.stringify(mob));
    await cdp.eval(`document.getElementById('filesBtn').click()`);
    await sleep(600);
    check(await cdp.eval(`getComputedStyle(${P}).position === 'fixed' && !document.getElementById('shade2').hidden && document.documentElement.scrollWidth <= innerWidth`), '390 px: the Project panel covers the chat');
    await shot(cdp, '12-panel-mobil', { width: 390, height: 844 });
    await cdp.eval(`document.getElementById('filesClose').click()`);

    // The agent changed nothing: card with an answer field.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });
    ctrl({ scenario: 'nochange' });
    execFileSync('git', ['add', '-A'], { cwd: PROJ });
    await cdp.eval(`document.getElementById('new').click()`);
    await sleep(500);
    await cdp.eval(`(() => { const t = document.getElementById('ta'); t.value = 'Úloha bez zmeny'; t.dispatchEvent(new Event('input')); document.getElementById('send').click(); })()`);
    await sleep(500);
    await waitFor((s) => idle(s));
    await sleep(300);
    await cdp.eval(`document.querySelector('.rvbtn').click()`);
    await waitFor((s) => idle(s) && s.messages.some((m) => m.ctype === 'decision'));
    await sleep(500);
    await cdp.eval(`document.querySelector('.card .btns button').click()`);
    await waitFor((s) => idle(s) && s.messages.some((m) => m.ctype === 'unchanged'));
    await sleep(600);
    const uc = await cdp.eval(`(() => { const c = [...document.querySelectorAll('.card')].pop(); return { text: c.querySelector('p').textContent, btns: [...c.querySelectorAll('.btns button')].map(b => b.textContent).join('|'), input: !!c.querySelector('input') }; })()`);
    check(uc.input && uc.text.includes('nezmenil žiadny súbor') && uc.btns === 'Skontrolovať aj tak|Ukončiť bez zmien', 'no changes: card with an answer and options', JSON.stringify(uc));
    await shot(cdp, '13-bez-zmien', { width: 1280, height: 900 });
    await cdp.eval(`(() => { const c = [...document.querySelectorAll('.card')].pop(); const i = c.querySelector('input'); i.value = 'ANSWER: pokračuj'; c.querySelector('.reply button').click(); })()`);
    await waitFor((s) => idle(s) && s.messages.some((m) => m.role === 'codeReviewer'));
    await sleep(600);
    check(await cdp.eval(`(() => { const f = [...document.querySelectorAll('.fids')].map(e => e.textContent); return f.join('|') === 'F1, F2'; })()`), 'the same questions in one card');

    // Direct implementation and a code check on request.
    ctrl({ scenario: 'agree' });
    await cdp.eval(`document.getElementById('new').click()`);
    await sleep(500);
    await cdp.eval(`(() => { const t = document.getElementById('ta'); t.value = 'Priama úloha'; t.dispatchEvent(new Event('input')); document.getElementById('send').click(); })()`);
    await sleep(500);
    await waitFor((s) => idle(s));
    await sleep(400);
    const two = await cdp.eval(`[...document.querySelectorAll('.next button')].map(b => b.textContent.trim()).join('|')`);
    check(/^Implementovať\|Dať posúdiť (Codexu|Claudovi)$/.test(two), 'two buttons under the answer', two);
    await shot(cdp, '14-dve-tlacidla', { width: 1280, height: 900 });
    await actionError('.imbtn', '/api/implement');
    await cdp.eval(`document.querySelector('.imbtn').click()`);
    await waitFor((s) => idle(s) && s.messages.some((m) => m.ctype === 'offer'));
    check(await cdp.eval(`!document.querySelector('.next .err')`), 'after an error the implementation continues without an error');
    await sleep(500);
    const direct = await cdp.eval(`({ offer: document.querySelector('.offer button')?.textContent.trim(), steps: [...document.querySelectorAll('.st')].map(s => (s.classList.contains('skip') ? '-' : s.classList.contains('done') ? '+' : '?') + s.textContent).join(','), cards: document.querySelectorAll('.card:not(.donecard)').length, buttons: document.querySelectorAll('.next').length })`);
    check(/^Skontrolovať (Codexom|Claudom)$/.test(direct.offer) && direct.steps === '+Návrh,-Posúdenie,-Diskusia,+Implementácia,-Review,-Opravy' && direct.cards === 0 && direct.buttons === 0, 'implement without a review, check offered', JSON.stringify(direct));
    await shot(cdp, '14-ponuka-kontroly', { width: 1280, height: 900 });
    // Done card: changes and commit.
    execFileSync('git', ['config', 'user.name', 't'], { cwd: PROJ });
    execFileSync('git', ['config', 'user.email', 't@t'], { cwd: PROJ });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: PROJ });
    const dc = await cdp.eval(`(() => { const c = [...document.querySelectorAll('.donecard')].pop(); return c ? { head: c.querySelector('.dh').textContent, btns: [...c.querySelectorAll('button')].map(b => b.textContent).join('|') } : null; })()`);
    check(dc && /^Hotovo\d+ súbor/.test(dc.head) && dc.btns === 'Zobraziť zmeny|Komitnúť…|Vrátiť zmeny', 'done: card with changes', JSON.stringify(dc));
    await shot(cdp, '15-hotovo', { width: 1280, height: 900 });
    await cdp.eval(`[...document.querySelectorAll('.donecard')].pop().querySelector('[data-a="show"]').click()`);
    await cdp.until(`!!document.querySelector('.dl')`);
    check(await cdp.eval(`!document.getElementById('files').hidden && !!document.querySelector('.tr.on') && document.querySelectorAll('.dl').length > 0`), 'Show changes opens the panel with a diff');
    await cdp.eval(`document.getElementById('filesClose').click()`);
    await cdp.eval(`[...document.querySelectorAll('.donecard')].pop().querySelector('[data-a="open"]').click()`);
    await sleep(300);
    const form = await cdp.eval(`(() => { const c = [...document.querySelectorAll('.donecard')].pop(); return { msg: c.querySelector('input').value, files: c.querySelectorAll('.flist > div').length, btns: [...c.querySelectorAll('button')].map(b => b.textContent).join('|') }; })()`);
    check(form.msg === 'Priama úloha' && form.files > 0 && form.btns === 'Komitnúť|Zrušiť', 'commit: file list and prefilled message', JSON.stringify(form));
    await shot(cdp, '15-komit', { width: 1280, height: 900 });
    await cdp.eval(`[...document.querySelectorAll('.donecard')].pop().querySelector('[data-a="commit"]').click()`);
    await cdp.until(`/Komitnuté [0-9a-f]{7}/.test([...document.querySelectorAll('.donecard')].pop().textContent)`, 15000);
    const after = await cdp.eval(`[...document.querySelectorAll('.donecard')].pop().textContent`);
    check(/Komitnuté [0-9a-f]{7}/.test(after) && execFileSync('git', ['log', '-1', '--format=%s'], { cwd: PROJ }).toString().trim() === 'Priama úloha', 'the commit was created', after);

    // Memory choice on the done card.
    check(await cdp.eval(`(() => { const c = [...document.querySelectorAll('.donecard')].pop(); const b = c.querySelector('.fresh input'); return !!b && b.checked; })()`), 'done: clean memory choice is on');
    // Notification when an agent finishes and the window is not in front of the user.
    await cdp.eval(`window.__n = []; window.Notification = class { constructor(t, o) { window.__n.push(t + ' | ' + o.body); } close() {} static permission = 'granted'; }; document.hasFocus = () => false;`);

    await cdp.eval(`document.querySelector('.offer button').click()`);
    await waitFor((s) => idle(s) && s.messages.some((m) => m.role === 'codeReviewer'));
    await sleep(500);
    await waitFor((s) => idle(s) && s.messages.some((m) => m.ctype === 'question'));
    await sleep(2200);
    const notes = await cdp.eval('window.__n');
    check(notes.length === 1 && notes[0].startsWith('DUO čaká na tvoje rozhodnutie | Priama'), 'notification only once, when DUO waits', JSON.stringify(notes));

    check(await cdp.eval(`!document.querySelector('.offer button') && [...document.querySelectorAll('.st')].map(s => s.classList.contains('skip') ? 1 : 0).join('') === '011000'`), 'after requesting the check the button disappears and check steps return');

    // Agent question, stop and resume, and revert of changes.
    const newTask = async (text) => {
      await cdp.eval(`document.getElementById('new').click()`);
      await sleep(500);
      await cdp.eval(`(() => { const t = document.getElementById('ta'); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event('input')); document.getElementById('send').click(); })()`);
      await sleep(500);
      await waitFor((s) => idle(s));
      await sleep(400);
    };
    ctrl({ scenario: 'ask' });
    await cdp.eval('window.confirm = () => true');
    const implFile = () => (fs.existsSync(path.join(PROJ, 'impl.txt')) ? fs.readFileSync(path.join(PROJ, 'impl.txt'), 'utf8') : null);
    const implBefore = implFile();
    await newTask('Úloha s otázkou');
    await cdp.eval(`document.querySelector('.imbtn').click()`);
    await waitFor((s) => idle(s) && s.messages.some((m) => m.ctype === 'blocked'));
    await sleep(500);
    const bl = await cdp.eval(`(() => { const c = [...document.querySelectorAll('.card')].pop(); return { text: c.querySelector('p').textContent, btns: [...c.querySelectorAll('.btns button')].map(b => b.textContent).join('|'), bar: document.getElementById('flowbar').textContent, resume: !!document.getElementById('resume') }; })()`);
    check(bl.text.includes('sa pýta') && bl.btns === 'CSV|JSON|Ukončiť postup' && bl.bar === '' && !bl.resume, 'agent question: card without the bar', JSON.stringify(bl));
    await shot(cdp, '17-otazka-programatora', { width: 1280, height: 900 });
    ctrl({ scenario: 'agree', delay: 900 });
    await cdp.eval(`[...document.querySelectorAll('.card')].pop().querySelector('button[data-v="0"]').click()`);
    await waitFor((s) => s.busy.cl || s.busy.cx);
    await sleep(300);
    await cdp.eval(`document.querySelector('.msg .stop').click()`);
    await waitFor((s) => idle(s) && s.wf.resumable);
    await sleep(500);
    check(await cdp.eval(`!!document.getElementById('resume') && !document.getElementById('resume').disabled && document.getElementById('flowbar').textContent.includes('Postup sa zastavil.')`), 'stopped workflow: Continue button');
    await shot(cdp, '18-pokracovat', { width: 1280, height: 900 });
    await shot(cdp, '18-pokracovat-mobil', { width: 390, height: 844 });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });
    ctrl({ scenario: 'agree' });
    await cdp.eval(`document.getElementById('resume').click()`);
    await waitFor((s) => idle(s) && s.wf.done);
    await sleep(700);
    check(await cdp.eval(`document.getElementById('flowbar').hidden`), 'the bar hides after continuing');
    check(await cdp.eval(`[...document.querySelectorAll('.donecard')].pop().textContent.includes('Kód neskontroloval druhý agent.')`), 'done: admits that nobody checked the code');
    // Code check and an open finding.
    ctrl({ scenario: 'unfixed' });
    await cdp.eval(`document.querySelector('.offer button').click()`);
    await waitFor((s) => idle(s) && s.messages.some((m) => m.ctype === 'question'));
    await sleep(500);
    await cdp.eval(`[...document.querySelectorAll('.card')].pop().querySelector('button[data-v="0"]').click()`);
    await waitFor((s) => idle(s) && s.wf.done);
    await sleep(700);
    const op = await cdp.eval(`(() => { const c = [...document.querySelectorAll('.donecard')].pop(); return { open: c.querySelector('.open')?.textContent, btns: [...c.querySelectorAll('button')].map(b => b.textContent).join('|') }; })()`);
    check(op.open && op.open.includes('F1') && op.open.includes('neopravené') && op.btns.includes('Vrátiť zmeny'), 'done: open findings', JSON.stringify(op));
    await shot(cdp, '19-otvorene-nalezy', { width: 1280, height: 900 });
    await shot(cdp, '19-otvorene-nalezy-mobil', { width: 390, height: 844 });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 2, mobile: false });
    await cdp.eval(`[...document.querySelectorAll('.donecard')].pop().querySelector('[data-a="undo"]').click()`);
    await sleep(1200);
    const un = await cdp.eval(`(() => { const c = [...document.querySelectorAll('.donecard')].pop(); return c.querySelector('.dh').textContent; })()`);
    check(un.includes('Zmeny vrátené') && implFile() === implBefore, 'Revert changes: the file is as before the task', un);
    // No buttons under an agent question.
    for (const [kind, count] of [['question', 0], ['answer', 0], ['proposal', 1]]) {
      ctrl({ scenario: 'agree', kind });
      await newTask('Druh odpovede ' + kind);
      const n = await cdp.eval(`document.querySelectorAll('.next').length`);
      check(n === count, `buttons under the answer: ${kind}`, String(n));
    }
    check(await cdp.eval(`!document.querySelector('.txt').textContent.includes('kind')`), 'the kind block is not shown');

    // A long project path does not cover the Project label.
    const long = path.join(TMP, 'projects', 'a-very-long-project-folder-name', 'an-even-longer-application-subfolder-name');
    fs.mkdirSync(long, { recursive: true });
    await req('POST', '/api/project', { path: long });
    await sleep(600);
    const head = await cdp.eval(`(() => { const s = document.getElementById('projLbl'), p = document.getElementById('path'); return { cut: p.scrollWidth > p.clientWidth, labelFits: s.getBoundingClientRect().width >= s.scrollWidth - 0.5, apart: s.getBoundingClientRect().right <= p.getBoundingClientRect().left + 0.5 }; })()`);
    check(head.cut && head.labelFits && head.apart, 'a long path does not cover the Project label', JSON.stringify(head));
    await shot(cdp, '20-dlha-cesta', { width: 1280, height: 900 });
    await req('POST', '/api/project', { path: PROJ });

    // A list with uneven indentation is shown completely.
    ctrl({ scenario: 'agree', say: '  - prvy\n- druhy\n- treti' });
    await cdp.eval(`document.getElementById('new').click()`);
    await sleep(500);
    await cdp.eval(`(() => { const t = document.getElementById('ta'); t.value = 'zoznam'; t.dispatchEvent(new Event('input')); document.getElementById('send').click(); })()`);
    await sleep(500);
    await waitFor((s) => idle(s));
    await sleep(400);
    const list = await cdp.eval(`[...[...document.querySelectorAll('.txt')].pop().querySelectorAll('li')].map(l => l.textContent).join(',')`);
    check(list === 'prvy,druhy,treti', 'an unevenly indented list is complete', list);

    check(cdp.problems.length === 0, 'no application console errors', cdp.problems.join(' | '));
  } finally {
    await new Promise((r) => { if (chrome.exitCode !== null) return r(); chrome.once('exit', r); chrome.kill(); });
    server.kill();
  }
  const ok = results.filter(Boolean).length;
  console.log(`\n${ok} of ${results.length} checks passed.${process.argv[2] ? ' Screenshots: ' + OUT : ''}`);
  process.exit(ok === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
