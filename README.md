# Agency OS

**Multi-agent mission control that runs on your own computer.**

A desktop app (Electron + React + Express) that turns a team of specialist
agents into a single workflow you can direct, review, and roll back after the
fact. Each mission has a Lead that reads real files, runs real commands,
delegates bounded work, watches the specialists, and only closes when the
runtime agrees the work is actually done.

<!-- The badged link below resolves to this repository the moment it is pushed;
     change the owner/repo only if you rename the repository. -->
[![CI](https://github.com/Sherozabdulghaffar/agency-agents/actions/workflows/test.yml/badge.svg)](https://github.com/Sherozabdulghaffar/agency-agents/actions/workflows/test.yml)
[![Platform](https://img.shields.io/badge/platform-Windows_10_11-blue)](https://github.com/Sherozabdulghaffar/agency-agents)
[![Version](https://img.shields.io/badge/version-1.0.0-lightgrey)](https://github.com/Sherozabdulghaffar/agency-agents)

![Agency OS landing](docs/screenshot-hero.png)

> A Live model should always apply a freebuff-style loop to a multi-agent
> mission: read the real workspace, change real files, run real commands,
> delegate, review, and only finish when verified. Agency OS enforces that loop
> on its own machine.

## What it is

You describe a goal in plain language and the app turns it into a mission.
The mission has a **Lead** that owns the outcome, and any number of specialist
agents it delegates to, reviews, steers, retries, cancels, or rolls back. The
Lead works with real files and real commands, not a description of them, and it
does the same for the specialists it assigns.

The result is a real workspace on your machine — not a chat that talks about
code it never touched.

## The agent's own computer

This is the part most agent tools leave out. In this app the agent runs on a
**real shell on the machine**, not a toy staging area.

- On Windows, commands run through `cmd.exe`. Pipes, `&&`/`||`, redirects,
  downloads, installers, `git`, `npm`, PowerShell, and anything an
  administrator can type all work.
- The agent can open Chrome, Explorer, `cmd`, or any folder on screen, list
  any folder on the machine, and work in any directory — not just the project.
- Every file change is checkpointed per-mission, so a rollback restores the
  exact earlier bytes and removes the change record.
- It is on by default. If you want a locked-down agent, turn off **Settings →
  Execution → Full computer access** and commands fall back to an allowlist
  inside the project folder.

## Features

- **Missions with a real team.** A Lead reads the project, delegates to
  specialists, watches them with `check_tasks`, steers them, retries the exact
  defect, cancels tasks going the wrong way, and reviews the artifact before
  accepting it.
- **Specialists that actually report evidence.** Specialists read, search,
  list files, run commands, write files, and package deploys. Their prompts
  include the project tree, their work log, upstream work from the team, and the
  files already changed — so their deliverable is grounded, not guessed.
- **Real commands, observed output.** `run_command` returns the command, exit
  code, duration, stdout/stderr (truncated), and a silence explanation when a
  command prints nothing. The Lead sees the same output in `check_tasks`.
- **Rollback.** Any file the Lead or a specialist wrote can be rolled back to
  its checkpointed before-state. The change record is cleaned too.
- **Folder-first projects.** A project is any folder on this computer. Switch
  folders to switch workspaces and their chats. The built-in folder browser
  shows drives (Windows) and the folders people keep projects in; you can type
  a path or pick with the system picker. Nothing is fixed to one path.
- **Chats saved per folder.** Every chat lives under the folder it belongs to.
  Archived chats stay saved under the project; active and archived are shown
  separately in the sidebar, like the screenshot at the top of this README.
- **Deploy packaging.** `package_deploy` builds the project, freezes a verified
  bundle under `deploy/` with a file manifest and the exact upload commands for
  static hosts or SSH — so a deploy request never ends in "I need API endpoints".
- **Appearance.** Light / Dark / System themes, accent colours, density, motion,
  and background grid, all in Settings. The sidebar has a one-click theme button.
- **Simulation mode.** Use the full orchestration locally with deterministic
  artifacts and no token spend. Switch to Live once a provider key is configured.
- **Local keys only.** Provider keys are stored on this machine and never sent
  back. Each install starts with no keys and no data.

## How a mission runs

1. You send a build message in the chat (or start a mission from Mission
   Control).
2. A Lead is created and `read_file`/`search` the real project.
3. The Lead delegates bounded tasks to specialists with a brief that says what
   to produce and for whom.
4. Each specialist does the actual work, runs commands to verify it, and writes
   files. Commands and their output are recorded on the task.
5. The Lead watches (`check_tasks`), steers, retries, cancels, and reviews the
   artifact before finishing.
6. The Lead verifies with a real tool (read back or run the project check) and
   calls `finish` only when the runtime agrees the work is done.

## Architecture

```
Agency OS
├── Electron shell          desktop window, folder picker, open-in-default-app
├── Express backend        /api routes: health, agents, settings, runs,
│                          projects, chats, missions, fs/browse, meter
├── React UI               sidebar, mission console, chat, compose, runs,
│                          settings, folder browser, dark/light theme
├── agent library          18 field-agent reference docs shipped as read-only
│                          resources (academic, design, engineering, finance,
│                          game-development, gis, healthcare, marketing,
│                          paid-media, product, project-management, research,
│                          sales, security, spatial-computing, specialized,
│                          support, testing)
└── verifier              heuristic deliverable review + the project's own
                          build/test when one exists
```

## Project structure

```
studio/
├── server/                 backend, tools, conduct loop, prompts, verify
├── src/                    React UI, pages, components, CSS
├── src/components/         Markdown, MissionConsole, Pipeline, ui helpers
├── src/pages/              Dashboard, Chat, Compose, Runs, Files, Roster,
│                          Workflows, Settings, RunDetail
├── tests/                  suite runner + native, computer, command,
│                          specialist-tools, deploy, conductor, hardening,
│                          clarify, and HTTP end-to-end suites
├── package.json            Electron + Vite + Express + dev scripts
├── electron/main.js        desktop shell, folder picker, open-path IPC
└── vite.config.js          Vite react plugin, API proxy to the engine
```

At the repository root, the agent-library folders ship with the app as read-only
resources:

```
academic/          design/           engineering/       finance/
game-development/  gis/              healthcare/        marketing/
paid-media/        product/          project-management/ research/
sales/             security/         spatial-computing/  specialized/
support/           testing/
```

Each folder is a compact field-agent reference (setup, typical tasks, guardrails)
that the specialists pick from when assigned work in that area.

## Getting started

### Desktop (recommended)

1. Download the latest **Agency-OS-Setup-1.0.0.exe** from Releases (or build it
   below).
2. Double-click it. It is a one-click installer for the current user only — no
   administrator password required. (This build is not code-signed, so Windows
   SmartScreen may warn; click **More info → Run anyway**.)
3. Launch **Agency OS**. It starts its own local engine. Open the app, pick a
   folder, and the workspace is ready.

### From source (development)

Requires Node.js 20.

```bash
npm install
npm run dev        # starts the engine on 127.0.0.1:4321 and the UI on 127.0.0.1:5173
```

To run the engine alone (useful for tests or a headless start):

```bash
PORT=4321 HOST=127.0.0.1 AGENCY_DATA_DIR=data/state node server/index.js
```

To build the web bundle and the desktop installer:

```bash
npm run build       # web bundle -> dist/
npm run dist        # Windows installer -> release/Agency-OS-Setup-1.0.0.exe
```

To run the full test suite:

```bash
npm test            # native, computer, command, specialist-tools, deploy,
                    # conductor, hardening, clarify, and HTTP end-to-end
```

> The app UI source (`src/`) must be present at the repository root to build.
> If `npm run build` cannot resolve `/src/main.jsx`, the React UI tree is
> missing from this checkout — restore it (from your working `studio/` source,
> a backup, or another machine) and then `npm run build` + `npm run dist` will
> produce the installer below. The backend (`server/`), Electron shell
> (`electron/`), tests (`tests/`), and agent-library folders are all present.

## First mission

Open the app, pick a folder, and in the chat send a build message:

> Build a landing page for a coffee subscription called Beanline.

The app dispatches a mission, the Lead writes a brief and delegates to
specialists, and when it verifies the work it finishes. Check **Mission
Control** or **Run History** to see the journal, the tokens, the specialists,
and the files it wrote.

## Field agents (what the specialists can do)

Each specialist is a role with a prompt and a set of real tools. Across the
library you will find agents for:

- Engineering / backend architecture / frontend / database / deploy / CI
- Design / marketing / product / project management / research
- Finance / sales / support / healthcare / GIS / game development / security
- Specialist and testing domains

The full list of roles lives in the agent-library folders at the repository root.
Not every role appears in every mission — the Lead picks the ones the work needs.

## Security & privacy

- **Keys stay on your machine.** Provider keys are stored locally and never sent
  back to anyone. Without a key the app runs in simulation mode.
- **Data is local.** Projects, chats, missions, settings, and any keys you add
  live in `%APPDATA%\Agency OS\data\state.json` on Windows (or the equivalent
  on other platforms). Nothing leaves the machine unless you publish a mission
  artifact yourself.
- **No secrets are shipped.** The built app contains no `state.json`, no `.env`,
  no workspace data, and no keys. Each install starts empty.
- **Full computer access is optional and on by default.** Turn it off in
  Settings to lock commands back to an allowlist inside the project folder.
- **Project file tools are jailed.** Files the agent reads or writes through the
  workspace tools are confined to the project folder. Commands and folder tools
  run on the whole machine (or on the project folder when full access is off).

## Settings you control

| Group | What it does |
|-------|--------------|
| Brand & credit | Name, tagline, owner, credit line shown in the shell and footers |
| Appearance | Theme (Light/Dark/System), accent, density, motion, background grid |
| Execution mode | Simulation, Auto, Live — and which provider routes are used |
| Providers | Add API keys here. Keys are stored locally only |
| Routing | Which provider/model each tier (Lead/specialist/reviewer/fast) uses |
| Execution | Concurrency, attempts, temperatures, token budgets, tool use, self-critique, clarify |
| Orchestration limits | Action budget, token budget, wall clock, specialist concurrency, command timeout, full computer access |

## Contributing

Agency OS is a personal build and is not open for broad contributions, but the
repo is public so you can read exactly how it works and reuse the parts that are
useful to you.

### What you can do

- **Read and reuse.** The agent-library folders (academic, design, engineering,
  finance, game-development, gis, healthcare, marketing, paid-media, product,
  project-management, research, sales, security, spatial-computing, specialized,
  support, testing) are compact field-agent reference docs. Pick a role, read its
  setup, typical tasks, and guardrails, and adapt it to your own workflow.
- **File an issue.** If something is unclear, missing, or behaves wrong, open an
  issue with what you expected, what happened, and the steps to reproduce.
- **Share a mission idea.** A good first mission is the fastest way to find what
  the app does and does not do yet. Try: _Build a landing page for a coffee
  subscription called Beanline._

### What to avoid

- **No secrets anywhere.** Do not commit provider keys, `.env`, `state.json`,
  workspace data, or any credential. The build ships with none of these by
  design. If you need keys, store them locally in the app's Settings → Providers.
- **Keep the build clean.** `node_modules/`, `dist/`, `data/`, `workspace/`,
  `release/`, and the friend package folder are excluded by `.gitignore` for a
  reason. Do not force them into the repo.
- **Respect the license.** No license applied — all rights reserved. Do not
  redistribute, fork, or repackage this project without the maker's permission.
  If you want to share a copy with someone, ask first and send the signed-off
  release (or a copy with its SHA-256) so they can verify it arrived intact.

### Pull requests

Pull requests are welcome for small, clearly-scoped fixes: typos, clearer docs,
  a better prompt in one of the field-agent folders, or a genuine bug. For larger
  changes, open an issue first so we can agree on the direction before you spend
  time on it. Add or update a test when your change changes behavior.

## License

No license applied. All rights reserved.

This is a personal build. Do not redistribute, fork, or repackage it without the
maker's permission. If you want permission to share a copy with someone, ask —
and send them the signed-off release or a copy that includes the SHA-256 so they
can verify it arrived intact.

## Built by

**SHAHROZ** · `Made with ❤️ by SHAHROZ`

The agent library reference folders were written to describe real field-agent
roles and typical guardrails for each domain. They ship inside the app for the
specialists to pick from.

## CI

The `test.yml` workflow runs on push and pull request on Windows; it installs
Node 20, checks out the repo, runs `npm ci`, and runs `npm test`. The badge at
the top of this README reflects that workflow.

## GitHub Pages

This repository has a GitHub Pages site at **[agency-agents](https://Sherozabdulghaffar.github.io/agency-agents/)** serving the static landing site under `docs/`. It is a project showcase and quickstart guide — the app itself is a desktop Electron app and runs locally, not on Pages.
