# opencode-memory

## 1. Summary

An AI agent memory plugin for opencode that stores working notes and long-lived
knowledge in one SQLite/FTS5 file, then injects relevant memories into the
system prompt. It provides 14 tools for writing, recalling, correcting, giving
feedback, auditing, and exporting/importing memories.

## 2. Background & specific problems

Facts from the needs referenced in code comments and `docs/USAGE.md`:

- A new opencode session starts without memory of what the previous session
  found or left open. The agent knows the project directory, but not the
  previous work's results.
- Compaction replaces history with a summary. After compaction, prior context
  is gone and the agent starts blind again.
- Expensive repeated work (dependency scans, API lookups, large file reads,
  long test suites) is not stored as a reusable result.
- Wrong or stale memories are dangerous if served repeatedly. Without
  correction and feedback, errors persist in the store.

## 3. Solution & architecture

### Implementation facts

- **Storage:** one SQLite file via `bun:sqlite` at
  `$OPENCODE_MEMORY_PATH/memory.db` (default `$HOME/.opencode/memories/memory.db`).
  WAL mode, `busy_timeout = 5000` ms.
- **Schema:** `items` table holds `id`, `tier` (`short`/`long`), `kind`
  (`note`, `fact`, `lesson`, `decision`, `procedure`, `cache`, `habit`),
  `title`, `body`, `tags`, `project_id`, `session_id`, timestamps,
  `expires_at`, `ttl_hours`, `use_count`, `last_used`, `feedback`,
  `corrected_at`, `correction`. Search uses FTS5 table `items_fts` with
  tokenizer `porter unicode61 remove_diacritics 2`, kept in sync by triggers.
- **Migration:** older files are migrated in place (missing columns added, old
  trigram index dropped, FTS5 index rebuilt).
- **TTL:** `short` 12 hours; `long` 10 years (`24 * 365 * 10` hours). Kinds
  `fact`, `lesson`, `decision`, `procedure`, `cache`, and `habit` have a 7-day
  floor; `habit` is capped at 7 days. `ttl_hours` can override the tier default
  but not the kind floor/ceiling. Every recall/touched habit extends
  `expires_at` by `ttl_hours` and increments `use_count`. No permanent memory.
  Expired items are pruned at start, every 15 minutes, and on shutdown.
- **Scope:** `project_id` comes from opencode's `location.project.id`; queries
  read `project_id = <project> OR project_id = 'global'`. `global` scope only
  applies to tier `long`.
- **Write:** `memory_write` enters a queue; flushed every 2 seconds or 20 items.
  Bulk and read operations trigger a flush. Duplicates are checked with
  Jaccard token overlap on title+body, threshold `> 0.85`, against the
  project/global scope and queued items. `supersedes` skips the duplicate
  check, marks the old memory `corrected`, and stores the correction text.
- **Retrieval:** `memory_recall` uses FTS5 `MATCH` with BM25 weights: title 5,
  body 1, tags 3. If FTS5 returns no hits, fallback scans for substrings via
  `LIKE` for terms of at least 3 characters. SQL candidates are capped at 100
  (FTS5) or 200 (substring), then ranked by:
  relevance + recency (60-day half-life) + usage (0.15 per recall, cap 12,
  45-day half-life) + feedback (`+1` useful, `-1` dead_end, `-3` corrected).
  Default result count is 5; tool limit is 1–20.
- **Prompt injection:** the `context` hook runs on every request using the last
  user message text as the query. `## Habits` (optional, max 8 habits, 600
  total characters, body cut to 240 chars, token dedup ≥ 0.7) and `## Memory`
  (3-sentence instruction + max 6 memories, body cut to 400 chars) are always
  prepared; `[mem]` = long, `[note]` = short.
- **Session resume:** `## Where this project stands` is injected on the first
  request of a session and after compaction (the last assistant message
  contains a `compaction` part). It contains the project name and up to 6 items
  (up to 3 `short` notes first, then `long` facts), body cut to 200 chars, no
  habits, no `corrected` memories, and no items already in the digest.
- **Sidebar:** a read-only panel reads the same file every 5 seconds and shows
  the number of `long`, `short`, `habit` items plus file size.
