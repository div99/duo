'use strict';
// DUO – one chat for Claude Code CLI and Codex CLI.
// Only the Node.js standard library (18+).

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const { childEnv, cliCommand, execGit, browserCommand, terminalCommand, pickerCommand, killTree, isInside, replaceFile } = require('./platform');

const PORT = Number(process.env.DUO_PORT) || 4545;
const HOST = '127.0.0.1';
// History is stored in the application folder (data/), not in the home folder.
const DUO_HOME = process.env.DUO_HOME || path.join(__dirname, 'data');
// state.json holds only the open chat and the language; every chat has its own file in chats/.
const STATE_FILE = path.join(DUO_HOME, 'state.json');
const CHATS_DIR = path.join(DUO_HOME, 'chats');
const CHAT_ID = /^[a-f0-9]{16}$/;
// Images pasted into messages (Cmd+V / Ctrl+V). They are deleted together with the chat.
const UPLOAD_DIR = path.join(DUO_HOME, 'uploads');
const IMG_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const IMG_NAME = /^[a-f0-9]{24}\.(png|jpg|gif|webp)$/;
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const imagePath = (id) => path.join(UPLOAD_DIR, id);
const PUB = path.join(__dirname, 'public');
const ICON_DIR = path.join(PUB, 'icons');
const MAX_ROUNDS = 3;
// DUO warns after an agent has been silent for this long.
const IDLE_MS = Number(process.env.DUO_IDLE_MS) || 10 * 60 * 1000;
// Backups for reverting changes: files that had uncommitted changes before the agent touched them.
const UNDO_DIR = path.join(DUO_HOME, 'undo');
const MAX_UNDO_BYTES = 50e6;
const MAX_UNDO_FILES = 5000;
const MAX_UNDO_KEPT = 20;

const NAME = { cl: 'Claude', cx: 'Codex' };
const BIN = { cl: 'claude', cx: 'codex' };
const AGENTS = ['cl', 'cx'];
const other = (a) => (a === 'cl' ? 'cx' : 'cl');

const ICON_SOURCES = {
  claude: 'https://cdn.simpleicons.org/claude/ffffff',
  codex: 'https://cdn.jsdelivr.net/npm/simple-icons@v11/icons/openai.svg',
};

// Tools for Claude. Only the implementing agent may edit files.
const CL_READ_TOOLS = ['Read', 'Grep', 'Glob', 'LS', 'Bash(git diff:*)', 'Bash(git status:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git ls-files:*)', 'Bash(ls:*)'];
const CL_WRITE_TOOLS = [...CL_READ_TOOLS, 'Edit', 'MultiEdit', 'Write', 'Bash(npm test:*)', 'Bash(npm run:*)', 'Bash(node --test:*)', 'Bash(mkdir:*)'];
const CL_DENY_WHEN_READONLY = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash(git *--output*)'];

// ---------------------------------------------------------------------------
// Display paths using the user's home directory on either platform.

const tilde = (p) => {
  const h = os.homedir();
  return p === h ? '~' : p.startsWith(h + path.sep) ? '~' + p.slice(h.length) : p;
};
const untilde = (p) => (p === '~' ? os.homedir() : p.startsWith('~/') || (process.platform === 'win32' && p.startsWith('~\\')) ? path.join(os.homedir(), p.slice(2)) : p);

// ---------------------------------------------------------------------------
// State

const emptyChat = (project) => ({ id: crypto.randomBytes(8).toString('hex'), project, sessions: { cl: null, cx: null }, codexTotal: null, messages: [], wf: null, updated: 0 });

// state = language, message counter and the open chat.
// fresh: after a task is done, agents start the next message with a clean memory.
let state = { seq: 0, lang: 'sk', fresh: true, ...emptyChat(os.homedir()) };
const LANGS = ['sk', 'en'];
const lang = () => (state.lang === 'en' ? 'en' : 'sk');

// Saved chats listed in the history (id → description).
const chats = new Map();
const chatPath = (id) => path.join(CHATS_DIR, id + '.json');
const chatData = (c) => ({ id: c.id, project: c.project, sessions: c.sessions, codexTotal: c.codexTotal, messages: c.messages, wf: c.wf, updated: c.updated });
function chatMeta(c) {
  const first = c.messages.find((m) => m.kind === 'user');
  return {
    id: c.id,
    title: String((first && first.text) || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    project: c.project,
    updated: c.updated,
    waiting: !!(c.wf && c.wf.waiting),
    images: c.messages.flatMap((m) => m.images || []),
  };
}
function chatList() {
  const all = new Map(chats);
  // The open chat may be newer than its saved file.
  if (state.messages.length) all.set(state.id, chatMeta(state));
  return [...all.values()]
    .sort((a, b) => b.updated - a.updated)
    .map(({ images, ...m }) => ({ ...m, name: path.basename(m.project) || m.project, projectLabel: tilde(m.project) }));
}

// Processes are no longer running after a server restart.
function normalizeChat(c) {
  for (const m of c.messages) {
    if (m.kind === 'agent' && m.status === 'running') m.status = 'stopped';
    if (m.idle) m.idle = 0;
  }
  if (c.wf && !c.wf.waiting && c.wf.step !== 'done') c.wf.halted = true;
  const last = c.messages[c.messages.length - 1];
  return {
    id: c.id,
    project: typeof c.project === 'string' ? c.project : os.homedir(),
    sessions: { cl: null, cx: null, ...c.sessions },
    codexTotal: c.codexTotal || null,
    messages: c.messages,
    wf: c.wf || null,
    updated: c.updated || (last && last.ts) || 0,
  };
}
function readChat(id) {
  try {
    const c = JSON.parse(fs.readFileSync(chatPath(id), 'utf8'));
    return c && c.id === id && Array.isArray(c.messages) ? normalizeChat(c) : null;
  } catch { return null; }
}
// A message number must be unique across all chats.
const maxSeq = (messages) => messages.reduce((n, m) => Math.max(n, parseInt(String(m.id).slice(1), 36) || 0), 0);

function loadState() {
  let files = [];
  try { files = fs.readdirSync(CHATS_DIR); } catch { /* no chats yet */ }
  for (const f of files) {
    const id = f.replace(/\.json$/, '');
    const c = f.endsWith('.json') && CHAT_ID.test(id) ? readChat(id) : null;
    if (!c) continue;
    chats.set(id, chatMeta(c));
    state.seq = Math.max(state.seq, maxSeq(c.messages));
  }
  let s = null;
  try { s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { /* new state */ }
  if (!s) return;
  state.seq = Math.max(state.seq, s.seq || 0);
  if (LANGS.includes(s.lang)) state.lang = s.lang;
  if (typeof s.fresh === 'boolean') state.fresh = s.fresh;
  if (typeof s.project === 'string') state.project = s.project;
  if (Array.isArray(s.messages)) {
    // Old format: a single chat directly in state.json. It is moved into the history.
    Object.assign(state, normalizeChat({ ...s, id: state.id, updated: 0 }));
  } else if (CHAT_ID.test(s.current)) {
    const c = readChat(s.current);
    if (c) Object.assign(state, c);
    // A damaged chat file must not be overwritten – a new id is kept.
    else if (!fs.existsSync(chatPath(s.current))) state.id = s.current;
  }
  saveNow();
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  replaceFile(tmp, file);
}
let saveTimer = null;
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  try {
    // An empty chat is not saved. The chat is written before state.json.
    if (state.messages.length) {
      writeJson(chatPath(state.id), chatData(state));
      const meta = chatMeta(state);
      const changed = JSON.stringify(chats.get(state.id)) !== JSON.stringify(meta);
      chats.set(state.id, meta);
      if (changed) emitChats();
    }
    writeJson(STATE_FILE, { v: 2, seq: state.seq, lang: state.lang, fresh: state.fresh, current: state.id, project: state.project });
  } catch (e) { process.stderr.write('DUO: could not save the state: ' + e.message + '\n'); }
}
function save() { if (!saveTimer) saveTimer = setTimeout(saveNow, 200); }

// ---------------------------------------------------------------------------
// Server-Sent Events

const clients = new Set();
function emit(ev) {
  const data = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of clients) res.write(data);
}

const STEP_INDEX = { proposal: 0, review: 1, discussion: 2, decision: 3, implement: 3, codereview: 4, triage: 5, fix: 5, recheck: 5, done: 6 };
function wfView() {
  const w = state.wf;
  // Steps appear only once a review starts. The first message alone is an ordinary conversation.
  if (!w || w.step === 'proposal') return { active: false, step: -1 };
  // Direct implementation has no review; the code check runs only on request.
  const skip = w.direct ? [1, 2, ...(w.checked ? [] : [4, 5])] : [];
  const done = w.step === 'done';
  // resumable: a stopped workflow can be finished.
  const resumable = !done && !!w.halted && !w.waiting;
  return { active: true, step: STEP_INDEX[w.step] ?? -1, done, halted: !!w.halted, skip, resumable };
}
function emitWf() { emit({ t: 'wf', wf: wfView() }); save(); }
function emitChats() { emit({ t: 'chats', chat: state.id, chats: chatList() }); }

const running = { cl: null, cx: null };
const busyView = () => ({ cl: !!running.cl, cx: !!running.cx });
const anyBusy = () => AGENTS.some((a) => running[a]);
function emitBusy() { emit({ t: 'busy', busy: busyView() }); }

function icons() {
  const r = {};
  for (const [k, a] of [['claude', 'cl'], ['codex', 'cx']]) {
    r[a] = fs.existsSync(path.join(ICON_DIR, k + '.svg')) ? `/icons/${k}.svg` : null;
  }
  return r;
}

function snapshot() {
  return {
    t: 'state',
    project: state.project,
    projectLabel: tilde(state.project),
    lang: state.lang,
    chat: state.id,
    chats: chatList(),
    messages: state.messages,
    wf: wfView(),
    busy: busyView(),
    icons: icons(),
  };
}

// ---------------------------------------------------------------------------
// Chat messages

const newId = () => 'm' + (++state.seq).toString(36);

function push(m) {
  m.id = newId();
  m.ts = Date.now();
  state.updated = m.ts;
  state.messages.push(m);
  emit({ t: 'msg', m });
  save();
  return m;
}
// A message of another (already closed) chat is not sent to the open one.
function upd(m) { if (!state.messages.includes(m)) return; emit({ t: 'msg', m }); save(); }
// System message: key and parameters; the interface builds the text in the chosen language.
function sys(key, params = {}) { return push({ kind: 'sys', key, params }); }
const findMsg = (id) => state.messages.find((m) => m.id === id);

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// duo blocks

const FMT = {
  points: '```duo\n{"verdict":"agree|disagree","points":[{"id":"P1","title":"...","status":"agree|disagree","position":"...","reason":"..."}]}\n```',
  findings: '```duo\n{"findings":[{"id":"F1","severity":"high|medium|low","file":"...","line":0,"title":"...","text":"..."}]}\n```',
  triage: '```duo\n{"triage":[{"id":"F1","decision":"fix|ask|skip","reason":"...","question":"...","options":["...","..."]}]}\n```',
  status: '```duo\n{"status":"done|question","question":"...","options":["...","..."]}\n```',
  reply: '```duo\n{"kind":"proposal|question|answer|discussion"}\n```',
};

function stripDuo(text) {
  return String(text || '')
    .replace(/```duo[^\n]*\n[\s\S]*?```/g, '')
    .replace(/```duo[\s\S]*$/, '')
    .trim();
}

const str = (v) => (v == null ? '' : String(v)).trim();
// A point or finding id goes from the agent to the interface, so its form is restricted.
const itemId = (v) => (/^[A-Za-z0-9_-]{1,16}$/.test(str(v)) ? str(v) : '');

function parseDuo(text, kind) {
  const src = String(text || '');
  let body = null;
  const re = /```duo[^\n]*\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(src))) body = m[1];
  if (body == null) return null;
  let o;
  try { o = JSON.parse(body.trim()); } catch { return null; }
  if (!o || typeof o !== 'object') return null;

  if (kind === 'points') {
    if (!Array.isArray(o.points)) return null;
    const points = [];
    for (const p of o.points) {
      if (!p || typeof p !== 'object' || !itemId(p.id)) return null;
      const st = str(p.status).toLowerCase();
      if (st !== 'agree' && st !== 'disagree') return null;
      points.push({ id: str(p.id), title: str(p.title), status: st, position: str(p.position), reason: str(p.reason).slice(0, 500) });
    }
    const verdict = str(o.verdict).toLowerCase() === 'agree' ? 'agree' : 'disagree';
    return { verdict, points };
  }
  if (kind === 'findings') {
    if (!Array.isArray(o.findings)) return null;
    const findings = [];
    for (const f of o.findings) {
      if (!f || typeof f !== 'object' || !itemId(f.id)) return null;
      let sev = str(f.severity).toLowerCase();
      if (!['high', 'medium', 'low'].includes(sev)) sev = 'medium';
      findings.push({ id: str(f.id), severity: sev, file: str(f.file), line: Number(f.line) || 0, title: str(f.title), text: str(f.text) });
    }
    return { findings };
  }
  if (kind === 'triage') {
    if (!Array.isArray(o.triage)) return null;
    const triage = [];
    for (const t of o.triage) {
      if (!t || typeof t !== 'object' || !itemId(t.id)) return null;
      const d = str(t.decision).toLowerCase();
      if (!['fix', 'ask', 'skip'].includes(d)) return null;
      const options = Array.isArray(t.options) ? t.options.map(str).filter(Boolean).slice(0, 4) : [];
      triage.push({ id: str(t.id), decision: d, reason: str(t.reason), question: str(t.question), options });
    }
    return { triage };
  }
  if (kind === 'reply') {
    const k = str(o.kind).toLowerCase();
    return ['proposal', 'question', 'answer', 'discussion'].includes(k) ? { kind: k } : null;
  }
  if (kind === 'status') {
    const status = str(o.status).toLowerCase();
    if (status !== 'done' && status !== 'question') return null;
    const question = str(o.question).slice(0, 2000);
    if (status === 'question' && !question) return null;
    const options = Array.isArray(o.options) ? o.options.map(str).filter(Boolean).slice(0, 4) : [];
    return { status, question, options };
  }
  return null;
}


function pointItems(points, titles = {}) {
  return points.map((p) => ({ id: p.id, title: titles[p.id] || p.title || p.id, text: p.position, chip: p.status === 'agree' ? 'ok' : 'no' }));
}
function findingItems(findings) {
  return findings.map((f) => {
    const loc = f.file ? f.file + (f.line ? ':' + f.line : '') : '';
    const title = f.title || f.text;
    const detail = f.title ? f.text : '';
    return { id: f.id, title, text: [loc, detail].filter(Boolean).join(' – '), chip: 'sev:' + f.severity };
  });
}
function triageItems(triage) {
  return triage.map((t) => ({ id: t.id, title: '', titleKey: 'tri:' + t.decision, text: t.reason || t.question, chip: 'tri:' + t.decision }));
}

// ---------------------------------------------------------------------------
// Prompt templates (Slovak and English; the agent answers in the language of the app)

const quote = (t) => `"""\n${String(t || '').trim()}\n"""`;
const blockRule = (kind) =>
  `Odpoveď ukonči presne jedným blokom typu duo s platným JSON v tomto formáte:\n\n${FMT[kind]}\n\nBlok daj úplne na koniec odpovede. Za blok nič nepíš.`;
