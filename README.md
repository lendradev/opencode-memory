# opencode-memory

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)](https://www.typescriptlang.org/)
[![Bun](https://img.shields.io/badge/Bun-1.4-black.svg)](https://bun.sh/)
[![opencode plugin](https://img.shields.io/badge/opencode-plugin-2.6.6%2B-blue.svg)](https://opencode.ai)

Two-tier agent memory for [opencode](https://opencode.ai), in a single SQLite
file. Short working notes and long-lived knowledge, injected into the prompt
and counted in the sidebar.

- **One file.** Everything lives in `~/.opencode/memories/memory.db`. No
  server, no daemon, no network.
- **Two tiers.** A note lasts 12 hours; knowledge lasts ten years. Both are
  kept alive by being recalled, not by a flag.
- **Scoped.** A memory belongs to the project that wrote it, or to every
  project when it is marked global.
- **Self-correcting.** Feedback moves memories up and down the ranking, so a
  wrong one does not keep answering.
- **Picks up where you left off.** A new session is told what the project
  is and what the last one left open - and told again after a compaction,
  because a compaction takes the history away.
- **Nine tools.** Write, recall, rate, and remove - singly or in bulk -
  plus a guide and a habit list.

## Table of contents

- [Install](#install)
- [Use](#use)
- [How it works](#how-it-works)
- [Tools](#tools)
- [Habits](#habits)
- [Configuration](#configuration)
- [Develop](#develop)
- [License](#license)

## Install

```bash
git clone https://github.com/lendradev/opencode-memory.git \
  ~/.config/opencode/plugins/opencode-memory
cd ~/.config/opencode/plugins/opencode-memory && bun install
```

Register it in two places, because the plugin has two entry points:

```json
// ~/.config/opencode/opencode.json
{ "plugins": [{ "package": "/absolute/path/to/opencode-memory" }] }

// ~/.config/opencode/cli.json
{ "plugins": [{ "package": "/absolute/path/to/opencode-memory" }] }
```

`opencode.json` gives you the tools and the prompt injection. `cli.json`
gives you the sidebar panel.

Restart opencode.

## Use

The plugin works on its own - the agent reads and writes its own memory
through the tools, and the useful part of the memory goes into the prompt
without being asked for.

Ask the agent for what it already knows, or read it yourself:

```
memory_recall({ query: "sqlite osv" })
```

```
- [long] OSV scan: modernc.org/sqlite (2026-12-26) id=8f3a...
  v1.62.0, no advisory reported. Do not rescan.
```

The full guide is in [`docs/USAGE.md`](docs/USAGE.md).

## How it works

```mermaid
flowchart TD
    U[User asks something] --> HOOK["context hook<br/>(every request)"]
    HOOK --> HAB["Habits<br/>max 3 lines"]
    HOOK --> MEM["Memory digest<br/>max 6 memories"]
    HOOK --> RES["Where this project stands<br/>first request, and after a compaction"]
    HAB --> P[System prompt]
    MEM --> P
    RES --> P
    P --> Agent[Model]
    Agent --> TOOLS[Agent tools]
    TOOLS -->|write / forget / feedback| ITEMS[("items<br/>SQLite")]
    ITEMS --> FTS[("items_fts<br/>FTS5 index")]
    TOOLS -->|recall| FTS
    FTS --> TOOLS
```

| Piece | What it does |
|---|---|
| `src/db.ts` | The schema, the migrations, and the file itself |
| `src/store.ts` | The queries: search, ranking, duplicate check |
| `src/service.ts` | The policy: tier, scope, TTL, the write queue |
| `src/tools.ts` | The tools the agent calls |
| `src/guide.ts` | The text `memory_guides` returns |
| `src/habits.ts` | The habits that ride along with a task |
| `src/sessions.ts` | Whether a request is the first of its session |
| `src/tui.tsx` | The counter in the sidebar |

## Tools

| Tool | For |
|---|---|
| `memory_guides` | Reading how the plugin works |
| `memory_habit` | Listing the habits that ride along with a task |
| `memory_write` | Storing one memory |
| `memory_write_bulk` | Storing many memories in one transaction |
| `memory_recall` | Searching memories |
| `memory_feedback` | Reporting the outcome of one memory |
| `memory_feedback_bulk` | Reporting the outcome of many memories |
| `memory_forget` | Removing one memory |
| `memory_forget_bulk` | Removing many memories in one transaction |

## Habits

A habit is not a memory. A memory holds a fact about the world; a habit holds
a way of working. The memory is asked for, the habit shows up.

Habits are injected into the prompt on every request they apply to. The
budget of characters decides how many fit - there is no count for its own
sake - and a habit that says the same thing as one that is already there is
dropped. Write your own as a memory of kind `habit`, and its tags decide
which tasks it rides along with. The tag `always` makes it ride along with
every task, and it comes first.

## Picking up where you left off

A new session in opencode knows the project it is in and nothing about what
the last session found or left open. The plugin closes that gap: the first
request of a session carries a short block naming the project and the open
work.

A compaction takes the history away, and the agent is blind again - so the
block comes back then, along with the habits and the memory instruction.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `OPENCODE_MEMORY_PATH` | `$HOME/.opencode/memories` | Folder where the memory file lives |

## Develop

```bash
bun install
bun test          # 98 tests
bun run typecheck # tsc --noEmit
```

## License

[MIT](LICENSE)
