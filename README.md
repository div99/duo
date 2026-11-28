# DUO

**English** | [Slovensky](README.sk.md)

**One chat for Claude Code and Codex.** One agent proposes a solution, the other reviews it and you decide. Then one writes the code and the other checks it.

![Discussion and decision](docs/en-decision-desktop-light.png)

<p>
  <img src="docs/en-question-desktop-dark.png" width="64%" alt="Dark mode – a question from the implementer">
  <img src="docs/en-done-mobile-light.png" width="26%" alt="Mobile view">
</p>

## Getting started

You need:

- macOS and Node.js 18 or newer
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) logged in with a subscription (the `claude` command)
- [Codex CLI](https://github.com/openai/codex) logged in with `codex login`

```bash
git clone https://github.com/div99/duo.git
cd duo
./start.command
```

DUO opens in the browser at <http://127.0.0.1:4545>. Next time, just double-click `start.command` in Finder. There is nothing else to install and you need no API keys. The interface starts in Slovak – switch it with **SK | EN** in the top bar.

### App in the Dock (optional)

```bash
./macos/build.sh
```

- This creates `DUO.app` with its own window. Drag it to the Dock.
- No Terminal needed. `Cmd+Q` quits the app and the server.
- Building requires Apple Command Line Tools (`xcode-select --install`).
- If you move the DUO folder, build the app again.

## How to use it

1. **Choose a project** – click the path at the top.
2. **Write what you want** – to one agent or both. It is an ordinary chat.
3. **Implement, or ask for a review** – there are two buttons under an answer. **Implement** writes the code right away, and you can ask for a code check afterwards. **Ask to review** sends it to the other agent and continues like this:
4. **Decide** – the agents discuss disputed points for at most 3 rounds. If they do not agree, you choose or write your own solution.
5. **Choose who writes the code** – the other one checks the changes. Problems get fixed and the fixes are checked once more. If the implementing agent has a question, DUO waits for your answer. If no file was changed, you can reply and the implementation runs again.
6. **Commit or revert** – at the end you can view the changes and commit them right from DUO (with or without a push), or revert them. Findings that stayed open are listed there too.

When choosing the implementer you can add a note. After **Done** the agents start the next message with a clean memory to save tokens; you can switch that off on the card.

## Good to know

- **DUO gives edit permission only to the implementing agent,** and only while implementing and fixing. Permissions of your own in the Claude Code or project settings apply on top.
- **Keep your project in git,** so you can check and revert the changes.
- **Stop** works at any time. A message during an automatic step stops it too. **Continue** finishes a stopped workflow.
- **Adding to the task:** while DUO waits or the workflow is stopped, tick the box above the input. The agents get the message in the next steps.
- **Tests:** set a command in the project panel (e.g. `npm test`). DUO runs it after implementation and after fixes. It runs without a sandbox, with your permissions.
- **Silent agent:** after 10 minutes without activity you choose to wait or to stop it.
- **Revert changes** works in git, until you commit and while the files have not changed since. Files ignored by git are not backed up.
- **History:** **+** starts a new chat and keeps the old one. Find it under the clock button at the top left, where you can also delete it.
- **Every chat belongs to one project.** Changing the project starts a new chat.
- **Notifications:** when an agent finishes or waits for you and DUO is not in front, macOS notifies you.
- **Usage:** each answer shows how many tokens it took.
- **Files and changes:** the button at the top right opens the project tree and uncommitted git changes. The tree and the changes are read only.
- **Terminal:** the `>_` icon next to the path opens it in the project folder.
- **Screenshots** go into a message with `Cmd+V`.
- **Language and look:** Slovak or English, light or dark mode.
- **Local:** DUO runs on your computer and saves chats in the `data/` folder. Messages to the agents go through their services (Anthropic, OpenAI).
- **Billing:** your subscription is used. `ANTHROPIC_API_KEY` is not passed to `claude`.

## For developers

`npm run test:ui` and `npm run shots` need Node.js 22 or newer and Google Chrome.

| Command | What it does |
|---|---|
| `npm test` | server tests |
| `npm run test:ui` | interface tests in Chrome |
| `npm run shots` | new screenshots into `docs/` |

| Variable | Meaning |
|---|---|
| `DUO_PORT` | port (default `4545`) |
| `DUO_HOME` | data folder (default `data/`) |
| `DUO_NO_OPEN` | do not open the browser |
| `DUO_IDLE_MS` | silence before the agent warning (default 10 minutes) |
| `DUO_TEST_MS` | time limit of the project tests (default 10 minutes) |
| `CHROME` | path to Chrome for tests and screenshots |

- `server.js` – server, running the agents, workflow control
- `public/index.html` – user interface
- `macos/` – source of the macOS app
- `test/` – tests with stand-in CLIs, they do not use your subscription limits

The [Geist](https://vercel.com/font) font is licensed under SIL OFL 1.1.