const blockRuleEn = (kind) =>
  `End your answer with exactly one block of type duo with valid JSON in this format:\n\n${FMT[kind]}\n\nPut the block at the very end of the answer. Write nothing after it.`;

// State of the agent's work: without it, its question would be lost.
const statusRule = (en) => (en
  ? `"status" is "done" when the work is finished. Use "question" when you cannot finish without the user's answer, even if you already changed something; then put the question into "question" and optionally 2 to 3 answers into "options".\n${blockRuleEn('status')}`
  : `"status" je "done", ak je práca hotová. "question" použi, ak ju bez odpovede používateľa nevieš dokončiť, aj keď si už niečo zmenil; vtedy daj otázku do "question" a prípadne 2 až 3 odpovede do "options".\n${blockRule('status')}`);

// Result of a point for the implementer: agreement from the discussion or the user's decision.
function pointResult(p, w, en) {
  const d = p.userDecision;
  if (d && d.by === 'own') return en ? `user's decision: ${d.text}` : `rozhodnutie používateľa: ${d.text}`;
  if (d) {
    // The reason is why the user chose this side, so the implementer gets it too.
    const why = (p.why || {})[d.by];
    return en ? `user's decision – as agent ${NAME[d.by]} proposed: ${p.pos[d.by] || ''}${why ? ` (reason: ${why})` : ''}` : `rozhodnutie používateľa – podľa agenta ${NAME[d.by]}: ${p.pos[d.by] || ''}${why ? ` (dôvod: ${why})` : ''}`;
  }
  return p.final || p.pos[w.reviewer] || '';
}

// Blocks shared by review, implementation and code review. The author has older messages in its own conversation.
function taskBlock(w, en) {
  if (!w.task || !w.task.length) return '';
  const head = en ? `The user's request – messages from the user to ${NAME[w.author]}, oldest first:` : `Zadanie používateľa – správy agentovi ${NAME[w.author]}, od najstaršej:`;
  const imgs = w.images && w.images.length ? (en ? '\nThe request comes with attached images.' : '\nK zadaniu patria priložené obrázky.') : '';
  return `\n${head}\n${quote(w.task.join('\n\n---\n\n'))}${imgs}\n`;
}
function earlierBlock(w, en) {
  if (!w.earlier || !w.earlier.length) return '';
  const head = en ? `Earlier answers of ${NAME[w.author]} on the same matter, oldest first (the proposal above takes priority):` : `Staršie odpovede agenta ${NAME[w.author]} k tej istej veci, od najstaršej (návrh vyššie má prednosť):`;
  return `\n${head}\n${quote(w.earlier.join('\n\n---\n\n'))}\n`;
}
function resultBlock(w, en) {
  let out = '';
  if (w.points.length) {
    const lines = w.points.map((p) => (en ? `- ${p.id} "${p.title}": ${pointResult(p, w, true)}` : `- ${p.id} „${p.title}“: ${pointResult(p, w, false)}`));
    const head = en ? 'Result of the review, discussion and the user\'s decisions (takes priority over the proposal):' : 'Výsledok posúdenia, diskusie a rozhodnutí používateľa (má prednosť pred návrhom):';
    out += `\n${head}\n${lines.join('\n')}\n`;
  }
  return out + notesBlock(w, en);
}
function notesBlock(w, en) {
  let out = '';
  if (w.notes && w.notes.length) {
    const head = en ? 'The user\'s notes and replies (they take priority over everything above):' : 'Poznámky a odpovede používateľa (majú prednosť pred všetkým vyššie):';
    out += `\n${head}\n${quote(w.notes.join('\n\n---\n\n'))}\n`;
  }
  if (w.said && w.said.length) {
    const head = en ? 'Messages the user wrote during this task, oldest first. Follow any instruction about the task in them – it takes priority over the proposal. Questions and small talk are not instructions:' : 'Správy, ktoré používateľ napísal počas tejto úlohy, od najstaršej. Ak je v nich pokyn k úlohe, dodrž ho – má prednosť pred návrhom. Otázky a bežný rozhovor nie sú pokyny:';
    out += `\n${head}\n${quote(newestTexts(w.said, 6000).join('\n\n---\n\n'))}\n`;
  }
  return out;
}
// What the agent wrote after its work; the reviewer should verify it, not take it over.
function reportBlock(text, en) {
  if (!text) return '';
  const head = en ? 'The final message of the implementer (their claim – verify it in the code):' : 'Záverečná správa agenta, ktorý úlohu robil (je to jeho tvrdenie – over ho v kóde):';
  const ask = en ? 'If it says that tests failed or that something was left unfinished, report it as a finding.' : 'Ak v nej píše, že testy zlyhali alebo že niečo nedokončil, uveď to ako nález.';
  return `\n${head}\n${quote(text.length > 4000 ? '… ' + text.slice(-4000) : text)}\n${ask}\n`;
}
const findingLine = (f) => `- ${f.id} [${f.severity}] ${f.file ? f.file + (f.line ? ':' + f.line : '') + ' – ' : ''}${f.title ? f.title + ': ' : ''}${f.text}`;
// List of files changed by the fixes.
function fixedBlock(w, en) {
  if (!w.fixed || !w.fixed.length) return en ? 'Run git status and git diff in the project folder, if it is in git; otherwise read the files named in the findings.' : 'Ak je projekt v gite, spusti git status a git diff; inak prečítaj súbory uvedené v nálezoch.';
  const list = w.fixed.slice(0, 60).map((f) => `- ${f.path}${f.removed ? (en ? ' (removed or reverted)' : ' (zmazaný alebo vrátený)') : f.isNew ? (en ? ' (new file)' : ' (nový súbor)') : ''}`).join('\n');
  return en ? `The fixes changed these files:\n${list}\nUse git diff -- <file> and read new files in full.` : `Opravy zmenili tieto súbory:\n${list}\nPouži git diff -- <súbor> a nové súbory prečítaj celé.`;
}
// Findings the fixes were meant to resolve (including the user's answers).
function fixTargets(w, en) {
  return w.triage.filter((t) => t.decision === 'fix' || t.decision === 'ask').map((t) => {
    const f = w.findings.find((x) => x.id === t.id);
    const answer = t.decision === 'ask' ? (en ? ` – user's answer: ${t.answer || '(no answer)'}` : ` – odpoveď používateľa: ${t.answer || '(bez odpovede)'}`) : '';
    return (f ? findingLine(f) : `- ${t.id}: ${t.reason}`) + answer;
  }).join('\n');
}
// w.changed: files changed by the implementer, [] if no change was detected, null outside git.
function changesBlock(w, en) {
  // After a commit git diff is empty, so the commit itself is checked.
  if (w.commit) {
    const list = w.commit.files.map((f) => `- ${f}`).join('\n');
    return en
      ? `The changes are already committed in ${w.commit.sha}. Files:\n${list}\nCheck them with git show ${w.commit.sha}. The commit may also contain older changes of the user – review only what belongs to the request.`
      : `Zmeny sú už komitnuté v ${w.commit.sha}. Súbory:\n${list}\nSkontroluj ich cez git show ${w.commit.sha}. Komit môže obsahovať aj staršie zmeny používateľa – posúď iba to, čo patrí k zadaniu.`;
  }
  if (!w.changed) return en ? 'Check the files that the proposal concerns.' : 'Skontroluj súbory, ktorých sa návrh týka.';
  if (!w.changed.length) return en ? 'Run git status and git diff in the project folder and check the changes.' : 'Spusti v priečinku projektu príkazy git status a git diff a skontroluj zmeny.';
  const note = (f) => {
    const n = [];
    if (f.removed) n.push(en ? 'removed or reverted' : 'zmazaný alebo vrátený');
    else if (f.isNew) n.push(en ? 'new file' : 'nový súbor');
    if (f.pre) n.push(en ? 'had uncommitted changes before' : 'mal nekomitnuté zmeny už predtým');
    return n.length ? ` (${n.join(', ')})` : '';
  };
  const list = w.changed.slice(0, 60).map((f) => `- ${f.path}${note(f)}`).join('\n');
  return en
    ? `The implementer changed these files:\n${list}\nCheck only these changes: use git diff -- <file> and read new files in full. Do not review other uncommitted changes in the project.`
    : `Implementujúci zmenil tieto súbory:\n${list}\nSkontroluj iba tieto zmeny: použi git diff -- <súbor> a nové súbory prečítaj celé. Ostatné nekomitnuté zmeny v projekte neposudzuj.`;
}

const PROMPTS_SK = {
  author: ({ text, me, dual }) =>
    `Používateľ ti píše cez aplikáciu DUO:
${quote(text)}
${dual ? `\nRovnakú správu dostal aj druhý agent (${NAME[other(me)]}). Pracujte nezávisle, jeho odpoveď nevidíš.\n` : ''}
Ak je to otázka alebo bežný rozhovor, odpovedz priamo a stručne. Nevymýšľaj úlohu pre projekt.
Ak je to úloha pre projekt v aktuálnom priečinku, preskúmaj projekt a napíš stručný a konkrétny návrh riešenia v Markdowne: čo sa zmení, v ktorých súboroch a ako sa to otestuje. Nepíš celý kód. Používateľ môže tvoj návrh dať posúdiť druhému agentovi (${NAME[other(me)]}).
Teraz iba čítaj, nič nemeň. Ak v tejto konverzácii už máš predchádzajúci návrh, uprav ho podľa novej správy.
Nepíš svoju rolu ani nadpis typu „Návrh“. Píš po slovensky.

Na úplný koniec odpovede pridaj blok:
${FMT.reply}
"proposal" = návrh riešenia, ktorý sa dá hneď zrealizovať. "question" = kým sa do toho pustíš, potrebuješ odpoveď používateľa. "answer" = bežná odpoveď alebo rozhovor. "discussion" = otázka na názor, porovnanie alebo rozhodnutie, kde používateľ nechce meniť súbory; v odpovedi zaujmi jasné stanovisko, ktoré môže druhý agent posúdiť.`,

  review: ({ w, dual }) =>
    `Si v aplikácii DUO v roli POSUDZOVATEĽ. Agent ${NAME[w.author]} napísal tento návrh:
${quote(w.proposal)}
${earlierBlock(w, false)}${taskBlock(w, false)}${notesBlock(w, false)}${dual ? `\nK tej istej úlohe si predtým napísal aj vlastný návrh (máš ho v tejto konverzácii). Ak je tvoje riešenie v niečom lepšie, uveď to ako bod so statusom "disagree".\n` : ''}
Posúď, či návrh spĺňa zadanie, a over ho v kóde projektu. Iba čítaj, nič nemeň. Buď stručný a konkrétny.
${w.discuss ? "Je to diskusia o názore alebo rozhodnutí, nie návrh zmeny kódu. Posudzuj, či je stanovisko vecne správne a dobre odôvodnené. Nič sa nebude implementovať." : "Je to iba návrh a zmeny sa urobia až v ďalšom kroku. To, že ešte nie sú urobené, nie je chyba a neuvádzaj to ako bod."}
Rozdeľ posudok na body P1, P2, … Každý bod má krátky názov ("title").
Pre každý bod daj "status": "agree", ak s danou časťou návrhu súhlasíš, alebo "disagree", ak ju spochybňuješ.
Do "position" napíš krátke vysvetlenie. Pri nesúhlase napíš do "position" svoje riešenie a do "reason" jednu vetu, prečo: dôkaz z kódu alebo zo zadania (kedy by návrh zlyhal).
Nesúhlas iba s tým, čo má dopad. Štýl a drobnosti nie sú dôvod na nesúhlas.
Píš krátko: "position" sú najviac 2 vety, "reason" jedna. Neopakuj text návrhu. Okrem bloku nepíš nič.
"verdict" je "agree" iba vtedy, keď žiadny bod nemá status "disagree".
Píš po slovensky.

${blockRule('points')}`,

  discuss: ({ w, me, round, points }) => {
    const o = NAME[other(me)];
    return `Si v aplikácii DUO v roli DISKUSIA. Kolo ${round} z ${MAX_ROUNDS}.
Diskutujeme iba o týchto sporných bodoch. Celý návrh znova neriešime.
${notesBlock(w, false)}
${points.map((p) => `- ${p.id} „${p.title}“ – stanovisko agenta ${o}: ${p.pos || '(bez stanoviska)'}${p.why ? ` (dôvod: ${p.why})` : ''}`).join('\n')}

Ku každému bodu odpovedz raz.
- "status": "agree" znamená, že prijímaš stanovisko agenta ${o}. Bod sa tým uzavrie.
- "status": "disagree" znamená, že trváš na inom riešení. Do "position" napíš svoje riešenie a do "reason" jednu vetu, prečo.
Súhlas daj iba vtedy, keď ťa presvedčil argument, nie preto, aby sa diskusia skončila. Pri nesúhlase uveď konkrétny dôvod z kódu (súbor a čo sa v ňom pokazí).
Rozumný kompromis je v poriadku, ak ho vieš zdôvodniť. Iba čítaj, nič nemeň.
Píš krátko: "position" sú najviac 2 vety, "reason" jedna. Neopakuj text druhého agenta. Okrem bloku nepíš nič.
Do bloku daj iba body ${points.map((p) => p.id).join(', ')}. Píš po slovensky.

${blockRule('points')}`;
  },

  implement: ({ w, retry }) =>
    `Si v aplikácii DUO v roli IMPLEMENTUJÚCI. Teraz máš povolenie upravovať súbory v priečinku projektu.
${retry ? '\nTento krok už raz bežal a nedokončil sa. Časť zmien už môže byť v súboroch – skontroluj ich a prácu dokonči.\n' : ''}${taskBlock(w, false)}
Dohodnutý návrh (autor: ${NAME[w.author]}):
${quote(w.proposal)}
${resultBlock(w, false)}
Implementuj dohodnutý návrh. Nerob nič navyše.
Ak bez odpovede používateľa nevieš prácu dokončiť, nehádaj: opýtaj sa. Ak sa to dá, ešte nič nemeň.
Ak projekt má testy, spusti ich.
Na konci napíš krátko, čo si zmenil, a výsledok testov. Píš po slovensky.

${statusRule(false)}`,

  codereview: ({ w }) =>
    `Si v aplikácii DUO v roli CODE REVIEWER. Agent ${NAME[w.implementer]} práve implementoval tento dohodnutý návrh:
${quote(w.proposal)}
${taskBlock(w, false)}${resultBlock(w, false)}
${changesBlock(w, false)}
${reportBlock(w.report, false)}Hľadaj chyby, chýbajúce prípady a rozpory so zadaním a s dohodou. Iba čítaj, nič nemeň. Buď stručný a konkrétny.
Každý nález je jedna položka F1, F2, … s krátkym názvom ("title") a vysvetlením ("text").
Pri každom náleze uveď dôkaz: súbor, riadok a kedy to zlyhá. Štýl a drobnosti bez dopadu nie sú nálezy. Čo nevieš doložiť, neuvádzaj.
Ak nemáš žiadny nález, daj prázdny zoznam "findings". To je v poriadku. Píš po slovensky.

${blockRule('findings')}`,

  triage: ({ w }) =>
    `Si v aplikácii DUO v roli IMPLEMENTUJÚCI. Agent ${NAME[other(w.implementer)]} posúdil tvoje zmeny a našiel toto:

${w.findings.map(findingLine).join('\n')}
${notesBlock(w, false)}
Posúď každý nález. Zatiaľ nič nemeň.
- "fix": nález je relevantný a opravíš ho.
- "ask": nález je v rozpore s dohodnutým návrhom alebo nie je jasný. Do "question" napíš otázku pre používateľa a do "options" 2 až 3 krátke možnosti odpovede.
  Ak viac nálezov čaká na to isté rozhodnutie, použi pri nich presne rovnaký text "question" aj rovnaké "options".
- "skip": nález nie je relevantný. Do "reason" napíš prečo.
Buď stručný. Píš po slovensky.

${blockRule('triage')}`,

  fix: ({ w, retry }) => {
    const byId = Object.fromEntries(w.findings.map((f) => [f.id, f]));
    const fixes = w.triage.filter((t) => t.decision === 'fix').map((t) => `- ${t.id}: ${byId[t.id] ? (byId[t.id].title ? byId[t.id].title + ' – ' : '') + byId[t.id].text : t.reason}`);
    const answers = w.triage.filter((t) => t.decision === 'ask').map((t) => `- ${t.id}: otázka „${t.question || t.reason}“ – odpoveď používateľa: ${t.answer || '(bez odpovede)'}`);
    return `Celú odpoveď píš po slovensky, aj priebežné vety.
Si v aplikácii DUO v roli IMPLEMENTUJÚCI. Teraz máš povolenie upravovať súbory v priečinku projektu.
${retry ? '\nTento krok už raz bežal a nedokončil sa. Časť opráv už môže byť v súboroch – skontroluj ich a dokonči.\n' : ''}${fixes.length ? `\nOprav tieto nálezy:\n${fixes.join('\n')}\n` : ''}${answers.length ? `\nPoužívateľ odpovedal na tvoje otázky. Postupuj podľa odpovedí:\n${answers.join('\n')}\n` : ''}
${notesBlock(w, false)}Nálezy, ktoré si preskočil, neopravuj. Nerob nič navyše.
Ak bez odpovede používateľa nevieš prácu dokončiť, nehádaj: opýtaj sa.
Ak projekt má testy, spusti ich.
Na konci napíš krátko, čo si zmenil, a výsledok testov. Píš po slovensky.

${statusRule(false)}`;
  },

  recheck: ({ w }) =>
    `Si v aplikácii DUO v roli KONTROLA OPRÁV. Agent ${NAME[w.implementer]} práve opravoval nálezy z kontroly kódu.

Nálezy, ktoré mal vyriešiť:
${fixTargets(w, false)}
${notesBlock(w, false)}
${fixedBlock(w, false)}
${reportBlock(w.fixReport, false)}Over iba dve veci: či sú tieto nálezy vyriešené a či opravy nepriniesli novú chybu. Iné veci neposudzuj. Iba čítaj, nič nemeň.
Do "findings" daj iba nevyriešené nálezy (s pôvodným id) a nové chyby (id N1, N2, …), pri každom s dôkazom. Ak je všetko v poriadku, daj prázdny zoznam. Píš po slovensky.

${blockRule('findings')}`,

  repair: (kind) =>
    `Tvoja posledná odpoveď nemala platný blok duo. Pošli znova iba blok typu duo s platným JSON v tomto formáte, bez ďalšieho textu:\n\n${FMT[kind]}`,

  free: ({ text }) =>
    `Používateľ ti píše cez aplikáciu DUO počas rozbehnutej úlohy. Teraz máš iba právo čítať súbory. Odpovedz stručne a po slovensky.\nAk je to pokyn k úlohe, iba ho krátko potvrď – dostane ho agent, ktorý bude na úlohe pracovať.\n\n${text}`,
};