- **Tools (14):** `memory_guides`, `memory_habit`, `memory_write`,
  `memory_write_bulk`, `memory_update`, `memory_recall`, `memory_feedback`,
  `memory_feedback_bulk`, `memory_forget`, `memory_forget_bulk`, `memory_stats`,
  `memory_audit`, `memory_export`, `memory_import`.

Flow diagram (summary derived from `src/index.ts`, `src/service.ts`, `src/store.ts`):

```mermaid
flowchart TD
    U[Last user message] --> HOOK["context hook (every request)"]
    HOOK --> HAB["Habits (optional, max 8 lines / 600 chars)"]
    HOOK --> MEM["Memory digest (max 6; FTS5 + substring fallback + ranking)"]
    HOOK --> RES["Resume (first request / after compaction; max 6)"]
    HAB --> P[System prompt]
    MEM --> P
    RES --> P
    P --> AGENT[Agent]
    AGENT --> TOOLS[Agent tools]
    TOOLS -->|write / update / feedback / forget| ITEMS[("items (SQLite WAL)")]
    ITEMS -.->|triggers| FTS[("items_fts (FTS5)")]
    TOOLS -->|recall / habit / stats / audit / export / import| QUERY[Query items / items_fts]
    QUERY --> ITEMS
    QUERY --> FTS
```

### Design assumptions

- Memories stay alive through use (recall extends TTL), not through a permanent
  flag.
- Lexical search (FTS5 + substring) is considered sufficient; there are no
  embeddings or external models.
- Memory (facts) is separate from habits (ways of working), and habits are
  short because they are paid for on every request.
- Memory and search are different: the digest answers "what matches the current
  question", while resume answers "what was left open".

## 4. Quickstart & minimal configuration

The runtime uses `bun:sqlite`. The repo does not declare a minimum Bun version;
local tests ran on Bun 1.4.5. Main dependency: `@opencode/ai` 2.6.6; peer
dependencies: `@opencode/plugin >=2.6.6`, `@opentui/core >=0.9.0`,
`@opentui/solid >=0.9.0`, `solid-js >=1.9.0`.

```bash
git clone https://github.com/lendradev/opencode-memory.git \
  ~/.config/opencode/plugins/opencode-memory
cd ~/.config/opencode/plugins/opencode-memory
bun install
```

Registration follows the previous README: the plugin is registered in two
entry points because it has two parts (`opencode.json` for tools + prompt
injection, `cli.json` for the sidebar panel).

```json
// ~/.config/opencode/opencode.json
{ "plugins": [{ "package": "/absolute/path/to/opencode-memory" }] }
```

```json
// ~/.config/opencode/cli.json
{ "plugins": [{ "package": "/absolute/path/to/opencode-memory" }] }
```

`[VERIFY MANUALLY: plugin registration format in the opencode version you use]`
Restart opencode after registration.

The only environment variable available in code:

| Variable | Default | Meaning |
|---|---|---|
| `OPENCODE_MEMORY_PATH` | `$HOME/.opencode/memories` | Folder where `memory.db` lives |

Example agent usage (arguments follow tool schemas in `src/tools.ts`):

```js
memory_write({
  title: "OSV scan modernc.org/sqlite v1.62.0",
  body: "No advisory reported.",
  tier: "long",
  kind: "cache",
  tags: ["osv", "sqlite"],
  scope: "global"
})
// -> "Stored as <id> in the long tier."

memory_recall({ query: "sqlite osv", tag: "osv", limit: 5 })
// -> "- [long] OSV scan ... id=<id>\n  ..."

memory_feedback({ id: "<id>", outcome: "useful" })

memory_write({
  title: "Corrected scan result",
  body: "The correct result is ...",
  tier: "long",
  kind: "fact",
  tags: ["osv"],
  supersedes: "<wrong-id>"
})
```

Full guide: [`docs/USAGE.md`](docs/USAGE.md).

## 5. Verification & testing

```bash
bun test
bun run typecheck
```

Local results when this README was updated: `bun test` → `145 pass, 0 fail,
256 expect() calls` across 10 files; `bun run typecheck` (`tsc --noEmit`) → exit 0.

Scenarios reproducible via tests:

