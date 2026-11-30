#!/usr/bin/env node
'use strict';
// Test stand-in for `claude` and `codex`. Prints sample JSON events.
// Environment: DUO_FAKE_CTRL (JSON file {scenario, delay}) or DUO_FAKE_SCENARIO
// (agree|converge|stuck|invalid|cxfail|nologin|nochange|ask|askfix|noblock|unfixed|nofix|skiphigh),
// DUO_FAKE_DELAY (ms), DUO_FAKE_LOG (file recording the calls).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const tool = process.argv[2] === 'codex' ? 'codex' : 'claude';
const args = process.argv.slice(3);
let ctrl = {};
try { ctrl = JSON.parse(fs.readFileSync(process.env.DUO_FAKE_CTRL, 'utf8')); } catch { /* defaults */ }
const scenario = ctrl.scenario || process.env.DUO_FAKE_SCENARIO || 'agree';
const delay = Number(ctrl.delay ?? process.env.DUO_FAKE_DELAY) || 0;

if (args.includes('--version')) {
  console.log(tool === 'claude' ? '9.9.1 (Claude Code)' : 'codex-cli 0.99.0');
  process.exit(0);
}

const prompt = args[args.length - 1];
let write, sid;
if (tool === 'claude') {
  write = args.includes('--permission-mode') && args[args.indexOf('--permission-mode') + 1] === 'acceptEdits';
  sid = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
} else {
  write = args[args.indexOf('--sandbox') + 1] === 'workspace-write';
  sid = args.includes('resume') ? args[args.indexOf('resume') + 1] : null;
}

const role =
  /nemala platný blok duo|did not have a valid duo block/.test(prompt) ? 'repair' :
  /Ak je to úloha pre projekt|If this is a task for the project/.test(prompt) ? 'author' :
  /v roli POSUDZOVATEĽ|in the role REVIEWER/.test(prompt) ? 'review' :
  /v roli DISKUSIA|in the role DISCUSSION/.test(prompt) ? 'discuss' :
  /v roli CODE REVIEWER|in the role CODE REVIEWER/.test(prompt) ? 'codereview' :
  /posúdil tvoje zmeny|reviewed your changes/.test(prompt) ? 'triage' :
  /v roli KONTROLA OPRÁV|in the role FIX CHECK/.test(prompt) ? 'recheck' :
  /Oprav tieto nálezy|odpovedal na tvoje otázky|Fix these findings|answered your questions/.test(prompt) ? 'fix' :
  /v roli IMPLEMENTUJÚCI|in the role IMPLEMENTER/.test(prompt) ? 'implement' : 'free';

if (process.env.DUO_FAKE_LOG) {
  fs.appendFileSync(process.env.DUO_FAKE_LOG, JSON.stringify({ tool, role, write, sid, args: args.slice(0, -1), prompt, cwd: process.cwd(), pid: process.pid }) + '\n');
}