const PROMPTS_EN = {
  author: ({ text, me, dual }) =>
    `The user writes to you through the DUO app:
${quote(text)}
${dual ? `\nThe other agent (${NAME[other(me)]}) got the same message. Work independently; you cannot see its answer.\n` : ''}
If this is a question or a casual conversation, answer directly and briefly. Do not invent a task for the project.
If this is a task for the project in the current folder, explore the project and write a short, specific proposal in Markdown: what will change, in which files, and how it will be tested. Do not write the full code. The user may ask the other agent (${NAME[other(me)]}) to review your proposal.
For now, only read – do not change anything. If you already made an earlier proposal in this conversation, update it according to the new message.
Do not state your role and do not use a heading like "Proposal". Write in English.

At the very end of the answer add the block:
${FMT.reply}
"proposal" = a proposed solution that can be implemented right away. "question" = you need the user's answer before implementing. "answer" = an ordinary answer or conversation. "discussion" = a question of opinion, a comparison or a decision where the user does not want files changed; take a clear position in the answer that the other agent can assess.`,

  review: ({ w, dual }) =>
    `You are in the DUO app in the role REVIEWER. The agent ${NAME[w.author]} wrote this proposal:
${quote(w.proposal)}
${earlierBlock(w, true)}${taskBlock(w, true)}${notesBlock(w, true)}${dual ? `\nYou also wrote your own proposal for the same task earlier (it is in this conversation). If your solution is better in some way, give it as a point with the status "disagree".\n` : ''}
Review whether the proposal fulfils the request and verify it against the project code. Only read – do not change anything. Be brief and specific.
${w.discuss ? "This is a discussion of an opinion or a decision, not a proposal for a code change. Assess whether the position is factually correct and well reasoned. Nothing will be implemented." : "This is only a proposal; the code is written in a later step. That it is not implemented yet is not a problem and must not be a point."}
Split the review into points P1, P2, … Each point has a short name ("title").
For each point set "status": "agree" if you agree with that part of the proposal, or "disagree" if you dispute it.
In "position" write a short explanation. When you disagree, write your solution in "position" and one sentence why in "reason": evidence from the code or the request (when the proposal would fail).
Disagree only with what has an impact. Style and trivia are no reason to disagree.
Be brief: "position" is at most 2 sentences, "reason" one. Do not repeat the text of the proposal. Write nothing but the block.
"verdict" is "agree" only when no point has the status "disagree".
Write in English.

${blockRuleEn('points')}`,

  discuss: ({ w, me, round, points }) => {
    const o = NAME[other(me)];
    return `You are in the DUO app in the role DISCUSSION. Round ${round} of ${MAX_ROUNDS}.
We discuss only these disputed points. We do not discuss the whole proposal again.
${notesBlock(w, true)}
${points.map((p) => `- ${p.id} "${p.title}" – position of agent ${o}: ${p.pos || '(no position)'}${p.why ? ` (reason: ${p.why})` : ''}`).join('\n')}

Reply to each point once.
- "status": "agree" means that you accept the position of agent ${o}. This closes the point.
- "status": "disagree" means that you insist on a different solution. In "position" write your solution and in "reason" one sentence why.
Agree only when an argument convinced you, not to end the discussion. When you disagree, give a concrete reason from the code (the file and what breaks in it).
A reasonable compromise is fine if you can justify it. Only read – do not change anything.
Be brief: "position" is at most 2 sentences, "reason" one. Do not repeat the other agent's text. Write nothing but the block.
Put only the points ${points.map((p) => p.id).join(', ')} in the block. Write in English.

${blockRuleEn('points')}`;
  },

  implement: ({ w, retry }) =>
    `You are in the DUO app in the role IMPLEMENTER. You now have permission to edit files in the project folder.
${retry ? '\nThis step already ran once and did not finish. Some changes may already be in the files – check them and finish the work.\n' : ''}${taskBlock(w, true)}
Agreed proposal (author: ${NAME[w.author]}):
${quote(w.proposal)}
${resultBlock(w, true)}
Implement the agreed proposal. Do nothing extra.
If you cannot finish without an answer from the user, do not guess: ask. If possible, change nothing yet.
If the project has tests, run them.
At the end, write briefly what you changed and the test result. Write in English.

${statusRule(true)}`,

  codereview: ({ w }) =>
    `You are in the DUO app in the role CODE REVIEWER. The agent ${NAME[w.implementer]} has just implemented this agreed proposal:
${quote(w.proposal)}
${taskBlock(w, true)}${resultBlock(w, true)}
${changesBlock(w, true)}
${reportBlock(w.report, true)}Look for bugs, missing cases and conflicts with the request and the agreement. Only read – do not change anything. Be brief and specific.
Each finding is one item F1, F2, … with a short name ("title") and an explanation ("text").
For each finding give evidence: the file, the line and when it fails. Style and trivia without impact are not findings. Leave out what you cannot support.
If you have no findings, give an empty "findings" list. That is fine. Write in English.

${blockRuleEn('findings')}`,

  triage: ({ w }) =>
    `You are in the DUO app in the role IMPLEMENTER. The agent ${NAME[other(w.implementer)]} reviewed your changes and found this:

${w.findings.map(findingLine).join('\n')}
${notesBlock(w, true)}
Assess each finding. Do not change anything yet.
- "fix": the finding is relevant and you will fix it.
- "ask": the finding conflicts with the agreed proposal or is not clear. In "question" write a question for the user and in "options" 2 to 3 short answer options.
  If several findings wait for the same decision, use exactly the same "question" text and the same "options" for them.
- "skip": the finding is not relevant. In "reason" write why.
Be brief. Write in English.

${blockRuleEn('triage')}`,

  fix: ({ w, retry }) => {
    const byId = Object.fromEntries(w.findings.map((f) => [f.id, f]));
    const fixes = w.triage.filter((t) => t.decision === 'fix').map((t) => `- ${t.id}: ${byId[t.id] ? (byId[t.id].title ? byId[t.id].title + ' – ' : '') + byId[t.id].text : t.reason}`);
    const answers = w.triage.filter((t) => t.decision === 'ask').map((t) => `- ${t.id}: question "${t.question || t.reason}" – user's answer: ${t.answer || '(no answer)'}`);
    return `Write the whole answer in English, including progress sentences.
You are in the DUO app in the role IMPLEMENTER. You now have permission to edit files in the project folder.
${retry ? '\nThis step already ran once and did not finish. Some fixes may already be in the files – check them and finish.\n' : ''}${fixes.length ? `\nFix these findings:\n${fixes.join('\n')}\n` : ''}${answers.length ? `\nThe user answered your questions. Follow the answers:\n${answers.join('\n')}\n` : ''}
${notesBlock(w, true)}Do not fix the findings you skipped. Do nothing extra.
If you cannot finish without an answer from the user, do not guess: ask.
If the project has tests, run them.
At the end, write briefly what you changed and the test result. Write in English.

${statusRule(true)}`;
  },

  recheck: ({ w }) =>
    `You are in the DUO app in the role FIX CHECK. The agent ${NAME[w.implementer]} has just been fixing findings of the code review.

Findings to be resolved:
${fixTargets(w, true)}
${notesBlock(w, true)}
${fixedBlock(w, true)}
${reportBlock(w.fixReport, true)}Check only two things: whether these findings are resolved and whether the fixes introduced a new bug. Do not review anything else. Only read – do not change anything.
Put only the unresolved findings (with their original id) and new bugs (id N1, N2, …) into "findings", each with evidence. If everything is fine, give an empty list. Write in English.

${blockRuleEn('findings')}`,

  repair: (kind) =>
    `Your last answer did not have a valid duo block. Send only the block of type duo with valid JSON in this format again, with no other text:\n\n${FMT[kind]}`,

  free: ({ text }) =>
    `The user writes to you through the DUO app while a task is in progress. You can only read files now. Answer briefly, in English.\nIf it is an instruction about the task, just confirm it briefly – the agent working on the task will get it.\n\n${text}`,
};

const PROMPTS = { sk: PROMPTS_SK, en: PROMPTS_EN };
// Prompts in the current language of the app.
const P = () => PROMPTS[lang()];

// ---------------------------------------------------------------------------
// Activity labels

let realProject = { from: null, to: null };
function rel(p) {
  if (!p) return '';
  const s = String(p);
  if (realProject.from !== state.project) {
    let r = state.project;
    try { r = fs.realpathSync(state.project); } catch { /* keep it */ }
    realProject = { from: state.project, to: r };
  }
  for (const base of [state.project, realProject.to]) {
    if (path.isAbsolute(s) && isInside(base, s)) return path.relative(base, s).split(path.sep).join('/');
  }
  return tilde(s);
}
const cut = (s, n = 160) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
// Running tests: only real test tool commands, not file names such as math.test.js.
const TEST_RE = /(^|[;&|]\s*)((npm|pnpm|yarn|bun)\s+(run\s+)?test\b|node\s+--test\b|npx\s+(jest|vitest|mocha)\b|(jest|vitest|pytest|mocha|phpunit|rspec)\b|go\s+test\b|cargo\s+test\b|python3?\s+-m\s+(pytest|unittest)\b)/;

function commandActivity(cmd) {
  let c = String(cmd || '').trim();
  const m = c.match(/^(?:\/bin\/|\/usr\/bin\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/);
  if (m) c = m[2];
  let label = 'running';
  if (/^(cat|sed\s+-n|head|tail|nl|bat|less|wc)\b/.test(c)) label = 'reading';
  else if (/^(rg|grep|find|fd|ls|tree|git\s+ls-files)\b/.test(c)) label = 'searching';
  else if (TEST_RE.test(c)) label = 'testing';
  return { label, detail: '$ ' + cut(c, 200) };
}

function claudeActivity(name, input = {}) {
  switch (name) {
    case 'Read': return { label: 'reading', detail: 'read ' + rel(input.file_path) };
    case 'Grep': return { label: 'searching', detail: `grep "${cut(input.pattern, 80)}"${input.path ? ' ' + rel(input.path) : ''}` };
    case 'Glob': return { label: 'searching', detail: 'glob ' + cut(input.pattern, 80) };
    case 'LS': return { label: 'searching', detail: 'ls ' + rel(input.path) };
    case 'Bash': return commandActivity(input.command);
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return { label: 'editing', detail: 'edit ' + rel(input.file_path || input.notebook_path) };
    case 'Write': return { label: 'creating', detail: 'write ' + rel(input.file_path) };
    case 'WebFetch': return { label: 'readingWeb', detail: 'fetch ' + cut(input.url, 120) };
    case 'WebSearch': return { label: 'searchingWeb', detail: 'search ' + cut(input.query, 120) };
    case 'TodoWrite': return { label: 'planning', detail: 'todo' };
    case 'Task': case 'Agent': return { label: 'delegating', detail: 'task ' + cut(input.description, 120) };
    default: return { label: 'working', detail: cut(name, 80) };
  }
}

// ---------------------------------------------------------------------------
// Running the CLI

// Errors: a key (text in the interface language) and optionally the raw process output.
const NOT_FOUND = { cl: { key: 'notFoundCl' }, cx: { key: 'notFoundCx' } };

// Codex does not report the model in its output; it is only in its session log (read only).
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const rollouts = new Map();
async function findRollout(id) {
  if (rollouts.has(id)) return rollouts.get(id);
  // sessions/year/month/day/rollout-…-<id>.jsonl, newest day first.
  const walk = async (dir, depth) => {
    const names = (await fs.promises.readdir(dir)).sort().reverse();
    if (depth === 3) { const n = names.find((x) => x.endsWith(`-${id}.jsonl`)); return n ? path.join(dir, n) : null; }
    for (const n of names) {
      const found = /^\d+$/.test(n) ? await walk(path.join(dir, n), depth + 1) : null;
      if (found) return found;
    }
    return null;
  };
  const file = await walk(path.join(CODEX_HOME, 'sessions'), 0);
  if (file) rollouts.set(id, file);
  return file;
}
async function codexModel(id) {
  if (!/^[\w-]+$/.test(id || '')) return null;
  try {
    const file = await findRollout(id);
    if (!file) return null;
    const lines = (await fs.promises.readFile(file, 'utf8')).split('\n');
    // The last turn decides; the model may have changed in the meantime.
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"turn_context"')) continue;
      try { const e = JSON.parse(lines[i]); if (e.type === 'turn_context' && e.payload.model) return String(e.payload.model).slice(0, 80); } catch { /* incomplete line */ }
    }
  } catch { /* log not found */ }
  return null;
}