- Project/global scope isolation: `bun test test/memory.test.ts`
- TTL, expiry, recall extension: `bun test test/memory.test.ts`
- Duplicate detection: `bun test test/duplicate.test.ts`
- Correction and correction text: `bun test test/correction.test.ts`
- Feedback and ranking changes: `bun test test/feedback.test.ts`
- First session request and compaction: `bun test test/sessions.test.ts`
- Habits, character budget, resume: `bun test test/habits.test.ts`
- Bulk write/forget/feedback: `bun test test/bulk.test.ts`
- Export/import, stats, audit: `bun test test/features.test.ts`
- Index migration and WAL: `bun test test/index.test.ts`

There is no retrieval quality, latency, or token-cost benchmark in the repo.
`[UNVERIFIED: retrieval precision/recall, p95 latency, actual tokens per request]`
`[FILL IN MANUALLY: retrieval evaluation dataset/numbers once measured]`

## 6. Limitations, trade-offs & known failures

- **Mis-retrieval:** search is lexical only (BM25 + substring fallback).
  Paraphrases or synonyms without shared tokens may be missed. Queries use OR
  across terms, and the digest has no minimum score threshold, so weak hits can
  still enter the prompt (max 6). Substring fallback only runs when FTS5 returns
  zero hits, and only for terms ≥ 3 characters.
- **Bounded candidates:** FTS5 takes at most 100 candidates; substring scan
  takes at most 200 most-recent rows before scoring. In a large store, older
  relevant memories can be missed.
- **Stale/wrong memory:** tier `long` defaults to 10 years and recall extends
  TTL. A memory recalled repeatedly can persist even when stale. Correction
  lowers its score (`-3`) and limits its life to 7 days, but a `corrected`
  memory can still appear in search until expiry; only the resume block excludes
  it. `memory_audit` helps find candidates, not prove truth.
- **Latency & token cost:** not measured `[UNVERIFIED]`. Known caps: memory
  instruction is always included on every request; habits max 8 lines/600
  characters; digest max 6 memories × 400-char body; resume max 6 items ×
  200-char body once per session/compaction. Token estimates in
  `docs/USAGE.md` (~40 tokens instruction, ~600 tokens resume) have no
  measurement attached.
- **Context/search limits:** tags containing spaces are dropped; tags match as
  whole words; `memory_recall` defaults to 5 and caps at 20 results; full bodies
  are returned by recall but truncated in the prompt. Export defaults to 50
  records per page (max 500).
- **Write queue:** writes sit in the queue until flush (2 seconds/20
  items/read/bulk). Losing queued writes if the process dies before flush is
  untested `[UNVERIFIED]`.
- **Scope fallback:** if `location.project.id` is absent or equals `global`,
  the memory is written with scope `global`.
- **Migration without automatic backup:** schema migration runs in place when
  the file opens.
- **Not included:** vector/embedding search, automatic cross-machine sync,
  interactive TUI panel, integration with another memory store, permanent
  memories, MCP server. Manual JSON export/import exists; import preserves
  existing IDs (`ON CONFLICT DO NOTHING`) and files non-global records under the
  destination project.
- **Known text mismatch:** the `memory_write` tool description says tier `long`
  is "a year by default", while `TTL_HOURS.long` in `src/store.ts` is 10 years.
  `docs/USAGE.md` also says habits are "max 3 lines", while code
  `HABIT_COUNT_LIMIT` is 8 (built-in habit picker defaults to 3).
- **Compatibility:** only dependency versions in `package.json` are declared;
  cross-version opencode/OS testing does not exist in the repo `[UNVERIFIED]`.

## 7. Status & realistic roadmap

Working now (proven by code and tests):

- Two-tier SQLite/FTS5 store with TTL, pruning, legacy schema migration, and WAL
  checkpoint.
- 14 tools: write/recall/update/forget/feedback (single and bulk), guide, habit,
  stats, audit, export, import.
- Habit + digest injection on every request; resume on the first session
  request and after compaction.
- Duplicate check, correction via `supersedes`, correction text, ranking with
  recency/usage/feedback.
- Read-only sidebar panel and passing `bun run typecheck`.

Missing / not yet measured:

- Retrieval quality evaluation, latency benchmark, and token measurement
  `[UNVERIFIED]`.
- Embedding/vector search, automatic cross-machine sync, interactive TUI,
  integration with other stores, and MCP server.
- There is no written roadmap in the repo. Reasonable candidates from the
  limitations above: align tool/docs descriptions with code, add retrieval
  evaluation, and measure token/latency cost.
  `[FILL IN MANUALLY: official priorities/roadmap if already decided]`

## License

[MIT](LICENSE)
