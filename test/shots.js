'use strict';
// README screenshots in the chosen language (stand-in CLIs, temporary folders).
// Run: node test/shots.js sk|en [folder]

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const LANG = process.argv[2] === 'en' ? 'en' : 'sk';
const OUT = path.resolve(process.argv[3] || path.join(__dirname, '..', 'docs'));
const ROOT = path.join(__dirname, '..');
const PORT = 4597;
const CDP_PORT = 9341;
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-shots-'));
// The temporary folder is always removed at the end (also on error).
process.on('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* stays in the temporary files */ } });
const PROJ = path.join(TMP, ...(LANG === 'en' ? ['projects', 'invoices-app'] : ['projekty', 'faktury-app']));
const CTRL = path.join(TMP, 'ctrl.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ctrl = (o) => fs.writeFileSync(CTRL, JSON.stringify(o));

fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(PROJ, { recursive: true });
fs.writeFileSync(path.join(PROJ, 'README.md'), '# app\n');
execFileSync('git', ['init', '-q'], { cwd: PROJ });
execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'], { cwd: PROJ });
execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: PROJ });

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
async function waitFor(fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const s = await state(); const v = fn(s); if (v) return v; await sleep(60); }
  throw new Error('timeout');
}
const idle = (s) => !s.busy.cl && !s.busy.cx;
const card = (s, t) => [...s.messages].reverse().find((m) => m.ctype === t);
const getJSON = (url) => new Promise((resolve, reject) => http.get(url, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } }); }).on('error', reject));

class CDP {
  constructor(url) {
    this.id = 0; this.wait = new Map();
    this.ws = new WebSocket(url);
    this.ready = new Promise((r) => { this.ws.onopen = r; });
    this.ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && this.wait.has(m.id)) { this.wait.get(m.id)(m.result); this.wait.delete(m.id); } };
  }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((r) => this.wait.set(id, r)); }
  eval(expr) { return this.send('Runtime.evaluate', { expression: expr, returnByValue: true }).then((r) => r.result.value); }
}

async function shot(cdp, name, { width, height, dark }) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: width < 600 });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await cdp.eval(`(document.documentElement.dataset.theme === 'dark') !== ${!!dark} && document.getElementById('thm').click()`);
  await sleep(500);
  await cdp.eval('document.getElementById("thread").scrollTop = 1e9');
  await sleep(300);
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(OUT, name + '.png'), Buffer.from(r.data, 'base64'));
  console.log('  ' + path.join(OUT, name + '.png'));
}

(async () => {
  ctrl({ scenario: 'agree', pretty: true });
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, HOME: TMP, DUO_HOME: path.join(TMP, 'home'), DUO_PORT: String(PORT), DUO_NO_OPEN: '1', DUO_BIN_DIR: path.join(__dirname, 'bin'), DUO_FAKE_CTRL: CTRL, CODEX_HOME: path.join(TMP, 'codex') },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise((resolve, reject) => { let o = ''; server.stdout.on('data', (d) => { o += d; if (/already running/.test(o)) reject(new Error('port ' + PORT + ' is in use')); else if (/running at/.test(o)) resolve(); }); });
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(TMP, 'chrome')}`, '--disable-component-update', '--disable-background-networking', '--disable-features=OptimizationGuideModelDownloading,OptimizationHints,OptimizationTargetPrediction', '--no-first-run', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
  try {
    await req('POST', '/api/project', { path: PROJ });
    await req('POST', '/api/lang', { lang: LANG });
    let pages;
    for (let i = 0; i < 50; i++) { try { pages = await getJSON(`http://127.0.0.1:${CDP_PORT}/json/list`); if (pages.some((p) => p.type === 'page')) break; } catch { /* wait */ } await sleep(200); }
    const cdp = new CDP(pages.find((p) => p.type === 'page').webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send('Page.enable');
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await sleep(1200);
    // README pictures show the app as with the real agents: hide the stand-in CLI warning.
    await cdp.eval(`document.head.insertAdjacentHTML('beforeend', '<style>#standin,.hp .tag{display:none!important}.hp.test{color:inherit!important;border-color:var(--line)!important;font-weight:inherit!important}</style>')`);

    await req('POST', '/api/message', { text: LANG === 'en' ? 'I want to add an invoice export to CSV with a date filter.' : 'Chcem pridať export faktúr do CSV s filtrom podľa dátumu.', to: ['cl'] });
    await waitFor((s) => idle(s) && s.messages.some((m) => m.kind === 'agent' && m.status === 'done'));
    ctrl({ scenario: 'stuck', pretty: true });
    const author = (await state()).messages.find((m) => m.kind === 'agent');
    await req('POST', '/api/review', { id: author.id });
    await waitFor((s) => idle(s) && card(s, 'summary'));
    // The choices are made in the page; the implementer button sends them.
    const own = LANG === 'en' ? 'Default ; with BOM, optional comma.' : 'Predvolene ; s BOM, voliteľne čiarka.';
    await cdp.eval(`(() => { const c = [...document.querySelectorAll('.card')].pop(); c.querySelector('.btns[data-row="P1"] button[data-v="cx"]').click(); const i = c.querySelector('input[name="r-P2"]'); i.value = ${JSON.stringify(own)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await sleep(400);
    await shot(cdp, `${LANG}-decision-desktop-light`, { width: 1280, height: 900 });

    ctrl({ scenario: 'agree', pretty: true });
    await cdp.eval(`[...document.querySelectorAll('.card')].pop().querySelector('.btns[data-impl] button[data-v="cl"]').click()`);
    const q = await waitFor((s) => idle(s) && card(s, 'question'));
    await sleep(400);
    await shot(cdp, `${LANG}-question-desktop-dark`, { width: 1280, height: 900, dark: true });

    await req('POST', '/api/decision', { id: q.id, value: '0' });
    await waitFor((s) => idle(s) && s.wf.done);
    await sleep(400);
    await shot(cdp, `${LANG}-done-mobile-light`, { width: 390, height: 844 });
  } finally {
    await new Promise((r) => { if (chrome.exitCode !== null) return r(); chrome.once('exit', r); chrome.kill(); });
    server.kill();
  }
})().catch((e) => { console.error(e); process.exit(1); });