// images: absolute paths of images. Codex gets them via --image, Claude through folder access
// (the paths are in the prompt text and Claude reads them with the Read tool).
function buildArgs(agent, prompt, write, sid, images = []) {
  if (agent === 'cl') {
    const a = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (images.length) a.push('--add-dir=' + UPLOAD_DIR);
    if (sid) a.push('--resume', sid);
    // The mode is always set, so a default mode from the user's settings does not apply.
    a.push('--permission-mode', write ? 'acceptEdits' : 'dontAsk');
    a.push('--allowedTools=' + (write ? CL_WRITE_TOOLS : CL_READ_TOOLS).join(','));
    if (!write) a.push('--disallowedTools=' + CL_DENY_WHEN_READONLY.join(','));
    a.push(prompt);
    return a;
  }
  const a = ['exec', '--json', '--skip-git-repo-check', '--sandbox', write ? 'workspace-write' : 'read-only'];
  if (sid) a.push('resume', sid);
  for (const img of images) a.push('--image=' + img);
  a.push(prompt);
  return a;
}

// For Claude: paths of the attached images at the start of the prompt.
function imageNote(paths) {
  const list = paths.map((x) => '- ' + x).join('\n');
  return lang() === 'en'
    ? `The user attached ${paths.length === 1 ? 'an image' : 'images'}. Look at ${paths.length === 1 ? 'it' : 'them'} with the Read tool:\n${list}\n\n`
    : `Používateľ priložil ${paths.length === 1 ? 'obrázok' : 'obrázky'}. Pozri si ${paths.length === 1 ? 'ho' : 'ich'} nástrojom Read:\n${list}\n\n`;
}

// Usage of one turn: { in: whole input, cached: part of it from cache, out: output }.
const num = (v) => Number(v) || 0;
function claudeUsage(u) {
  if (!u || u.output_tokens == null) return null;
  const cached = num(u.cache_read_input_tokens);
  return { in: num(u.input_tokens) + num(u.cache_creation_input_tokens) + cached, cached, out: num(u.output_tokens) };
}
// Codex reports the total for the whole session; a turn is the difference from the previous one.
function codexUsage(u, resumed) {
  if (!u || u.output_tokens == null) return null;
  const total = { sid: state.sessions.cx, in: num(u.input_tokens), cached: num(u.cached_input_tokens), out: num(u.output_tokens) };
  const base = state.codexTotal;
  state.codexTotal = total;
  const turn = { in: total.in, cached: total.cached, out: total.out };
  if (!resumed) return turn;
  if (!base || base.sid !== total.sid) return null; // the previous total is unknown
  if (total.in < base.in || total.out < base.out) return turn;
  return { in: total.in - base.in, cached: Math.max(0, total.cached - base.cached), out: total.out - base.out };
}
function addUsage(msg, u) {
  if (!u) return;
  const a = msg.usage || { in: 0, cached: 0, out: 0 };
  msg.usage = { in: a.in + u.in, cached: a.cached + u.cached, out: a.out + u.out };
}

// Runs one process. hooks: onText(t), onAct({label, detail}), onModel(name).
function execCli(agent, prompt, write, hooks, images = []) {
  return new Promise((resolve) => {
    const sid = state.sessions[agent];
    // A chat from the history may point to a folder that no longer exists.
    if (!fs.existsSync(state.project)) return resolve({ status: 'error', error: { key: 'projectMissing', params: { path: tilde(state.project) } }, texts: [] });
    if (agent === 'cl' && images.length) prompt = imageNote(images) + prompt;
    const args = buildArgs(agent, prompt, write, sid, images);
    let proc;
    try {
      const env = childEnv();
      const command = cliCommand(BIN[agent], env);
      proc = spawn(command.file, [...command.args, ...args], { cwd: state.project, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    } catch (e) {
      return resolve({ status: 'error', error: e.code === 'ENOENT' ? NOT_FOUND[agent] : { key: 'spawnFail', raw: e.message }, texts: [] });
    }
    const run = { proc, stopped: false, agent };
    run.done = new Promise((r) => { run.finish = r; });
    // A long silence may be a long test, so the user is only warned and decides.
    let quiet = null;
    run.arm = () => {
      clearTimeout(quiet);
      if (hooks.onIdle) { hooks.onIdle(false); quiet = setTimeout(() => hooks.onIdle(true), IDLE_MS); }
    };
    running[agent] = run;
    emitBusy();

    const texts = [];
    let finalText = null;
    let error = null;
    let softError = null;
    let completed = false;
    let events = 0;
    let stderr = '';
    let buf = '';
    let usage = null;
    let settled = false;
    // The Codex log appears only after the start, so reading the model is retried a few times.
    let modelTimer = null;
    const watchModel = (id, tries = 0) => {
      modelTimer = setTimeout(async () => {
        const model = await codexModel(id);
        if (settled) return;
        if (model) hooks.onModel(model); else if (tries < 10) watchModel(id, tries + 1);
      }, 700);
    };

    const handle = (ev) => {
      events++;
      if (agent === 'cl') {
        if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) {
          state.sessions.cl = ev.session_id;
          if (ev.model && hooks.onModel) hooks.onModel(str(ev.model).slice(0, 80));
        }
        else if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
          for (const b of ev.message.content) {
            if (b.type === 'text' && b.text && b.text.trim()) { texts.push(b.text); hooks.onText(b.text); }
            else if (b.type === 'tool_use') hooks.onAct(claudeActivity(b.name, b.input || {}));
          }
        } else if (ev.type === 'result') {
          if (ev.session_id) state.sessions.cl = ev.session_id;
          completed = true;
          usage = claudeUsage(ev.usage);
          if (ev.is_error) error = { key: 'agentError', params: { a: 'cl' }, raw: str(ev.result) };
          else finalText = typeof ev.result === 'string' ? ev.result : null;
        }
      } else {
        if (ev.type === 'thread.started' && ev.thread_id) {
          state.sessions.cx = ev.thread_id;
          if (hooks.onModel) watchModel(ev.thread_id);
        }
        else if ((ev.type === 'item.started' || ev.type === 'item.completed') && ev.item) {
          const it = ev.item;
          if (ev.type === 'item.completed' && it.type === 'agent_message' && str(it.text)) { texts.push(it.text); hooks.onText(it.text); }
          else if (it.type === 'command_execution') {
            if (ev.type === 'item.started') hooks.onLabel(commandActivity(it.command).label);
            else hooks.onAct(commandActivity(it.command));
          } else if (ev.type === 'item.completed' && it.type === 'file_change' && Array.isArray(it.changes)) {
            for (const ch of it.changes) {
              const add = ch.kind === 'add';
              hooks.onAct({ label: add ? 'creating' : 'editing', detail: (add ? 'write ' : 'edit ') + rel(ch.path) + (ch.kind === 'delete' ? ' (deleted)' : '') });
            }
          }
        } else if (ev.type === 'turn.completed') { completed = true; usage = codexUsage(ev.usage, !!sid); }
        else if (ev.type === 'turn.failed') error = { key: 'agentError', params: { a: 'cx' }, raw: str(ev.error && ev.error.message) };
        else if (ev.type === 'error') softError = str(ev.message) || softError;
      }
    };

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => {
      run.arm();
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        try { handle(ev); } catch (e) { process.stderr.write('DUO: event: ' + e.message + '\n'); }
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => { run.arm(); stderr = (stderr + d).slice(-8000); });
    run.arm();

    const end = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(quiet);
      clearTimeout(modelTimer);
      if (hooks.onIdle) hooks.onIdle(false);
      if (running[agent] === run) running[agent] = null;
      emitBusy();
      save();
      run.finish();
      resolve({ ...r, texts, events, usage, usedSession: !!sid });
    };

    proc.on('error', (e) => {
      end({ status: 'error', error: e.code === 'ENOENT' ? NOT_FOUND[agent] : { key: 'spawnFail', raw: e.message } });
    });
    proc.on('close', (code) => {
      if (buf.trim()) { try { handle(JSON.parse(buf.trim())); } catch { /* incomplete line */ } }
      if (run.stopped) return end({ status: 'stopped' });
      if (error) return end({ status: 'error', error });
      if (code !== 0) {
        const tail = stderr.trim().slice(-2000);
        return end({ status: 'error', error: { key: 'exitCode', params: { bin: BIN[agent], code }, raw: tail } });
      }
      if (agent === 'cx' && !completed && softError) return end({ status: 'error', error: { key: 'agentError', params: { a: 'cx' }, raw: softError } });
      const text = texts.length ? texts.join('\n\n') : finalText || '';
      end({ status: 'ok', text });
    });
  });
}

// Every stop or new run invalidates the previous one, even when no process is running.
const runs = { cl: 0, cx: 0 };
async function killAgent(agent) {
  runs[agent]++;
  const run = running[agent];
  if (!run) return;
  run.stopped = true;
  killTree(run.proc);
  const t = setTimeout(() => killTree(run.proc, 'SIGKILL'), 4000);
  await run.done;
  clearTimeout(t);
}

// Runs an agent and shows its message in the chat.
// opts: { write, expect: 'points'|'findings'|'triage', auto, filterIds }
async function runAgent(agent, role, prompt, opts = {}) {
  if (running[agent]) await killAgent(agent);
  const turn = ++runs[agent];
  const auto = autoToken;
  // Between processes (retry, format repair) check that the run is still valid.
  const cancelled = () => runs[agent] !== turn || (!!opts.auto && autoToken !== auto);
  const msg = push({ kind: 'agent', agent, role, status: 'running', label: 'working', acts: [], text: '', data: null, err: null, errKey: null, invalid: false, diff: null, auto: !!opts.auto });
  let raw = '';
  const hooks = {
    onText: (t) => { raw += (raw ? '\n\n' : '') + t; msg.text = stripDuo(raw); upd(msg); },
    onAct: (a) => { msg.label = a.label; if (msg.acts.length < 500) msg.acts.push(a.detail); upd(msg); },
    onLabel: (l) => { msg.label = l; upd(msg); },
    onModel: (model) => { if (msg.model !== model) { msg.model = model; upd(msg); } },
    // idle: for how many minutes the agent has been silent (0 = active).
    onIdle: (quiet) => {
      const idle = quiet ? Math.max(1, Math.round(IDLE_MS / 60000)) : 0;
      if ((msg.idle || 0) !== idle) { msg.idle = idle; upd(msg); }
    },
  };

  const imgs = (opts.images || []).map(imagePath);
  let r = await execCli(agent, prompt, opts.write, hooks, imgs);
  // Invalid session: try once more without --resume.
  if (r.status === 'error' && r.usedSession && r.events === 0 && !String(r.error.key).startsWith('notFound') && !cancelled()) {
    state.sessions[agent] = null;
    r = await execCli(agent, prompt, opts.write, hooks, imgs);
  }
  addUsage(msg, r.usage);
  if (agent === 'cx' && r.status !== 'error') {
    const model = await codexModel(state.sessions.cx);
    if (model) msg.model = model;
    if (process.env.DUO_FAKE_SLOW_MODEL) await new Promise((done) => setTimeout(done, Number(process.env.DUO_FAKE_SLOW_MODEL)));
  }

  const finish = (status, extra = {}) => {
    Object.assign(msg, { status }, extra);
    msg.text = stripDuo(raw || r.text || '');
    upd(msg);
    return { status: status === 'done' ? 'ok' : status, msg, data: msg.data, text: msg.text, parsed: extra.parsed };
  };

  if (r.status === 'stopped') return finish('stopped');
  if (r.status === 'error') return finish('error', { err: r.error.raw || '', errKey: r.error.key, errParams: r.error.params || {} });
  if (!raw && r.text) raw = r.text;

  if (!opts.expect) {
    // A chat answer says whether it is a proposal; without the block the buttons show as before.
    const parsedReply = parseDuo(raw, 'reply');
    const reply = opts.reply || (parsedReply && parsedReply.kind);
    return finish('done', reply ? { reply } : {});
  }

  let parsed = parseDuo(raw, opts.expect);
  if (!parsed) {
    if (cancelled()) return finish('stopped');
    msg.label = 'fixingFormat';
    upd(msg);
    const r2 = await execCli(agent, P().repair(opts.expect), false, { onText: () => {}, onAct: hooks.onAct, onLabel: () => {}, onIdle: hooks.onIdle });
    addUsage(msg, r2.usage);
    if (r2.status === 'stopped') return finish('stopped');
    if (r2.status === 'ok') parsed = parseDuo(r2.text, opts.expect);
  }
  // Without a valid status the work counts as done; git tracks the changes anyway.
  if (!parsed && opts.expect === 'status') parsed = { status: 'done', question: '', options: [], unconfirmed: true };
  if (!parsed) return Object.assign(finish('done', { invalid: true }), { status: 'invalid' });

  let data = null;
  if (opts.expect === 'points') {
    let pts = parsed.points;
    if (opts.filterIds) pts = pts.filter((p) => opts.filterIds.includes(p.id));
    data = { items: pointItems(pts, opts.titles || {}) };
  } else if (opts.expect === 'findings') data = { items: findingItems(parsed.findings) };
  else if (opts.expect === 'triage') data = { items: triageItems(parsed.triage) };
  if (data && !data.items.length) data = null;
  return finish('done', { data, parsed });
}

// ---------------------------------------------------------------------------
// Workflow control

let autoToken = 0;
const stopAuto = () => ++autoToken;

// Running steps. Switching chats waits until they save their state.
const jobs = new Set();
function track(promise) {
  const j = promise.catch(fail).finally(() => jobs.delete(j));
  jobs.add(j);
}
let switching = false;
let epoch = 0; // increases on every chat switch

// Checks whether the automatic workflow may continue.
function alive(tok, w, res) {
  const ok = tok === autoToken && state.wf === w && (!res || res.status === 'ok');
  if (!ok && state.wf === w) { w.halted = true; emitWf(); }
  return ok;
}

function setStep(w, step) { w.step = step; w.halted = false; emitWf(); }

