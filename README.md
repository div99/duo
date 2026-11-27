# DUO

**English** | [Slovensky](README.sk.md)

**One chat for Claude Code and Codex.** Pick who you write to with an icon. One agent proposes a solution, the other reviews it, they discuss the disputed points – and you decide. Then one implements, the other does a code review, and the findings get fixed.

A local web app for macOS. No API keys (it uses the subscription login of both CLIs), no dependencies, runs only on `127.0.0.1`.

![Discussion and decision](docs/en-decision-desktop-light.png)

<p>
  <img src="docs/en-question-desktop-dark.png" width="64%" alt="Dark mode – a question from the implementer">
  <img src="docs/en-done-mobile-light.png" width="26%" alt="Mobile view">
</p>

## Features

- **Two agents in one thread** – [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (`claude`) and [Codex CLI](https://github.com/openai/codex) (`codex`). Send a message to one or both.
- **Plain chat first** – a message to an agent is always an ordinary conversation. You start the collaboration with the **Ask … to review** button under an answer.
- **Mutual review** – the reviewer splits its comments into points with the status *agree* / *disagree*.
- **Automatic discussion** – the agents discuss only the disputed points, at most 3 rounds. What stays open, you decide in a summary.
- **Implementation, code review, fixes** – the other agent checks `git diff`, the implementer fixes the findings, skips them (with a reason), or asks you.
- **Safe permissions** – only the implementing agent can edit files, and only during implementation and fixes.
- **Live activity** – see what the agent is doing (reading a file, running a command, editing a file…) and the full step log.
- **Slovak and English** – the **SK | EN** switch in the top bar changes the interface and earlier messages, and the agents answer in the chosen language. Slovak is the default.
- **macOS folder picker**, **New chat** button, **light and dark mode** (light by default), keyboard access, mobile layout.
- **History** is stored in `data/state.json` in the app folder and survives a page reload and a restart.

## Requirements

| | |
|---|---|
| System | macOS |
| Node.js | 18 or newer |
| Claude Code | the `claude` command, logged in with a subscription |
| Codex CLI | the `codex` command, logged in with `codex login` |

No npm packages – only the Node.js standard library. The [Geist](https://vercel.com/font) font (SIL OFL 1.1 license) is included in `public/fonts/`.

## Getting started

```bash
git clone https://github.com/divio1618/duo.git
cd duo
./start.command        # or: node server.js
```

In Finder, just double-click `start.command`. DUO opens in the browser at <http://127.0.0.1:4545>. Switch the language to English with **SK | EN** in the top bar.

> [!NOTE]
> DUO always runs `claude` with your subscription. If you also have an `ANTHROPIC_API_KEY` set, DUO simply does not pass it to `claude`, so you are not charged for API usage. Your key is not changed.

## How to use it

1. Click the path in the top bar and choose the project folder (right-click to type a path).
2. Pick an agent (or both) with the icons and write what you want. A message is always a plain chat – for a task, the agent writes a proposal.
3. Under the agent's last answer, click **Ask Codex to review** (or **Ask Claude to review**). The other agent as the **reviewer** returns points with agree or disagree.
4. If there are disputed points, a **discussion** starts (at most 3 rounds). If they do not agree, you decide each point.
5. Choose who will **implement** it. The other agent switches to the **code reviewer** role.
6. The implementer assesses the findings: *fix*, *skip*, or *ask* – questions appear in the chat.
7. After the fixes, **Done** appears.

**A task for both at once:** both answer independently, and each answer has a button to have it reviewed by the other agent. The reviewer also takes its own solution into account.

While a workflow runs, the review buttons are hidden. A message during an automatic step stops it. **Stop** ends the running process. **+** in the top bar starts a new chat (the history is deleted).

| Step | Who | Permissions |
|---|---|---|
| Proposal | author | read only |
| Review, discussion | both | read only |
| Implementation | implementer | read and write |
| Code review | the other agent | read only |
| Fixes | implementer | read and write |

## How it works

```
browser ──SSE / JSON──▶ server.js (127.0.0.1:4545) ──spawn──▶ claude -p --output-format stream-json …
                              │                         └────▶ codex exec --json --sandbox … [resume <id>]
                              └── data/state.json
```

- The server controls the whole workflow; the UI only shows it (Server-Sent Events).
- Each agent has its own session (`--resume` / `codex exec resume`), so it remembers the context.
- The agents end their answers with a ` ```duo ` block with JSON (verdict, points, findings, triage). DUO does not show it as text but as a table with chips. If the block is invalid, it sends one repair prompt.
- Writing: `claude --permission-mode acceptEdits` or `codex --sandbox workspace-write` only for the implementer; all other roles are `read-only` with the editing tools disabled.
- Chat messages store keys, not finished text, so switching the language also translates earlier messages.
- The server accepts only requests from the origin `127.0.0.1` / `localhost`.

## Structure

```
duo/
├── server.js          HTTP server, running the CLIs, workflow control, prompt templates (sk / en)
├── public/
│   ├── index.html     user interface (inline CSS and JavaScript, sk / en texts)
│   ├── logo.svg       logo and favicon
│   ├── fonts/         Geist and Geist Mono
│   └── icons/         Claude and Codex logos
├── start.command      double-click start
├── test/
│   ├── run.js         server and workflow tests
│   ├── ui.js          Chrome test (light/dark mode, 390 px, language switch, console)
│   ├── shots.js       screenshots for the README (sk / en)
│   ├── fake-cli.js    stand-in for claude and codex
│   └── bin/           launchers for the stand-in CLIs
└── docs/              screenshots for the README
```

## Tests

The tests use stand-in CLIs that print sample JSON events – they do not call the real `claude` or `codex` and do not change any of your projects.

```bash
npm test          # server, workflow, permissions, discussion, repair prompts, restart, language
npm run test:ui   # headless Chrome: look, mobile, language switch, console errors
npm run shots     # new screenshots into docs/ (Slovak and English)
```

`test:ui` and `shots` need Google Chrome in `/Applications` (or its path in the `CHROME` variable).

## Environment settings

| Variable | Default | Meaning |
|---|---|---|
| `DUO_PORT` | `4545` | server port |
| `DUO_HOME` | `data/` in the DUO folder | folder with the state |
| `DUO_NO_OPEN` | – | do not open the browser on start |

> [!WARNING]
> The implementing agent changes files in the chosen folder. Use a project under git, so you can check and revert the changes.