if (scenario === 'nologin') {
  if (tool === 'claude') { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' })); process.exit(1); }
  process.stderr.write('ERROR: 401 Unauthorized, please run codex login\n');
  process.exit(1);
}

if (scenario === 'cxfail' && tool === 'codex' && role === 'author') {
  process.stderr.write('simulated failure');
  process.exit(1);
}

// Answers in English to English instructions.
const EN = /Write in English|in English\.|did not have a valid duo block/.test(prompt);
// pretty: nice Slovak content for the README screenshots (tests use short texts).
const PRETTY = !!ctrl.pretty;
const L = (sk, en, skPretty) => (EN ? en : PRETTY && skPretty !== undefined ? skPretty : sk);

const duo = (o) => '```duo\n' + JSON.stringify(o) + '\n```';
// State of the agent's work.
const done = '\n\n' + duo({ status: 'done' });
const ask = () => '\n\n' + duo({ status: 'question', question: L('Ktorý formát?', 'Which format?'), options: ['CSV', 'JSON'] });
const ids = [...prompt.matchAll(/^- (P\d+) /gm)].map((m) => m[1]);

function answer() {
  // say: fixed answer text (display test).
  if (ctrl.say) return { text: ctrl.say };
  switch (role) {
    case 'author':
      // kind: marks the answer as a proposal, question or ordinary answer.
      if (ctrl.kind) return { text: L('Ktorú možnosť chceš?', 'Which option do you want?') + '\n\n' + duo({ kind: ctrl.kind }) };
      return { acts: [['Read', { file_path: path.join(process.cwd(), 'src/app.js') }], ['Grep', { pattern: 'export' }]], text: L('## Návrh: export do CSV\n\n- Autor: ' + tool + '\n- Nový endpoint `GET /export`\n- **Stĺpce**: číslo, dátum\n\n| A | B |\n|---|---|\n| 1 | <b>x</b> |', '## Invoice export to CSV\n\n- New endpoint `GET /api/invoices/export?from=&to=`\n- Stream rows from the database into the response\n- **Columns**: number, date, customer, amount, VAT, status\n- Tests for the date filter and an empty result', '## Export faktúr do CSV\n\n- Nový endpoint `GET /api/invoices/export?from=&to=`\n- Riadky z databázy streamovať priamo do odpovede\n- **Stĺpce**: číslo, dátum, odberateľ, suma, DPH, stav\n- Testy pre filter dátumu a prázdny výsledok') };
    case 'review':
      if (scenario === 'agree') return { text: L('Návrh je v poriadku.', 'The proposal is fine.') + '\n\n' + duo({ verdict: 'agree', points: [{ id: 'P1', title: 'Endpoint', status: 'agree', position: L('Súhlasím.', 'I agree.') }] }) };
      if (scenario === 'invalid') return { text: L('Posudok bez platného bloku.', 'Review without a valid block.') + '\n\n```duo\n{"verdict": "disagree", points: [}\n```' };
      return { text: L('Až na dva body je to v poriadku:', 'It is fine except for two points:', 'Návrh je v poriadku, až na dva body:') + '\n\n' + duo({ verdict: 'disagree', points: [
        { id: 'P1', title: L('Pamäť', 'Memory'), status: 'disagree', position: L('Treba streamovať.', 'With 184k invoices, the result must be streamed row by row.', 'Pri 184 tis. faktúrach treba výsledok streamovať po riadkoch.'), reason: L('Inak dôjde pamäť.', 'Otherwise the server runs out of memory.', 'Inak serveru dôjde pamäť.') },
        { id: 'P2', title: L('Formát CSV', 'CSV format'), status: 'disagree', position: L('Oddeľovač ; a BOM.', 'Excel expects the ; delimiter and UTF-8 with BOM.', 'Slovenský Excel čaká oddeľovač ; a UTF-8 s BOM.') },
        { id: 'P3', title: L('Stĺpce', 'Columns'), status: 'agree', position: L('Súhlasím.', 'I agree.') }] }) };
    case 'discuss': {
      let pts;
      if (scenario === 'stuck') pts = ids.map((id) => ({ id, title: id, status: 'disagree', position: L(`${tool} trvá na svojom (${id}).`, tool === 'claude' ? (id === 'P1' ? 'Keep the simple query, pagination is enough.' : 'Use RFC 4180 with a comma.') : (id === 'P1' ? 'Stream rows with a database cursor.' : 'Default to ; and BOM for Excel.'), tool === 'claude' ? (id === 'P1' ? 'Stačí jednoduchý dotaz so stránkovaním.' : 'Štandard RFC 4180 s čiarkou.') : (id === 'P1' ? 'Streamovať riadky cez kurzor databázy.' : 'Predvolene ; a BOM pre Excel.')), reason: L(`${tool} má dôvod (${id}).`, tool === 'claude' ? (id === 'P1' ? 'The export runs rarely and pages keep the code simple.' : 'RFC 4180 is what every CSV parser reads.') : (id === 'P1' ? 'Each page of 184k invoices still sits in memory at once.' : 'Excel with a Slovak locale opens a comma file as one column.'), tool === 'claude' ? (id === 'P1' ? 'Export beží zriedka a stránkovanie drží kód jednoduchý.' : 'RFC 4180 prečíta každý CSV parser.') : (id === 'P1' ? 'Aj stránka zo 184 tis. faktúr je naraz v pamäti.' : 'Excel so slovenským nastavením otvorí súbor s čiarkou ako jeden stĺpec.')) }));
      else if (tool === 'claude') pts = ids.map((id) => ({ id, title: id, status: id === 'P1' ? 'agree' : 'disagree', position: id === 'P1' ? L('Súhlasím, stream.', 'Agreed, stream it.') : L('Radšej čiarka.', 'A comma is better.') }));
      else pts = ids.map((id) => ({ id, title: id, status: 'agree', position: L('Kompromis: ; predvolene.', 'Compromise: ; by default.') }));
      return { acts: [['Read', { file_path: 'README.md' }]], text: duo({ verdict: pts.every((p) => p.status === 'agree') ? 'agree' : 'disagree', points: pts }) };
    }
    case 'implement':
      // nochange: without an answer from the user it only asks and changes nothing.
      if (scenario === 'nochange' && !prompt.includes('ANSWER')) return { text: L('Môžem obnoviť súbory?', 'May I restore the files?') + done };
      // Random content, so every implementation means a change.
      // touch: only overwrites the given files.
      // chmod: changes only file permissions.
      if (write && ctrl.chmod) { for (const f of ctrl.chmod) fs.chmodSync(path.join(process.cwd(), f), 0o755); }
      else if (write && ctrl.touch) { for (const f of ctrl.touch) fs.writeFileSync(path.join(process.cwd(), f), crypto.randomUUID() + '\n'); }
      else if (write) fs.writeFileSync(path.join(process.cwd(), 'impl.txt'), `riadok 1\nriadok 2 ${crypto.randomUUID()}\n`);
      // ask: changes something and also asks; noblock: forgets the status block.
      return { acts: [['Write', { file_path: path.join(process.cwd(), 'impl.txt') }], ['Bash', { command: 'npm test' }]], text: L('Hotovo. Testy: 3 z 3 prešli.', 'Done. The export streams row by row. Tests: 14 of 14 passed.', 'Hotovo. Export streamuje po riadkoch. Testy: 14 z 14 prešlo.') + (scenario === 'ask' && !prompt.includes('ANSWER') ? ask() : scenario === 'noblock' ? '' : done) };
    case 'codereview':
      return { acts: [['Bash', { command: 'git status' }], ['Bash', { command: 'git diff' }]], text: L('Našiel som 3 veci:', 'I found 3 things:') + '\n\n' + duo({ findings: [
        { id: 'F1', severity: 'high', file: 'impl.txt', line: 1, title: L('Úvodzovky', 'Quotes in the note field', 'Úvodzovky v poli „poznámka“'), text: L('Chýba escapovanie.', 'A value with ; or a quote breaks the row.', 'Hodnota s ; alebo úvodzovkou rozbije riadok.') },
        { id: 'F2', severity: 'low', file: 'impl.txt', line: 2, title: L('Názov', 'File name', 'Názov súboru'), text: L('Chýba dátum.', 'The date range is missing.', 'Chýba v ňom rozsah dátumov.') },
        { id: 'F3', severity: 'medium', file: '', line: 0, title: 'Limit', text: L('Limit 10 000 riadkov.', 'Limit the export to 10,000 rows.', 'Odporúčam obmedziť export na 10 000 riadkov.') }] }) };
    case 'triage':
      if (scenario === 'skiphigh') return { text: duo({ triage: ['F1', 'F2', 'F3'].map((id) => ({ id, decision: 'skip', reason: 'Nie je to chyba.' })) }) };
      if (scenario === 'nochange') {
        const same = { decision: 'ask', reason: 'x', question: 'Obnoviť?', options: ['Áno', 'Nie'] };
        return { text: duo({ triage: [{ id: 'F1', ...same }, { id: 'F2', ...same }, { id: 'F3', ...same, question: 'Iná otázka?' }] }) };
      }
      return { text: duo({ triage: [
        { id: 'F1', decision: 'fix', reason: L('Relevantné.', 'Relevant – escaping is missing.', 'Relevantné – chýba escapovanie.') },
        { id: 'F2', decision: 'skip', reason: L('Názov už má dátum.', 'The name already has the period.', 'Názov už obsahuje obdobie.') },
        { id: 'F3', decision: 'ask', reason: L('V rozpore s dohodou.', 'Conflicts with the agreement – stream without a limit.', 'V rozpore s dohodou – stream bez limitu.'), question: L('Má mať export limit?', 'Codex recommends a 10,000 row limit; we agreed on a stream without a limit. Which one?', 'Codex odporúča limit 10 000 riadkov, dohodli sme sa na streame bez limitu. Ako to má byť?'), options: L(['Bez limitu', 'Limit 10 000'], ['No limit', 'Limit 10,000 rows'], ['Bez limitu', 'Limit 10 000 riadkov']) }] }) };
    case 'fix':
      if (write && scenario !== 'nofix') fs.appendFileSync(path.join(process.cwd(), 'impl.txt'), 'oprava\n');
      return { acts: [['Edit', { file_path: path.join(process.cwd(), 'impl.txt') }]], text: L('Opravené F1. Testy prešli.', 'Fixed F1 (RFC 4180 escaping, test added). Tests: 15 of 15 passed.', 'Opravené F1 (escapovanie podľa RFC 4180, pridaný test). Testy: 15 z 15 prešlo.') + (scenario === 'askfix' && !prompt.includes('ANSWER') ? ask() : done) };
    case 'recheck':
      return { text: duo({ findings: scenario === 'unfixed' ? [{ id: 'F1', severity: 'high', file: 'impl.txt', line: 1, title: L('Úvodzovky', 'Quotes'), text: L('Stále chýba escapovanie.', 'Escaping is still missing.') }] : [] }) };
    case 'repair':
      if (prompt.includes('"status":')) return { text: scenario === 'noblock' ? L('Stále bez bloku.', 'Still no block.') : duo({ status: 'done' }) };
      return { text: scenario === 'invalid' ? L('Stále bez bloku.', 'Still no block.') : duo({ verdict: 'agree', points: [] }) };
    default:
      return { text: L('Odpoveď na voľnú správu.', 'Answer to a free message.') };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

(async () => {
  const a = answer();
  const session = sid || crypto.randomUUID();
  if (tool === 'claude') {
    out({ type: 'system', subtype: 'init', session_id: session, tools: [], model: 'claude-opus-5-5' });
    for (const [name, input] of a.acts || []) {
      await sleep(delay);
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name, input }] }, session_id: session });
      out({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } });
    }
    await sleep(delay);
    out({ type: 'assistant', message: { content: [{ type: 'text', text: a.text }] }, session_id: session });
    out({ type: 'rate_limit_event' });
    out({ type: 'result', subtype: 'success', is_error: false, result: a.text, session_id: session, usage: { input_tokens: 4, cache_creation_input_tokens: 2400, cache_read_input_tokens: 22000, output_tokens: 650 } });
  } else {
    // Session log with the model, as codex writes it (only into the test CODEX_HOME).
    if (process.env.CODEX_HOME) {
      const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '01', '01');
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, `rollout-2026-01-01T00-00-00-${session}.jsonl`), JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.1-sol' } }) + '\n');
    }
    out({ type: 'thread.started', thread_id: session });
    out({ type: 'item.completed', item: { id: 'w', type: 'error', message: 'deprecated config warning' } });
    out({ type: 'turn.started' });
    for (const [name, input] of a.acts || []) {
      await sleep(delay);
      if (name === 'Write' || name === 'Edit') {
        out({ type: 'item.completed', item: { id: 'f', type: 'file_change', changes: [{ path: input.file_path, kind: name === 'Write' ? 'add' : 'update' }], status: 'completed' } });
      } else {
        const cmd = name === 'Bash' ? input.command : name === 'Read' ? 'cat ' + input.file_path : 'rg ' + input.pattern;
        out({ type: 'item.started', item: { id: 'c', type: 'command_execution', command: `/bin/zsh -lc '${cmd}'`, status: 'in_progress' } });
        out({ type: 'item.completed', item: { id: 'c', type: 'command_execution', command: `/bin/zsh -lc '${cmd}'`, aggregated_output: '', exit_code: 0, status: 'completed' } });
      }
    }
    await sleep(delay);
    out({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: a.text } });
    // Total for the session, as codex reports it.
    const store = (process.env.DUO_FAKE_CTRL || path.join(require('os').tmpdir(), 'duo-fake')) + '.turns.json';
    let turns = {};
    try { turns = JSON.parse(fs.readFileSync(store, 'utf8')); } catch { /* first turn */ }
    const n = (turns[session] = (turns[session] || 0) + 1);
    fs.writeFileSync(store, JSON.stringify(turns));
    out({ type: 'turn.completed', usage: { input_tokens: 31000 * n, cached_input_tokens: 24000 * n, output_tokens: 480 * n } });
  }
})();