// A long list of texts is shortened to the given number of characters, newest first.
function newestTexts(texts, max) {
  const out = [];
  let left = max;
  for (let i = texts.length - 1; i >= 0 && left > 200; i--) {
    const t = texts[i].length > left ? texts[i].slice(0, left) + ' …' : texts[i];
    out.unshift(t);
    left -= t.length;
  }
  return out;
}
// In the task the first message (the description) has priority, then the newest additions.
function clipTask(texts, max) {
  if (texts.length < 2 || texts.reduce((n, t) => n + t.length, 0) <= max) return newestTexts(texts, max);
  const first = newestTexts([texts[0]], Math.floor(max * 0.65))[0];
  return [first, ...newestTexts(texts.slice(1), max - first.length)];
}
// Since the last finished workflow: user messages to the author, older answers of the author and images.
function reviewContext(m, A, R) {
  const end = state.messages.indexOf(m);
  let from = end;
  const closes = (x) => x.kind === 'sys' && (x.key === 'done' || x.key === 'endedNoChange' || x.key === 'discussionDone');
  while (from > 0 && !closes(state.messages[from - 1])) from--;
  const part = state.messages.slice(from, end);
  const asks = part.filter((x) => x.kind === 'user' && x.to.includes(A));
  const earlier = part.filter((x) => x.kind === 'agent' && x.agent === A && (x.role === '' || x.role === 'author') && x.status === 'done' && str(x.text)).map((x) => x.text);
  const images = [...new Set(asks.flatMap((x) => x.images || []))].slice(-MAX_IMAGES);
  // seen: images the agent already received with a message.
  const seen = Object.fromEntries([A, R].map((a) => [a, asks.filter((x) => x.to.includes(a)).flatMap((x) => x.images || [])]));
  return { task: clipTask(asks.map((x) => x.text), 12000), earlier: newestTexts(earlier, 8000), images, seen };
}
// Images of the task the agent has not received yet.
function unseenImages(w, a) {
  if (!w.images || !w.seen) return [];
  const list = w.images.filter((i) => !w.seen[a].includes(i) && fs.existsSync(imagePath(i)));
  return list;
}
// An image counts as delivered only after the agent finishes the run.
function markSeen(w, a, list) {
  if (w.seen && list.length) w.seen[a].push(...list.filter((i) => !w.seen[a].includes(i)));
}
async function runStep(w, agent, role, prompt, opts) {
  const images = unseenImages(w, agent);
  const res = await runAgent(agent, role, prompt, { ...opts, images });
  if (res.status === 'ok' || res.status === 'invalid') markSeen(w, agent, images);
  return res;
}

// The offer of a code check belongs to a workflow; a new workflow cancels it.
function retireOffer() {
  const card = state.wf && state.wf.offer && findMsg(state.wf.offer);
  if (card && !card.picked) { card.picked = 'stale'; upd(card); }
}

// Buttons under an agent answer: review by the other agent, or direct implementation by the author.
async function startFrom(id, direct) {
  const m = findMsg(String(id || ''));
  if (!m || m.kind !== 'agent' || m.role !== '' || m.status !== 'done' || !str(m.text)) return 'cannotReview';
  const ep = epoch;
  stopAuto();
  await Promise.all(AGENTS.map(killAgent));
  await new Promise((r) => setTimeout(r, 0));
  if (ep !== epoch) return 'switching';
  const tok = autoToken;
  const A = m.agent;
  const R = other(A);
  // Did the reviewer answer the same message too? (task for both) Then it remembers its own solution.
  const i = state.messages.indexOf(m);
  let u = i;
  while (u >= 0 && state.messages[u].kind !== 'user') u--;
  let e = i + 1;
  while (e < state.messages.length && state.messages[e].kind !== 'user') e++;
  const dual = state.messages.slice(u + 1, e).some((x) => x.kind === 'agent' && x.agent === R && x.role === '' && x.status === 'done' && str(x.text));
  retireOffer();
  const context = reviewContext(m, A, R);
  state.wf = { id: newId(), direct, dual, discuss: !direct && m.reply === 'discussion', step: 'proposal', author: A, reviewer: R, proposal: m.text, ...context, authorMsg: m.id, points: [], round: 0, implementer: null, findings: [], triage: [], waiting: null, halted: false };
  if (direct) {
    m.role = 'author';
    upd(m);
    track(implement(state.wf, A, tok));
  } else {
    sys('reviewStart', { r: R, a: A });
    track(startReview(tok, dual));
  }
  return null;
}

async function startReview(tok, dual) {
  const w = state.wf;
  const R = w.reviewer;
  const am = findMsg(w.authorMsg);
  if (am && am.role !== 'author') { am.role = 'author'; upd(am); }
  setStep(w, 'review');
  const res = await runStep(w, R, 'reviewer', P().review({ w, dual }), { expect: 'points', auto: true });
  if (!alive(tok, w, res)) return;
  const pts = res.parsed.points;
  w.points = pts.map((p) => ({ id: p.id, title: p.title || p.id, open: p.status === 'disagree', pos: { [R]: p.position, [w.author]: '' }, why: { [R]: p.reason, [w.author]: '' }, final: p.status === 'agree' ? p.position : null }));
  save();
  const open = w.points.filter((p) => p.open);
  if (!open.length) return w.discuss ? endDiscussion(w, 'agreed') : askImplementer(w);
  await discussion(w, tok);
}

async function discussion(w, tok) {
  setStep(w, 'discussion');
  const openPts = () => w.points.filter((p) => p.open);
  // When resuming, start with the round that did not finish.
  for (let r = Math.max(1, Math.min(w.round || 1, MAX_ROUNDS)); r <= MAX_ROUNDS; r++) {
    w.round = r;
    const n = openPts().length;
    sys(r === 1 ? 'discStart' : 'round', { n, r, max: MAX_ROUNDS });
    for (const a of [w.author, w.reviewer]) {
      const open = openPts();
      if (!open.length) break;
      const o = other(a);
      const prompt = P().discuss({ w, me: a, round: r, points: open.map((p) => ({ id: p.id, title: p.title, pos: p.pos[o], why: (p.why || {})[o] || '' })) });
      const ids = open.map((p) => p.id);
      const titles = Object.fromEntries(open.map((p) => [p.id, p.title]));
      const res = await runStep(w, a, 'discussion', prompt, { expect: 'points', auto: true, filterIds: ids, titles });
      if (!alive(tok, w, res)) return;
      for (const rp of res.parsed.points) {
        const p = w.points.find((x) => x.id === rp.id && x.open);
        if (!p) continue;
        p.why ||= {};
        // A new position or a new argument replaces the old reason (an empty one too, if the position changed).
        if (rp.position || rp.reason) p.why[a] = rp.reason;
        if (rp.status === 'agree') {
          p.open = false;
          p.final = (p.pos[o] || '') + (rp.position ? ` (${NAME[a]}: ${rp.position})` : '');
          if (rp.position) p.pos[a] = rp.position;
        } else if (rp.position) p.pos[a] = rp.position;
      }
      save();
    }
    if (!openPts().length) {
      sys('agreeAfter', { r });
      return w.discuss ? endDiscussion(w, 'agreed') : askImplementer(w);
    }
  }
  if (w.discuss) return endDiscussion(w, 'disputed');
  showSummary(w);
}

// A discussion ends with the result only: nothing is implemented, so nobody has to decide.
function endDiscussion(w, how) {
  const open = w.points.filter((p) => p.open);
  if (open.length) {
    push({
      kind: 'card', ctype: 'summary', readonly: true, n: open.length,
      rows: open.map((p) => ({ id: p.id, title: p.title, cl: p.pos.cl || '', cx: p.pos.cx || '', clWhy: (p.why || {}).cl || '', cxWhy: (p.why || {}).cx || '', picked: null, answer: null })),
    });
  }
  stopAuto();
  state.wf = null;
  emitWf();
  sys('discussionDone', { how });
}

function showSummary(w) {
  const open = w.points.filter((p) => p.open);
  const card = push({
    kind: 'card', ctype: 'summary', n: open.length,
    rows: open.map((p) => ({ id: p.id, title: p.title, cl: p.pos.cl || '', cx: p.pos.cx || '', clWhy: (p.why || {}).cl || '', cxWhy: (p.why || {}).cx || '', picked: null, answer: null })),
  });
  w.waiting = 'summary';
  w.cardId = card.id;
  w.halted = false;
  emitWf();
}

function askImplementer(w) {
  setStep(w, 'decision');
  const card = push({
    kind: 'card', ctype: 'decision',
    options: [{ v: 'cl', agent: 'cl' }, { v: 'cx', agent: 'cx' }],
    picked: null,
  });
  w.waiting = 'decision';
  w.cardId = card.id;
  emitWf();
}

async function gitOut(args) {
  return new Promise((r) => execGit(args, { cwd: state.project, windowsHide: true, env: childEnv(), maxBuffer: 8e6, timeout: 15000 }, (e, out) => r(e ? null : out)));
}
const MAX_SNAPSHOT_FILES = 20000;
async function gitSnapshot() {
  if ((await gitOut(['rev-parse', '--is-inside-work-tree'])) === null) return null;
  // -z: paths with diacritics are not returned escaped.
  const numstat = ['diff', '--relative', '--no-renames', '--numstat', '-z'];
  const tracked = (await gitOut([...numstat, 'HEAD'])) ?? (await gitOut(numstat));
  const untracked = await gitOut(['ls-files', '--others', '--exclude-standard', '-z']);
  // An incomplete snapshot would claim that nothing changed.
  if (tracked === null || untracked === null) return null;
  const fresh = untracked.split('\0').filter(Boolean);
  if (fresh.length > MAX_SNAPSHOT_FILES) return null;
  const map = {};
  for (const line of tracked.split('\0')) {
    const m = line.match(/^(\d+|-)\t(\d+|-)\t([\s\S]+)$/);
    if (m) map[m[3]] = { add: Number(m[1]) || 0, del: Number(m[2]) || 0, isNew: false };
  }
  for (const [i, f] of fresh.entries()) {
    let n = 0;
    try {
      const p = path.join(state.project, f);
      // Lines are counted only for the first files; all of them get a fingerprint.
      if (i < 300 && fs.statSync(p).size < 2e6) { const c = fs.readFileSync(p, 'utf8'); n = c ? c.split('\n').length - (c.endsWith('\n') ? 1 : 0) : 0; }
    } catch { /* unreadable file */ }
    map[f] = { add: n, del: 0, isNew: true };
  }
  // Content fingerprint: a change is detected even in a file that was already modified.
  for (const [f, s] of Object.entries(map)) {
    try {
      const p = path.join(state.project, f), st = fs.statSync(p);
      // File permissions are part of the fingerprint, so a chmod alone is detected too.
      s.hash = `${st.mode & 0o777}:` + (st.size > 5e6 ? `${st.size}:${st.mtimeMs}` : crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex'));
    } catch { s.hash = ''; }
  }
  return map;
}
// Files that changed between two snapshots (for the code reviewer).
function changedFiles(before, after) {
  const was = before || {};
  const rows = [];
  for (const [p, s] of Object.entries(after)) {
    const b = was[p];
    if (!b || b.hash !== s.hash) rows.push({ path: p, isNew: s.isNew, pre: !!b });
  }
  for (const p of Object.keys(was)) if (!after[p]) rows.push({ path: p, removed: true, pre: true });
  return rows;
}
// Files changed during the whole workflow. pre: had uncommitted changes before the first write.
function trackFiles(w, rows) {
  const files = (w.files ||= []);
  for (const r of rows) if (!files.some((f) => f.path === r.path)) files.push({ path: r.path, pre: !!r.pre });
}
function changeSummary(before, after) {
  if (!after) return null;
  const rows = [];
  for (const [p, s] of Object.entries(after)) {
    const b = before && before[p];
    if (!b || b.hash !== s.hash || b.isNew !== s.isNew) rows.push({ path: p, add: s.add, del: s.del, isNew: s.isNew });
  }
  return rows.length ? rows.slice(0, 60) : null;
}

// First write to files in this step: remember the state before it (survives a stop and a restart),
// so a repeated attempt sees all changes of the step.
async function writeStep(w, tok, role, prompt) {
  const retry = w.base !== undefined;
  const before = await gitSnapshot();
  if (!alive(tok, w)) return null;
  noteOutsideEdits(w, before);
  if (!retry) w.base = before;
  await prepareUndo(w, before);
  if (!alive(tok, w)) return null;
  saveNow();
  const res = await runStep(w, w.implementer, role, prompt(retry), { write: true, auto: true, expect: 'status' });
  const after = await gitSnapshot();
  // State after the agent's write: whatever changes before the next step was edited by someone else.
  w.mark = after;
  const base = w.base;
  const diff = base && after && changeSummary(base, after);
  const changed = base && after ? changedFiles(base, after) : null;
  if (changed) trackFiles(w, changed);
  if (diff) { res.msg.diff = diff; upd(res.msg); }
  return { res, changed };
}

async function implement(w, I, tok) {
  w.implementer = I;
  w.waiting = null;
  setStep(w, 'implement');
  sys('permission', { a: I });
  const step = await writeStep(w, tok, 'implementing', (retry) => P().implement({ w, retry }));
  if (!step) return;
  w.changed = step.changed;
  if (!alive(tok, w, step.res)) return;
  const status = step.res.parsed;
  if (status.status === 'question') return askBlocked(w, 'implement', status);
  delete w.base;
  w.report = step.res.text;
  w.unconfirmed = !!status.unconfirmed;
  // Git shows clearly that nothing changed: a check would have nothing to check.
  if (w.changed && !w.changed.length) return askUnchanged(w);
  if (w.direct && !w.checked) return offerCheck(w);
  await codeReview(w, tok);
}

// After direct implementation the task is done; the user asks for a code check with a button.
async function offerCheck(w) {
  await finishWf(w);
  if (state.wf !== w) return;
  const card = push({ kind: 'card', ctype: 'offer', agent: other(w.implementer), picked: null });
  w.offer = card.id;
  save();
}

function askUnchanged(w) {
  const card = push({ kind: 'card', ctype: 'unchanged', agent: w.implementer, options: [{ v: 'review' }, { v: 'end' }], picked: null, answer: null });
  w.waiting = 'unchanged';
  w.cardId = card.id;
  emitWf();
}

// The agent asks during its work; after the answer the same step continues.
function askBlocked(w, phase, status) {
  const card = push({
    kind: 'card', ctype: 'blocked', agent: w.implementer, phase,
    question: status.question, options: status.options.map((o, i) => ({ v: String(i), label: o })),
    picked: null, answer: null,
  });
  w.waiting = 'blocked';
  w.cardId = card.id;
  emitWf();
}

async function codeReview(w, tok) {
  const R = other(w.implementer);
  w.checked = true;
  // review: pending = the check has not finished yet.
  w.review = 'pending';
  delete w.fixReport;
  w.open = [];
  setStep(w, 'codereview');
  sys('toReviewer', { a: R });
  const res = await runStep(w, R, 'codeReviewer', P().codereview({ w }), { expect: 'findings', auto: true });
  if (!alive(tok, w, res)) return;
  w.findings = res.parsed.findings;
  save();
  if (!w.findings.length) { w.review = 'clean'; return finishWf(w); }
  await triage(w, tok);
}

// A finding that stayed open is shown on the done card.
const openItem = (f, why, reason = '') => ({ id: f.id, severity: f.severity, title: f.title || f.text, why, reason });

async function triage(w, tok) {
  setStep(w, 'triage');
  const res = await runStep(w, w.implementer, 'triaging', P().triage({ w }), { expect: 'triage', auto: true });
  if (!alive(tok, w, res)) return;
  w.triage = res.parsed.triage.filter((t) => w.findings.some((f) => f.id === t.id));
  // A serious finding must not disappear silently.
  w.open = w.findings.filter((f) => f.severity === 'high').flatMap((f) => {
    const t = w.triage.find((x) => x.id === f.id);
    return !t || t.decision === 'skip' ? [openItem(f, 'skipped', t ? t.reason : '')] : [];
  });
  save();
  const asks = w.triage.filter((t) => t.decision === 'ask');
  if (asks.length) {
    // The same question with the same options is asked only once.
    const groups = new Map();
    for (const t of asks) {
      const question = t.question || t.reason;
      const key = JSON.stringify([question, ...t.options].map((x) => x.trim().toLowerCase()));
      if (!groups.has(key)) groups.set(key, { question, options: t.options, fids: [] });
      groups.get(key).fids.push(t.id);
    }
    w.questions = [...groups.values()].map((g) => {
      const card = push({
        kind: 'card', ctype: 'question', agent: w.implementer, fids: g.fids,
        question: g.question,
        options: g.options.map((o, i) => ({ v: String(i), label: o })),
        picked: null, answer: null,
      });
      return card.id;
    });
    w.waiting = 'questions';
    emitWf();
    return;
  }
  await fixStep(w, tok);
}

async function fixStep(w, tok) {
  w.waiting = null;
  const work = w.triage.filter((t) => t.decision === 'fix' || t.decision === 'ask');
  if (!work.length) { w.review = 'done'; return finishWf(w); }
  setStep(w, 'fix');
  const step = await writeStep(w, tok, 'fixing', (retry) => P().fix({ w, retry }));
  if (!step) return;
  w.fixed = step.changed;
  if (!alive(tok, w, step.res)) return;
  const status = step.res.parsed;
  if (status.status === 'question') return askBlocked(w, 'fix', status);
  delete w.base;
  w.fixReport = step.res.text;
  w.unconfirmed = !!status.unconfirmed;
  await afterFix(w, tok);
}

async function afterFix(w, tok) {
  if (w.fixed && !w.fixed.length) {
    // Without a change there is nothing to check; promised fixes and answered questions stay open.
    const left = w.triage.filter((t) => t.decision !== 'skip').flatMap((t) => w.findings.filter((f) => f.id === t.id)
      .map((f) => openItem(f, t.decision === 'fix' ? 'unfixed' : 'nochange', t.answer || '')));
    w.open = [...(w.open || []), ...left];
    w.review = 'done';
    return finishWf(w);
  }
  await recheck(w, tok);
}

// One check of the fixes; no further round starts, open findings are only shown.
async function recheck(w, tok) {
  const R = other(w.implementer);
  setStep(w, 'recheck');
  const res = await runStep(w, R, 'rechecking', P().recheck({ w }), { expect: 'findings', auto: true });
  if (!alive(tok, w, res)) return;
  w.open = [...(w.open || []).filter((o) => !res.parsed.findings.some((f) => f.id === o.id)), ...res.parsed.findings.map((f) => openItem(f, 'unfixed', f.title ? f.text : ''))];
  w.review = 'done';
  await finishWf(w);
}

// Finishes a stopped workflow from the step that did not complete.
async function resumeWf() {
  const can = (w) => w && w.halted && !w.waiting && w.step !== 'done' && w.step !== 'proposal';
  const w = state.wf;
  if (!can(w)) return 'nothingToResume';
  const ep = epoch;
  stopAuto();
  await Promise.all(AGENTS.map(killAgent));
  // The interrupted step must finish first, otherwise it would stop the new one.
  await Promise.all([...jobs]);
  if (ep !== epoch || state.wf !== w || !can(w)) return 'nothingToResume';
  const tok = autoToken;
  const steps = {
    review: () => startReview(tok, w.dual),
    discussion: () => discussion(w, tok),
    decision: async () => askImplementer(w),
    implement: () => implement(w, w.implementer, tok),
    codereview: () => codeReview(w, tok),
    triage: () => triage(w, tok),
    fix: () => fixStep(w, tok),
    recheck: () => recheck(w, tok),
  };
  const run = steps[w.step];
  if (!run) return 'nothingToResume';
  w.halted = false;
  sys('resumed');
  emitWf();
  track(run());
  return null;
}

// ---------------------------------------------------------------------------
// Revert changes: files in progress are backed up before the first write, the rest is restored from git.
// Nothing is written into the project repository.

const undoPath = (key, ...rest) => path.join(UNDO_DIR, key, ...rest);
const dropUndo = (key) => { if (/^[a-f0-9]{16}-m[a-z0-9]+$/.test(key || '')) fs.rmSync(undoPath(key), { recursive: true, force: true }); };
// Fingerprint of a project file.
function fingerprint(rel) {
  const p = path.join(state.project, rel);
  let st;
  try { st = fs.lstatSync(p); } catch { return 'missing'; }
  if (st.isSymbolicLink()) return 'link:' + fs.readlinkSync(p);
  if (!st.isFile()) return 'other';
  return `${st.mode & 0o777}:` + crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');
}
// w.undo: undefined = not prepared yet, null = cannot revert, otherwise the backup name.
async function prepareUndo(w, snapshot) {
  if (w.undo !== undefined) return;
  w.undo = null;
  // If the workflow already changed files, the state before the task cannot be determined.
  if (!snapshot || (w.files && w.files.length)) return;
  const head = await gitRead(['rev-parse', '--verify', '-q', 'HEAD']);
  const ignored = await gitRead(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']);
  // Without a first commit it cannot be safely determined what was already in the project.
  if (!head || ignored === null) return;
  const paths = Object.keys(snapshot);
  if (paths.length > MAX_UNDO_FILES) return;
  const key = `${state.id}-${w.id}`;
  const files = {};
  let size = 0;
  try {
    dropUndo(key);
    fs.mkdirSync(undoPath(key), { recursive: true });
    for (const [i, rel] of paths.entries()) {
      const p = path.join(state.project, rel);
      let st = null;
      try { st = fs.lstatSync(p); } catch { /* deleted file */ }
      if (!st) files[rel] = { missing: true };
      else if (st.isSymbolicLink()) files[rel] = { link: fs.readlinkSync(p) };
      else if (!st.isFile()) files[rel] = { skip: true };
      else {
        size += st.size;
        if (size > MAX_UNDO_BYTES) return dropUndo(key);
        fs.copyFileSync(p, undoPath(key, 'f' + i));
        files[rel] = { n: 'f' + i, mode: st.mode & 0o777 };
      }
    }
    writeJson(undoPath(key, 'manifest.json'), { project: state.project, head: head.trim(), ignored: zList(ignored), files });
    w.undo = key;
    // Old backups are removed continuously.
    const all = fs.readdirSync(UNDO_DIR).map((n) => ({ n, t: fs.statSync(path.join(UNDO_DIR, n)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const old of all.slice(MAX_UNDO_KEPT)) dropUndo(old.n);
  } catch (e) {
    process.stderr.write('DUO: backup: ' + e.message + '\n');
    dropUndo(key);
  }
}
const readManifest = (key) => { try { return JSON.parse(fs.readFileSync(undoPath(key, 'manifest.json'), 'utf8')); } catch { return null; } };
// State of the files after the task: if someone changes them later, reverting is refused.
function sealUndo(w) {
  const man = w.undo && w.files && w.files.length ? readManifest(w.undo) : null;
  if (!man || man.project !== state.project) return null;
  // Reverting would also delete a manual edit of one of the task files.
  if (w.files.some((f) => (w.touched || []).includes(f.path))) { dropUndo(w.undo); w.undo = null; return null; }
  try {
    man.after = Object.fromEntries(w.files.map((f) => [f.path, fingerprint(f.path)]));
    writeJson(undoPath(w.undo, 'manifest.json'), man);
  } catch (e) {
    process.stderr.write('DUO: backup: ' + e.message + '\n');
    return null;
  }
  return w.undo;
}
// A project file whose folder does not lead outside the project through a link.
function safeTarget(rel) {
  if (!insideProject(rel)) return null;
  const p = path.join(state.project, rel);
  let dir = path.dirname(p);
  while (!fs.existsSync(dir)) dir = path.dirname(dir);
  const root = fs.realpathSync(state.project), real = fs.realpathSync(dir);
  return isInside(root, real) ? p : null;
}
async function undoDone(id) {
  const m = findMsg(String(id || ''));
  if (!m || m.kind !== 'sys' || m.key !== 'done' || !m.params.undo || m.params.commit) return { error: 'nothingToUndo' };
  if (committing || anyBusy()) return { error: 'commitBusy' };
  committing = true;
  try {
    const key = m.params.undo;
    const man = readManifest(key);
    if (!man || !man.after || man.project !== state.project) return { error: 'undoMissing' };
    const head = await gitRead(['rev-parse', '--verify', '-q', 'HEAD']);
    if (!head || head.trim() !== man.head) return { error: 'undoHead' };
    const paths = Object.keys(man.after);
    const changed = paths.filter((p) => fingerprint(p) !== man.after[p]);
    if (changed.length) return { error: 'undoChanged', detail: changed.slice(0, 20).join('\n') };
    // Plan everything first, so an error does not leave a half-reverted state.
    const plan = [];
    const kept = [];
    for (const rel of paths) {
      const target = safeTarget(rel);
      const pre = man.files[rel];
      if (!target || (pre && pre.skip)) kept.push(rel);
      else if (pre) {
        if (pre.n && !fs.existsSync(undoPath(key, pre.n))) return { error: 'undoMissing' };
        plan.push({ rel, target, pre });
      } else if ((await gitRead(['cat-file', '-e', `${man.head}:./${rel}`])) !== null) plan.push({ rel, target, git: true });
      // A file git ignored before may have existed before the task – it is not deleted.
      else if (man.ignored.some((i) => i === rel || (i.endsWith('/') && rel.startsWith(i))) || man.after[rel] === 'other') kept.push(rel);
      else plan.push({ rel, target, remove: true });
    }
    for (const x of plan) {
      if (x.git) {
        const r = await gitWrite(['restore', `--source=${man.head}`, '--worktree', '--', x.rel]);
        if (!r.ok) return { error: 'undoFail', detail: r.err.slice(-1500) };
        continue;
      }
      if (x.remove || x.pre.missing) { fs.rmSync(x.target, { force: true }); continue; }
      fs.mkdirSync(path.dirname(x.target), { recursive: true });
      fs.rmSync(x.target, { force: true });
      if (x.pre.link !== undefined) fs.symlinkSync(x.pre.link, x.target);
      else { fs.copyFileSync(undoPath(key, x.pre.n), x.target); fs.chmodSync(x.target, x.pre.mode); }
    }
    dropUndo(key);
    const { undo, files, ...params } = m.params;
    // The agents' memory would claim that the changes are in the project.
    m.params = { ...params, fresh: params.pending ? true : params.fresh, undone: { count: plan.length, kept } };
    upd(m);
    if (state.wf && state.wf.doneId === m.id) { retireOffer(); state.wf.files = []; delete state.wf.undo; save(); }
    return { ok: true };
  } finally { committing = false; }
}

// Files changed outside the agent since its last write (e.g. while waiting for an answer).
function noteOutsideEdits(w, now) {
  if (!w.mark || !now) return;
  const edited = changedFiles(w.mark, now).map((f) => f.path);
  if (!edited.length) return;
  w.touched = [...new Set([...(w.touched || []), ...edited])];
  // A foreign edit of a file the agent did not touch is not attributed to it.
  for (const p of edited) {
    if (!w.base || (w.files || []).some((f) => f.path === p)) continue;
    if (now[p]) w.base[p] = now[p]; else delete w.base[p];
  }
}

// Default commit message: the first line of the task.
function commitMessage(w) {
  const line = str((w.task && w.task[0]) || '').split('\n')[0].replace(/\s+/g, ' ').replace(/[.\s]+$/, '');
  return line.length > 72 ? line.slice(0, 71).replace(/\s+\S*$/, '') + '…' : line;
}
// Done: if uncommitted changes remain, the message lists them (the interface offers a commit).
async function finishWf(w) {
  w.waiting = null;
  if (process.env.DUO_FAKE_FAIL && fs.existsSync(process.env.DUO_FAKE_FAIL)) throw new Error('simulated failure');
  const snap = w.files && w.files.length ? await gitSnapshot() : null;
  if (state.wf !== w) return;
  noteOutsideEdits(w, snap);
  if (snap) w.mark = snap;
  const files = snap ? w.files.filter((f) => snap[f.path]).map((f) => ({ path: f.path, pre: f.pre, add: snap[f.path].add, del: snap[f.path].del })) : [];
  // An older done card of the same workflow no longer offers actions.
  const old = w.doneId && findMsg(w.doneId);
  if (old) { old.params = old.params.commit ? { ...old.params, pending: false } : {}; upd(old); }
  const target = files.length ? await pushTarget() : null;
  if (state.wf !== w) return;
  // No reverting after a commit (the changes are in the history).
  const undo = w.commit || (w.files && w.files.length && !snap) ? null : sealUndo(w);
  setStep(w, 'done');
  w.doneId = sys('done', {
    fresh: state.fresh, pending: true,
    ...(files.length ? { files, message: commitMessage(w), target } : {}),
    ...(undo ? { undo, undoFiles: w.files.map((f) => f.path) } : {}),
    ...(w.open && w.open.length ? { open: w.open } : {}),
    // The card says whether the code was checked and whether the agent confirmed completion.
    review: w.review || 'none',
    ...(w.unconfirmed ? { unconfirmed: true } : {}),
  }).id;
}

// Commits only the files of the done message. Push only on an explicit click.
function gitWrite(args) {
  return new Promise((r) => execGit(['--literal-pathspecs', ...args], { cwd: state.project, windowsHide: true, env: { ...childEnv(), GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 8e6, timeout: 60000 }, (e, out, err) => r({ ok: !e, out: String(out), err: str(err) || str(out) || (e && e.message) })));
}
// A password or token in a URL is never shown.
const redact = (t) => String(t || '').replace(/\/\/[^/@\s]+@/g, '//');
// Where a push of the current branch would go; null if the branch has no upstream.
async function pushTarget() {
  const up = await gitWrite(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (!up.ok) return null;
  const name = up.out.trim();
  const url = await gitWrite(['remote', 'get-url', '--push', name.split('/')[0]]);
  return url.ok ? { name, url: redact(url.out.trim()) } : null;
}
async function pushCommit(m) {
  const target = await pushTarget();
  const r = target ? await gitWrite(['push']) : { ok: false, err: lang() === 'en' ? 'The branch has no upstream.' : 'Vetva nemá nastavený vzdialený repozitár.' };
  const { pushError, ...commit } = m.params.commit;
  m.params = { ...m.params, target, commit: r.ok ? { ...commit, pushed: target.name } : { ...commit, pushError: redact(r.err).slice(-1500) } };
  upd(m);
}
let committing = false;
async function pushDone(id) {
  const m = findMsg(String(id || ''));
  if (!m || m.kind !== 'sys' || m.key !== 'done' || !m.params.commit || m.params.commit.pushed) return { error: 'nothingToPush' };
  if (committing || anyBusy()) return { error: 'commitBusy' };
  committing = true;
  try { await pushCommit(m); return { ok: true }; } finally { committing = false; }
}
async function commitDone(id, message, push) {
  const m = findMsg(String(id || ''));
  if (!m || m.kind !== 'sys' || m.key !== 'done' || !m.params.files || m.params.commit) return { error: 'nothingToCommit' };
  const text = str(message).slice(0, 5000);
  if (!text) return { error: 'commitNoMessage' };
  if (committing || anyBusy()) return { error: 'commitBusy' };
  committing = true;
  try {
    const snap = await gitSnapshot();
    const files = snap ? m.params.files.map((f) => f.path).filter((p) => snap[p]) : [];
    if (!files.length) return { error: 'nothingToCommit' };
    const untracked = zList((await gitWrite(['ls-files', '-z', '--others', '--exclude-standard', '--', ...files])).out);
    let r = await gitWrite(['add', '-A', '--', ...files]);
    if (r.ok) r = await gitWrite(['commit', '-m', text, '--', ...files]);
    if (!r.ok) {
      if (untracked.length) await gitWrite(['reset', '-q', '--', ...untracked]);
      return { error: 'commitFail', detail: r.err.slice(-1500) };
    }
    const sha = (await gitWrite(['rev-parse', '--short', 'HEAD'])).out.trim();
    dropUndo(m.params.undo);
    const { undo, ...kept } = m.params;
    m.params = { ...kept, commit: { sha, message: text, count: files.length } };
    upd(m);
    if (state.wf && state.wf.doneId === m.id) { state.wf.commit = { sha, files }; save(); }
    if (push) await pushCommit(m);
    return { ok: true, sha };
  } finally { committing = false; }
}

// ---------------------------------------------------------------------------
// User actions

// First message after a task is done: if enabled, agents get new sessions.
function startFreshIfDue() {
  // Agents keep their memory while a task is in progress.
  if (state.wf && state.wf.step !== 'done') return;
  const done = [...state.messages].reverse().find((m) => m.kind === 'sys' && m.key === 'done');
  if (!done || !done.params.pending) return;
  done.params = { ...done.params, pending: false };
  upd(done);
  if (!done.params.fresh) return;
  retireOffer();
  state.sessions = { cl: null, cx: null };
  state.codexTotal = null;
  sys('freshMemory');
}
function setFresh(id, on) {
  const m = findMsg(String(id || ''));
  if (!m || m.kind !== 'sys' || m.key !== 'done' || !m.params.pending) return 'decisionInvalid';
  state.fresh = !!on;
  m.params = { ...m.params, fresh: state.fresh };
  upd(m);
  return null;
}

async function onMessage(text, to, images = []) {
  const ep = epoch;
  startFreshIfDue();
  push({ kind: 'user', to, text, images });
  // Whatever the user writes during a task belongs to it.
  const w = state.wf;
  const inTask = !!w && w.step !== 'done' && w.step !== 'proposal';
  if (inTask) {
    w.said = [...(w.said || []), text];
    if (images.length) {
      w.images = [...(w.images || []), ...images];
      w.seen ||= { cl: [], cx: [] };
    }
  }
  stopAuto();
  // Stop automatic steps and processes of the agents that receive a new message.
  const kills = [];
  for (const a of AGENTS) {
    const run = running[a];
    if (!run) continue;
    const m = [...state.messages].reverse().find((x) => x.kind === 'agent' && x.agent === a && x.status === 'running');
    if (to.includes(a) || (m && m.auto)) kills.push(killAgent(a));
  }
  await Promise.all(kills);
  // Let interrupted steps finish their state (halted).
  await new Promise((r) => setTimeout(r, 0));
  if (ep !== epoch) return;

  // A message is always a conversation. A review starts only with the button under an answer.
  if (inTask) {
    // An answer during a task is not a new proposal; cards and Continue stay valid.
    await Promise.all(to.map(async (a) => {
      const res = await runAgent(a, '', P().free({ text }), { images, reply: 'answer' });
      if (res.status === 'ok') markSeen(w, a, images);
    }));
    return;
  }
  const dual = to.length === 2;
  await Promise.all(to.map((a) => runAgent(a, '', P().author({ text, me: a, dual }), { images })));
}

const OLD_PAGE = { sk: 'Stránka je zo staršej verzie DUO. Obnov ju.', en: 'This page is from an older DUO version. Reload it.' };

function onDecision(body) {
  const w = state.wf;
  const card = findMsg(String(body.id || ''));
  if (!w || !card || card.kind !== 'card') return 'decisionInvalid';

  if (card.ctype === 'decision') {
    if (card.picked || w.waiting !== 'decision' || w.cardId !== card.id) return 'decisionInvalid';
    if (!AGENTS.includes(body.value)) return 'invalidChoice';
    card.picked = body.value;
    upd(card);
    track(implement(w, body.value, stopAuto()));
    return null;
  }

  // All disputed points and the implementer are decided at once, so a choice can change until then.
  if (card.ctype === 'summary') {
    if (card.implementer || w.waiting !== 'summary' || w.cardId !== card.id) return 'decisionInvalid';
    // A page from before the update sends one point at a time. It does not know a new error key, so it gets the text.
    if (body.row !== undefined && body.rows === undefined) return OLD_PAGE[lang()];
    if (!AGENTS.includes(body.value)) return 'invalidChoice';
    const picks = new Map((Array.isArray(body.rows) ? body.rows : []).filter((x) => x && typeof x === 'object').map((x) => [String(x.row), x]));
    const chosen = [];
    // Rows picked earlier (chats saved by an older version) keep their choice.
    for (const row of card.rows.filter((r) => !r.picked)) {
      const x = picks.get(row.id);
      if (!x) return 'decideAll';
      if (x.value === 'cl' || x.value === 'cx') chosen.push([row, { by: x.value }]);
      else if (x.value === 'own' && typeof x.text === 'string' && str(x.text)) chosen.push([row, { by: 'own', text: str(x.text).slice(0, 4000) }]);
      else return 'decideAll';
    }
    for (const [row, d] of chosen) {
      row.picked = d.by;
      if (d.text) row.answer = d.text;
      const p = w.points.find((x) => x.id === row.id);
      if (p) { p.userDecision = d; p.open = false; }
    }
    card.implementer = body.value;
    upd(card);
    track(implement(w, body.value, stopAuto()));
    return null;
  }

  if (card.ctype === 'offer') {
    if (card.picked || w.offer !== card.id || body.value !== 'check') return 'decisionInvalid';
    card.picked = 'check';
    upd(card);
    w.offer = null;
    track(codeReview(w, stopAuto()));
    return null;
  }

  if (card.ctype === 'unchanged') {
    if (card.picked || w.waiting !== 'unchanged' || w.cardId !== card.id) return 'decisionInvalid';
    const answer = body.value === 'own' ? str(body.text).slice(0, 4000) : '';
    if (!answer && body.value !== 'review' && body.value !== 'end') return 'invalidChoice';
    card.picked = body.value;
    if (answer) card.answer = answer;
    upd(card);
    w.waiting = null;
    if (answer) {
      w.notes = [...(w.notes || []), answer];
      track(implement(w, w.implementer, stopAuto()));
    } else if (body.value === 'review') track(codeReview(w, stopAuto()));
    else { stopAuto(); state.wf = null; emitWf(); sys('endedNoChange'); }
    return null;
  }

  if (card.ctype === 'blocked') {
    if (card.picked || w.waiting !== 'blocked' || w.cardId !== card.id) return 'decisionInvalid';
    if (body.value === 'end') {
      card.picked = 'end';
      upd(card);
      w.waiting = null;
      delete w.base;
      stopAuto();
      // If something was already changed, offer a commit or a revert.
      if (w.files && w.files.length) track(finishWf(w));
      else { state.wf = null; emitWf(); sys('endedNoChange'); }
      return null;
    }
    const opt = card.options.find((o) => o.v === String(body.value));
    const answer = body.value === 'own' ? str(body.text).slice(0, 4000) : opt ? opt.label : '';
    if (!answer) return 'invalidChoice';
    card.picked = opt ? opt.v : 'own';
    card.answer = answer;
    upd(card);
    w.waiting = null;
    w.notes = [...(w.notes || []), lang() === 'en' ? `Question: ${card.question}\nAnswer: ${answer}` : `Otázka: ${card.question}\nOdpoveď: ${answer}`];
    track(card.phase === 'fix' ? fixStep(w, stopAuto()) : implement(w, w.implementer, stopAuto()));
    return null;
  }

  if (card.ctype === 'question') {
    if (w.waiting !== 'questions' || !(w.questions || []).includes(card.id) || card.picked) return 'decisionInvalid';
    const fids = card.fids || [card.fid];
    const related = w.triage.filter((x) => fids.includes(x.id));
    if (body.value === 'own' && str(body.text)) { card.picked = 'own'; card.answer = str(body.text).slice(0, 4000); }
    else {
      const opt = card.options.find((o) => o.v === String(body.value));
      if (!opt) return 'invalidChoice';
      card.picked = opt.v;
      card.answer = opt.label;
    }
    for (const t of related) t.answer = card.answer;
    upd(card);
    const all = w.questions.every((id) => { const c = findMsg(id); return c && c.picked; });
    if (all) track(fixStep(w, stopAuto())); else save();
    return null;
  }
  return 'invalidChoice';
}

async function onStop() {
  stopAuto();
  const any = anyBusy();
  await Promise.all(AGENTS.map(killAgent));
  if (state.wf && !state.wf.waiting && state.wf.step !== 'done') { state.wf.halted = true; emitWf(); }
  if (any) sys('stopped');
  save();
}

// Leaving the open chat: stops agents, saves it and opens the next one.
async function switchChat(next) {
  if (committing) return 'commitBusy';
  if (switching) return 'switching';
  switching = true;
  try {
    epoch++;
    await onStop();
    await Promise.all([...jobs]);
    saveNow();
    Object.assign(state, next);
    saveNow();
    emit(snapshot());
    return null;
  } finally { switching = false; }
}

// New chat: the current one stays in the history. The project stays.
async function newChat() {
  if (!state.messages.length) return null;
  return switchChat(emptyChat(state.project));
}

async function openChat(id) {
  if (id === state.id) return null;
  const chat = chats.has(id) ? readChat(id) : null;
  if (!chat) return 'chatMissing';
  return switchChat(chat);
}

// Search regardless of letter case and diacritics.
const plain = (t) => String(t || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
// Ids of chats whose user or agent messages contain the searched text.
function searchChats(query) {
  const q = plain(query).trim();
  const ids = new Set(chats.keys());
  if (state.messages.length) ids.add(state.id);
  return [...ids].filter((id) => {
    const c = id === state.id ? state : readChat(id);
    return !!c && c.messages.some((m) => (m.kind === 'user' || m.kind === 'agent') && plain(m.text).includes(q));
  });
}

// Deletes a chat from the history together with its images.
async function deleteChat(id) {
  const open = id === state.id && state.messages.length > 0;
  if (!open && !chats.has(id)) return 'chatMissing';
  if (id === state.id) {
    const err = await switchChat(emptyChat(state.project));
    if (err) return err;
  }
  const meta = chats.get(id);
  if (!meta) return null;
  fs.rmSync(chatPath(id), { force: true });
  chats.delete(id);
  try { for (const n of fs.readdirSync(UNDO_DIR)) if (n.startsWith(id + '-')) dropUndo(n); } catch { /* no backups */ }
  const used = new Set([...chats.values()].flatMap((c) => c.images));
  for (const img of meta.images) if (IMG_NAME.test(img) && !used.has(img)) fs.rmSync(imagePath(img), { force: true });
  emitChats();
  return null;
}

// Native folder picker. Returns a path, null when cancelled, or an error.
let picking = false;
function pickFolder() {
  if (process.env.DUO_FAKE_PICK != null) return Promise.resolve({ path: process.env.DUO_FAKE_PICK || null });
  const command = pickerCommand(state.project, lang() === 'en' ? 'Choose the project folder' : 'Vyber priečinok projektu');
  if (!command) return Promise.resolve({ error: 'pickerUnsupported' });
  return new Promise((resolve) => {
    execFile(command.file, command.args, { ...command.options, timeout: 10 * 60 * 1000 }, (e, out, err) => {
      if (e) {
        if (/-128|cancel/i.test(String(err || e.message))) return resolve({ path: null });
        return resolve({ error: 'pickerFail' });
      }
      const selected = String(out).trim();
      resolve({ path: selected ? path.resolve(selected) : null });
    });
  });
}

// Opens Terminal in the folder of the open project.
function openTerminal() {
  if (!fs.existsSync(state.project)) return Promise.resolve('folderMissing');
  if (process.env.DUO_FAKE_TERMINAL) { fs.writeFileSync(process.env.DUO_FAKE_TERMINAL, state.project); return Promise.resolve(null); }
  const command = terminalCommand(state.project);
  if (!command) return Promise.resolve('terminalUnsupported');
  return new Promise((resolve) => execFile(command.file, command.args, { ...command.options, timeout: 15000 }, (e) => resolve(e ? 'terminalFail' : null)));
}

async function setProject(p) {
  if (committing) return 'commitBusy';
  // An empty or relative path would point to DUO's own folder.
  const typed = untilde(str(p));
  if (!path.isAbsolute(typed)) return 'folderMissing';
  const abs = path.resolve(typed);
  let st;
  try { st = fs.statSync(abs); } catch { return 'folderMissing'; }
  if (!st.isDirectory()) return 'notFolder';
  if (abs === state.project) return null;
  // A chat belongs to one project: for a new project, a chat in progress starts a new one.
  if (state.messages.length) return switchChat(emptyChat(abs));
  state.project = abs;
  state.sessions = { cl: null, cx: null };
  emit({ t: 'project', project: abs, projectLabel: tilde(abs) });
  save();
  return null;
}

function fail(e) {
  process.stderr.write('DUO: ' + (e && e.stack || e) + '\n');
  sys('internalError', { msg: String(e && e.message || e) });
  const w = state.wf;
  if (w && !w.waiting && w.step !== 'done' && w.step !== 'proposal') { w.halted = true; emitWf(); }
}

// ---------------------------------------------------------------------------
// Project panel: file tree and uncommitted changes. Read only.

const MAX_FILES = 5000;
const MAX_DIFF_ROWS = 2000;
const MAX_FILE_BYTES = 1e6;

// Repository configuration must not run commands or write to the index while reading.
function gitRead(args) {
  return new Promise((r) => execGit(['--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args], { cwd: state.project, windowsHide: true, env: { ...childEnv(), GIT_OPTIONAL_LOCKS: '0' }, maxBuffer: 16e6, timeout: 15000 }, (e, out) => r(e ? null : out)));
}
const zList = (out) => String(out || '').split('\0').filter(Boolean);
const DIFF_FLAGS = ['--relative', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color'];

// A regular project file that is neither binary nor too large.
function readText(rel) {
  try {
    const p = path.join(state.project, rel);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return { text: fs.readlinkSync(p) };
    if (!st.isFile()) return {};
    if (st.size > MAX_FILE_BYTES) return { big: true };
    const buf = fs.readFileSync(p);
    return buf.includes(0) ? { binary: true } : { text: buf.toString('utf8') };
  } catch { return {}; }
}
const textLines = (t) => (t ? t.replace(/\n$/, '').split('\n') : []);

// { path → { status: 'M'|'A'|'D', add, del } }
async function gitChanges() {
  const map = new Map();
  const head = await gitRead(['rev-parse', '--verify', '-q', 'HEAD']);
  if (head !== null) {
    const names = zList(await gitRead(['diff', ...DIFF_FLAGS, '--name-status', '-z', 'HEAD']));
    for (let i = 0; i + 1 < names.length; i += 2) map.set(names[i + 1], { status: names[i] === 'A' || names[i] === 'D' ? names[i] : 'M', add: 0, del: 0 });
    for (const row of zList(await gitRead(['diff', ...DIFF_FLAGS, '--numstat', '-z', 'HEAD']))) {
      const m = row.match(/^(\d+|-)\t(\d+|-)\t([\s\S]+)$/);
      if (m && map.has(m[3])) Object.assign(map.get(m[3]), { add: Number(m[1]) || 0, del: Number(m[2]) || 0 });
    }
  }
  // New files (and all of them in a repository without commits).
  const fresh = zList(await gitRead(['ls-files', '-z', '--others', ...(head === null ? ['--cached'] : []), '--exclude-standard']));
  fresh.slice(0, MAX_FILES).forEach((f, i) => map.set(f, { status: 'A', add: i < 300 ? textLines(readText(f).text).length : 0, del: 0 }));
  return map;
}

// A path from a request must stay inside the project folder.
function insideProject(rel) {
  const abs = path.resolve(state.project, rel);
  return isInside(state.project, abs) ? abs : null;
}

// In git the whole file list (without ignored ones), otherwise only the content of one folder.
async function listFiles(dir) {
  const project = state.project;
  if (!fs.existsSync(project)) return { error: 'folderMissing' };
  const tracked = await gitRead(['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (tracked !== null) {
    const changes = await gitChanges();
    const all = [...new Set([...zList(tracked), ...changes.keys()])];
    if (all.length) {
      // Changed files must not be lost when truncating.
      all.sort((a, b) => changes.has(b) - changes.has(a) || (a < b ? -1 : 1));
      return { project, git: true, truncated: all.length > MAX_FILES, files: all.slice(0, MAX_FILES).map((p) => ({ path: p, ...changes.get(p) })) };
    }
  }
  const abs = insideProject(dir);
  if (!abs) return { error: 'invalidChoice' };
  let entries = [];
  try {
    // A link to a folder outside the project is not opened.
    const real = fs.realpathSync(abs), root = fs.realpathSync(project);
    if (!isInside(root, real)) return { error: 'invalidChoice' };
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch { /* unreadable folder */ }
  const files = entries
    .filter((e) => e.name !== '.git' && e.name !== '.DS_Store')
    .slice(0, MAX_FILES)
    .map((e) => ({ path: dir ? dir + '/' + e.name : e.name, dir: e.isDirectory() || undefined }));
  return { project, git: false, dir, truncated: entries.length > MAX_FILES, files };
}

// Diff rows: [kind ('@', '+', '-', ' '), line number, text].
async function fileDiff(rel) {
  if (!rel || !insideProject(rel)) return { error: 'invalidChoice' };
  const change = (await gitChanges()).get(rel);
  if (!change) return { error: 'invalidChoice' };
  const rows = [];
  const out = { path: rel, ...change, rows };
  const untracked = zList(await gitRead(['ls-files', '-z', '--others', '--exclude-standard', '--', rel])).includes(rel);
  const patchText = untracked ? null : await gitRead(['diff', ...DIFF_FLAGS, 'HEAD', '--', rel]);
  if (patchText === null) {
    const f = readText(rel);
    if (f.binary || f.big) return { ...out, binary: !!f.binary, big: !!f.big };
    textLines(f.text).forEach((t, i) => rows.push(['+', i + 1, t]));
  } else {
    if (/^Binary files /m.test(patchText)) return { ...out, binary: true };
    let a = 0, b = 0, inHunk = false;
    for (const line of textLines(patchText)) {
      const h = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
      if (h) { a = Number(h[1]); b = Number(h[2]); inHunk = true; rows.push(['@', '', line]); continue; }
      if (!inHunk || line.startsWith('\\')) continue;
      const k = line[0], t = line.slice(1);
      if (k === '+') rows.push(['+', b++, t]);
      else if (k === '-') rows.push(['-', a++, t]);
      else { rows.push([' ', b++, t]); a++; }
    }
  }
  if (rows.length > MAX_DIFF_ROWS) { rows.length = MAX_DIFF_ROWS; out.truncated = true; }
  return out;
}

// ---------------------------------------------------------------------------
// CLI versions

function version(agent) {
  return new Promise((resolve) => {
    const env = childEnv();
    let command;
    try { command = cliCommand(BIN[agent], env); }
    catch { return resolve({ ok: false, version: null }); }
    try {
      execFile(command.file, [...command.args, '--version'], { env, windowsHide: true, timeout: 15000 }, (e, out, err) => {
        if (e && e.code === 'ENOENT') return resolve({ ok: false, version: null });
        const s = String(out || err || '');
        const m = s.match(/\d+\.\d+\.\d+[\w.-]*/);
        resolve({ ok: !e || !!m, version: m ? m[0] : null });
      });
    } catch { resolve({ ok: false, version: null }); }
  });
}

// ---------------------------------------------------------------------------
// Icons

function fetchText(url, depth = 0) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'duo-local-app' }, timeout: 8000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && depth < 3) {
        res.resume();
        return resolve(fetchText(new URL(res.headers.location, url).toString(), depth + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { d += c; if (d.length > 100000) req.destroy(new Error('file too large')); });
      res.on('end', () => resolve(d));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function ensureIcons() {
  if (process.env.DUO_NO_ICONS) return;
  fs.mkdirSync(ICON_DIR, { recursive: true });
  let got = false;
  for (const [name, url] of Object.entries(ICON_SOURCES)) {
    const file = path.join(ICON_DIR, name + '.svg');
    if (fs.existsSync(file)) continue;
    try {
      let svg = (await fetchText(url)).trim();
      if (!/^<svg[\s>][\s\S]*<\/svg>$/i.test(svg) || /<script|on\w+\s*=/i.test(svg)) throw new Error('invalid SVG');
      svg = svg.replace(/<svg(?![^>]*\sfill=)/i, '<svg fill="#ffffff"');
      fs.writeFileSync(file, svg);
      got = true;
    } catch { /* fallback: a letter in a circle */ }
  }
  if (got) emit({ t: 'icons', icons: icons() });
}

// ---------------------------------------------------------------------------
// HTTP

const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

function send(res, code, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(data);
}

function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { d += c; if (d.length > limit) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}

const CSP = "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function handler(req, res) {
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { error: 'forbidden' });
  if (!ALLOWED_HOSTS.has(String(req.headers.host || ''))) return send(res, 403, { error: 'forbidden' });

  let url;
  try { url = new URL(req.url, `http://${HOST}:${PORT}`); } catch { return send(res, 400, { error: 'bad request' }); }
  const p = url.pathname;

  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(path.join(PUB, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff' });
      return res.end(html);
    }
    if (req.method === 'GET' && p.startsWith('/uploads/')) {
      const id = p.slice('/uploads/'.length);
      if (!IMG_NAME.test(id) || !fs.existsSync(imagePath(id))) return send(res, 404, { error: 'not found' });
      const type = Object.keys(IMG_TYPES).find((k) => id.endsWith('.' + IMG_TYPES[k]));
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
      return res.end(fs.readFileSync(imagePath(id)));
    }
    if (req.method === 'GET' && /^\/icons\/(claude|codex)\.svg$/.test(p)) {
      const f = path.join(ICON_DIR, path.basename(p));
      if (!fs.existsSync(f)) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
      return res.end(fs.readFileSync(f));
    }
    if (req.method === 'GET' && p === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (req.method === 'GET' && p === '/logo.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      return res.end(fs.readFileSync(path.join(PUB, 'logo.svg')));
    }
    if (req.method === 'GET' && /^\/fonts\/(Geist|GeistMono)-Variable\.woff2$/.test(p)) {
      res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'max-age=604800', 'X-Content-Type-Options': 'nosniff' });
      return res.end(fs.readFileSync(path.join(PUB, 'fonts', path.basename(p))));
    }
    if (req.method === 'GET' && p === '/api/health') {
      const [cl, cx] = await Promise.all([version('cl'), version('cx')]);
      return send(res, 200, { claude: cl, codex: cx });
    }
    if (req.method === 'GET' && p === '/api/state') return send(res, 200, snapshot());
    if (req.method === 'GET' && (p === '/api/files' || p === '/api/diff')) {
      const r = p === '/api/files' ? await listFiles(url.searchParams.get('dir') || '') : await fileDiff(url.searchParams.get('path') || '');
      return send(res, r.error ? 400 : 200, r);
    }
    if (req.method === 'GET' && p === '/api/search') {
      const q = str(url.searchParams.get('q')).slice(0, 200);
      return send(res, 200, { ids: q ? searchChats(q) : [] });
    }
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`retry: 1500\ndata: ${JSON.stringify(snapshot())}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return;
    }
    if (req.method === 'POST') {
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { error: 'json' });
      const body = await readBody(req, p === '/api/upload' ? 15e6 : 1e6);
      // No changes are accepted while switching chats, so they do not end up in the wrong chat.
      if (switching && !['/api/upload', '/api/lang', '/api/stop'].includes(p)) return send(res, 409, { error: 'switching' });
      // While a commit, push or revert runs, further git commands must stay in the same project.
      if (committing && !['/api/upload', '/api/lang', '/api/stop'].includes(p)) return send(res, 409, { error: 'commitBusy' });
      if (p === '/api/message') {
        const to = Array.isArray(body.to) ? AGENTS.filter((a) => body.to.includes(a)) : [];
        const images = Array.isArray(body.images) ? body.images.map(String).filter((id) => IMG_NAME.test(id) && fs.existsSync(imagePath(id))).slice(0, MAX_IMAGES) : [];
        const text = str(body.text).slice(0, 100000) || (images.length ? (lang() === 'en' ? 'Look at the image.' : 'Pozri sa na obrázok.') : '');
        if (!text || !to.length) return send(res, 400, { error: 'missingText' });
        if (body.project && path.resolve(untilde(str(body.project))) !== state.project) {
          const err = await setProject(body.project);
          if (err) return send(res, 400, { error: err });
        }
        track(onMessage(text, to, images));
        return send(res, 200, { ok: true });
      }
      if (p === '/api/upload') {
        const m = /^data:([a-z/]+);base64,(.+)$/s.exec(str(body.data));
        const ext = m && IMG_TYPES[m[1]];
        if (!ext) return send(res, 400, { error: 'imageType' });
        const buf = Buffer.from(m[2], 'base64');
        if (!buf.length || buf.length > MAX_IMAGE_BYTES) return send(res, 400, { error: 'imageTooBig' });
        const id = crypto.randomBytes(12).toString('hex') + '.' + ext;
        fs.mkdirSync(UPLOAD_DIR, { recursive: true });
        fs.writeFileSync(imagePath(id), buf);
        return send(res, 200, { ok: true, id });
      }
      if (p === '/api/decision') {
        const err = onDecision(body);
        return err ? send(res, 409, { error: err }) : send(res, 200, { ok: true });
      }
      if (p === '/api/stop') { await onStop(); return send(res, 200, { ok: true }); }
      if (p === '/api/lang') {
        if (!LANGS.includes(body.lang)) return send(res, 400, { error: 'invalidChoice' });
        state.lang = body.lang;
        save();
        emit({ t: 'lang', lang: state.lang });
        return send(res, 200, { ok: true, lang: state.lang });
      }
      if (p === '/api/new' || p === '/api/open' || p === '/api/delete') {
        const id = str(body.id);
        const err = await (p === '/api/new' ? newChat() : p === '/api/open' ? openChat(id) : deleteChat(id));
        return err ? send(res, 409, { error: err }) : send(res, 200, { ok: true });
      }
      if (p === '/api/commit' || p === '/api/push' || p === '/api/undo') {
        const r = await (p === '/api/push' ? pushDone(body.id) : p === '/api/undo' ? undoDone(body.id) : commitDone(body.id, body.message, body.push === true));
        return send(res, r.error ? 409 : 200, r);
      }
      if (p === '/api/fresh') {
        const err = setFresh(body.id, body.on === true);
        return err ? send(res, 409, { error: err }) : send(res, 200, { ok: true });
      }
      if (p === '/api/review' || p === '/api/implement') {
        const err = await startFrom(body.id, p === '/api/implement');
        return err ? send(res, 409, { error: err }) : send(res, 200, { ok: true });
      }
      if (p === '/api/resume') {
        const err = await resumeWf();
        return err ? send(res, 409, { error: err }) : send(res, 200, { ok: true });
      }
      // Wait for an agent that has been silent for a long time.
      if (p === '/api/wait') {
        const m = findMsg(str(body.id));
        if (!m || m.kind !== 'agent' || m.status !== 'running' || !running[m.agent]) return send(res, 409, { error: 'decisionInvalid' });
        running[m.agent].arm();
        return send(res, 200, { ok: true });
      }
      if (p === '/api/terminal') {
        const err = await openTerminal();
        return err ? send(res, 400, { error: err }) : send(res, 200, { ok: true });
      }
      if (p === '/api/pick') {
        if (picking) return send(res, 409, { error: 'pickerOpen' });
        picking = true;
        let r;
        try { r = await pickFolder(); } finally { picking = false; }
        if (r.error) return send(res, 501, { error: r.error });
        if (!r.path) return send(res, 200, { ok: true, cancelled: true });
        const err = await setProject(r.path);
        return err ? send(res, 400, { error: err }) : send(res, 200, { ok: true, project: state.project, projectLabel: tilde(state.project) });
      }
      if (p === '/api/project') {
        const err = await setProject(body.path);
        return err ? send(res, 400, { error: err }) : send(res, 200, { ok: true, project: state.project, projectLabel: tilde(state.project) });
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: e.message });
  }
}

// ---------------------------------------------------------------------------
// Start

function openBrowser(url) {
  if (process.env.DUO_NO_OPEN) return;
  const command = browserCommand(url);
  try {
    const proc = spawn(command.file, command.args, { ...command.options, stdio: 'ignore', detached: true });
    proc.on('error', () => {}); // A missing desktop launcher must not crash the server.
    proc.unref();
  } catch { /* no browser */ }
}

// End agent trees on Windows and detached process groups on macOS.
function killRunning() {
  for (const a of AGENTS) {
    const run = running[a];
    if (run) killTree(run.proc);
  }
}
function shutdown() {
  killRunning();
  saveNow();
  process.exit(0);
}

if (require.main === module) {
  loadState();
  const server = http.createServer((req, res) => {
    handler(req, res).catch((e) => { process.stderr.write('DUO: request: ' + e.message + '\n'); res.destroy(); });
  });
  const url = `http://${HOST}:${PORT}`;
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.log(`DUO is already running at ${url}`);
      openBrowser(url);
      process.exit(0);
    }
    console.error('DUO: could not start the server: ' + e.message);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    console.log(`DUO is running at ${url}  (Ctrl+C)`);
    openBrowser(url);
    ensureIcons().catch(() => {});
  });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
  // A parent launcher/test can request a graceful shutdown on Windows, where
  // ChildProcess.kill() forcibly terminates Node without running signal handlers.
  if (process.send) {
    process.on('message', (message) => { if (message === 'shutdown') shutdown(); });
    process.on('disconnect', shutdown);
  }
  process.on('exit', killRunning);
  // Output is no longer possible after the Terminal window is closed.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
}

module.exports = { parseDuo, stripDuo, buildArgs, claudeActivity, commandActivity, PROMPTS };
