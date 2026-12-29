# Usage

How `opencode-memory` works, and how to use it.

## 1. The idea

The plugin keeps two layers of memory in **one file**
(`$HOME/.opencode/memories/memory.db`):

| Tier | For | Default TTL |
|---|---|---|
| `short` | Working notes: plan in progress, paths already searched, open questions | 12 hours |
| `long` | Knowledge that stays true: a library's API, a project layout, an expensive scan result | 3650 days (10 years) |

**Every memory has a TTL.** Nothing is permanent. A memory nobody recalls
runs out and is pruned from the file. What keeps a memory alive is **using
it**, not a flag: every time a memory is found, its expiry moves out by its
own lifetime.

## 2. Where the idea came from

This plugin is an opencode-native reading of two things that already exist.

**[Graphify](https://graphify.com/integrations/opencode)** is a code graph
for agents: it maps imports, symbols and communities so an agent can ask
"what does this change touch" and get an answer with `path:line` citations.
Its memory keeps the *why* next to the code - a note on a function, the
incident behind it, the pull request that changed it - and every edge it
hands over says how it was found: extracted from the source, inferred with a
confidence, or ambiguous and left out. Two ideas came from it:

- **The memory sits next to the thing it is about.** A fact about a
  function belongs with that function, not in a pile of prose somewhere else.
  Here that is the `project_id`: a memory belongs to the workspace it was
  written in, and it is never served in another one.
- **Provenance over resemblance.** Graphify is a graph because a fuzzy
  top-k of similar text throws away the structure. Here that is the same
  argument against a plain similarity score: the ranking carries the match
  itself (bm25), plus recency, usage and feedback, and every answer can be
  traced to the rows it came from.

**[Hermes](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory)**
is an agent with persistent memory: a bounded, curated `MEMORY.md` that
holds facts about the environment and lessons learned, injected into the
prompt, with a hard character limit and an error when a write would push it
over. Its memory is separated from its session search - one is what the
agent should always know, the other is "what did we discuss last week".

From it came:

- **A hard budget, not a hope.** The habits have a character limit
  (600), and a habit body is cut to 240 characters. A habit that needs a
  paragraph is a document, and a document is paid for on every request.
- **Memory and search are different things.** `memory_recall` finds
  something by its words; the block that tells a new session where the
  project stands is not a search result - it is what was left open.
- **A fact and a way of working are different things.** A habit is not a
  memory, and the counter in the sidebar keeps them apart.

What is **not** from either of them: the two tiers with their TTLs, the
feedback that demotes a wrong memory, the SQLite file with FTS5, and the
tools. Those are this plugin's own.

## 3. How it works

```mermaid
flowchart TD
    subgraph User["User asks something"]
        U[Last user message]
    end

    subgraph Plugin["opencode-memory plugin"]
        HOOK["context hook<br/>(every request)"]
        HAB["Habits<br/>max 3 lines, 600 chars"]
        MEM["Memory digest<br/>max 6 memories"]
        RES["Where this project stands<br/>first request of a session,<br/>and after a compaction"]
        TOOLS["Agent tools"]
    end

    subgraph Store["memory.db (SQLite)"]
        ITEMS[("items table<br/>tier, kind, ttl, scope")]
        FTS[("items_fts<br/>FTS5 index")]
    end

    U --> HOOK
    HOOK --> HAB
    HOOK --> MEM
    HOOK --> RES
    HAB --> SYSP[System prompt]
    MEM --> SYSP[System prompt]
    RES --> SYSP
    SYSP --> Agent[Model]
    Agent --> TOOLS
    TOOLS -->|write / forget / feedback| ITEMS
    ITEMS -.->|triggers keep it in step| FTS
    TOOLS -->|recall| FTS
    FTS -->|hits| TOOLS
    TOOLS -->|recall also pushes the expiry out| ITEMS

    classDef store fill:#eef,stroke:#557
    class ITEMS,FTS store
```

The habits and the memory instruction go into every request. The resume
block goes into the first request of a session, and into the first request
after a compaction - a compaction takes the history away, and the agent is
blind again.

The read path and the write path:

```mermaid
sequenceDiagram
    participant A as Agent
    participant P as Plugin
    participant D as memory.db

    A->>P: memory_recall("sqlite osv")
    P->>D: FTS5 MATCH (whole words)
    D-->>P: candidate rows
    alt no whole word matched
        P->>D: scan scoped rows for substrings
        D-->>P: candidate rows
    end
    P->>P: rank: bm25 + recency + usage + feedback
    P->>D: push expiry out on every hit
    P-->>A: "- [long] title id=... body"

    A->>P: memory_write(title, body, tier, kind)
    P->>D: duplicate check (token overlap)
    alt already known
        D-->>P: existing id
        P-->>A: "Already remembered as <id>"
    else new
        P->>D: queued write, one transaction
        P-->>A: "Stored as <id>"
    end

    A->>P: memory_feedback(id, "corrected", correction)
    P->>D: feedback -3, TTL cut to 7 days, correction text kept
    P-->>A: "Recorded corrected on <id>"

    A->>P: memory_write(..., supersedes: id)
    P->>D: duplicate check skipped, old memory marked corrected
    P-->>A: "Stored as <new id>. It replaces <id>"
```

### The three tiers of data

| What | Where it lives | Who reads it |
|---|---|---|
| **Facts** | the `items` table, tier `long` | injected into the prompt, read by `memory_recall` |
| **Habits** | the `items` table, kind `habit`, plus built-in habits | injected into the prompt, read by `memory_habit` |
| **Instructions** | this document | read by `memory_guides` |

A fact is something the world looks like. A habit is a way of working. An
instruction is the policy that says which of the two to write and when.

## 4. Tier, kind, and TTL

`kind` sets a lifetime floor, because knowledge outlives the task that
produced it:

| `kind` | For | Minimum TTL |
|---|---|---|
| `note` | Working note | follows the tier (12 hours in short) |
| `fact` | Fact about a system, API, or configuration | 7 days |
| `lesson` | Lesson from a failure | 7 days |
| `decision` | A decision and the reason behind it | 7 days |
| `procedure` | Steps that can be repeated | 7 days |
| `cache` | Result of an expensive check (an OSV scan, say) | 7 days |
| `habit` | A standing instruction about how to work | 7 days, and no more |

The final TTL is `max(ttl_hours, kind floor, tier default)`. A `short`
memory of kind `fact` lives 7 days, not 12 hours. A `long` memory of kind
`note` lives 10 years. `ttl_hours` overrides the tier default but never the
kind floor.

A habit is the one kind with a ceiling as well. A way of working that lives
for ten years is a rule nobody re-checks, so a habit lives a week - and it
keeps that week by being used: a habit that rides along with a task gets its
life pushed out, like every other memory.

## 5. Scope: so nothing lands on the wrong project

Every memory carries a `project_id`. The scope comes from opencode's
`location.project.id`, which is a hash of the workspace path. Two workspaces
have different ids, so a memory written in one project is never served in
another.

`scope: "global"` (long tier only) puts the memory in every project. Use it
only for facts that hold everywhere - the result of scanning one package
version, a toolchain gotcha that is not tied to a codebase.

`scope: "project"` (the default) keeps the memory inside this workspace.
Everything about a specific codebase belongs here: its layout, its APIs, its
decisions.

Every query looks at: `WHERE project_id = <this project> OR project_id = 'global'`.

## 6. Tools

One tool per action, and a bulk version of each tool that changes something.
The single tool for one memory, the bulk tool for many - the batch lands in
one transaction.

| Tool | For |
|---|---|
| `memory_guides` | Reading how this plugin works |
| `memory_habit` | Listing the habits that ride along with a task |
| `memory_write` | Storing one memory |
| `memory_write_bulk` | Storing many memories at once |
| `memory_update` | Changing a memory in place |
| `memory_recall` | Searching memories |
| `memory_feedback` | Reporting the outcome of one memory |
| `memory_feedback_bulk` | Reporting the outcome of many memories |
| `memory_forget` | Removing one memory |
| `memory_forget_bulk` | Removing many memories at once |
| `memory_stats` | Reporting the state of the store |
| `memory_audit` | Reporting the memories that want attention |
| `memory_export` | Handing the memories over as JSON |
| `memory_import` | Taking memories in from JSON |

### `memory_guides`

Reads the policy the tools implement: when to recall, when to write, which
tier and kind to use, what the ranking rewards, and how feedback changes it.

```json
{ "topic": "tiers" }
```

| Field | Required | Meaning |
|---|---|---|
| `topic` | no | `workflow` (default), `tiers`, `scope`, `search`, `feedback`, `habits`, `bulk`, `upkeep`, `all` |

An unknown topic falls back to `workflow` - the part an agent needs first.

### `memory_habit`

Lists the habits that ride along with a task: short standing instructions
about how to work.

```json
{ "query": "commit the branch" }
```

| Field | Required | Meaning |
|---|---|---|
| `query` | no | The task, to see which habits apply. Leave it out for all of them. |

Habits are injected into the prompt automatically on every request they
apply to, before the memory block. The built-in ones:

| Habit | When | Content |
|---|---|---|
| Light task | the task is light | A light task is answered and stopped. Nothing there is worth a memory - no write, no feedback, no cleanup. |
| Git workflow | the task mentions git | Branch, semantic commit message, never push without being asked. |
| Verify before done | the task mentions fix/bug/test/build | Do not report done without a tool result from after the last edit. |

The memory loop is not a habit: it is carried by the instruction in the memory
block, so it is not paid for twice.

At most three habits ride along, 600 characters in total. Past that, the
least fitting habit is dropped.

There is no count for its own sake. The budget of characters decides how
many fit, and a habit that says the same thing as one that is already
there is dropped whatever the count is - two habits that mean the same
thing cost twice and teach once. The count is only a backstop for a store
full of very short habits.

A habit tagged `always` comes first. It holds in every task, so it is the
one that may not be pushed out.

Writing a habit of your own: a memory of kind `habit`. The title is the
name of the habit, the body is the instruction, the tags are the words that
make it apply.

```json
{
  "title": "Run the OSV gate first",
  "body": "Never install before the OSV scan passes.",
  "tier": "long",
  "kind": "habit",
  "tags": ["osv", "install"]
}
```

The body of a habit is cut to 240 characters. An instruction that needs a
paragraph is not a habit - it is a document, and a document is paid for on
every request.

The reserved tag `always` makes a habit apply to every task, whatever it
says:

```json
{
  "title": "Never commit the lock file",
  "body": "The lock file is generated.",
  "tier": "long",
  "kind": "habit",
  "tags": ["always"]
}
```

A written habit with no tags applies to light tasks only.

### `memory_write`

Stores one memory.

```json
{
  "title": "OSV scan: modernc.org/sqlite",
  "body": "v1.62.0, no advisory reported. Do not rescan.",
  "tier": "long",
  "kind": "cache",
  "tags": ["osv", "sqlite"],
  "scope": "global",
  "ttl_hours": 8760
}
```

| Field | Required | Meaning |
|---|---|---|
| `title` | yes | One line naming the memory |
| `body` | yes | The memory itself: the fact, the finding, the note |
| `tier` | no | `short` (default) or `long` |
| `kind` | no | `note` (default), `fact`, `lesson`, `decision`, `procedure`, `cache`, `habit` |
| `tags` | no | Words the next search would use. A tag holds one word: a tag with a space would be filed under two words, so it is dropped |
| `ttl_hours` | no | Overrides the TTL; the kind floor still applies |
| `scope` | no | `project` (default) or `global` (long tier only) |
| `supersedes` | no | The id of the memory this one replaces |

If a memory with the same content already exists, the tool returns
`Already remembered as <id>. Nothing was written twice.` - no duplicates.

**`supersedes` is how a memory is corrected.** A correction says the same
thing as the memory it replaces, so the duplicate check would throw it away.
Naming the memory it replaces says "same fact, new body": the new one is
written, and the old one is marked as corrected with the new body as its
correction.

```json
{
  "title": "Midtrans API versioning lives in the URL path",
  "body": "Snap is /snap/v2/transactions, not /snap/v1.",
  "tier": "long",
  "kind": "fact",
  "supersedes": "8f3a..."
}
```

Returns `Stored as <new id> in the long tier. It replaces 8f3a..., which is
now marked as corrected.` The id of the wrong memory comes from
`memory_recall`.

### `memory_recall`

Searches memories.

```json
{ "query": "sqlite osv", "tier": "long", "kind": "cache", "tag": "osv", "limit": 5 }
```

| Field | Required | Meaning |
|---|---|---|
| `query` | no | The search words. Leave it out to see the most recent memories |
| `tier` | no | `short` or `long`; leave it out for both |
| `kind` | no | One kind only; leave it out for all of them |
| `tag` | no | One tag only, matched as a whole word; leave it out for all of them |
| `limit` | no | Default 5, maximum 20 |

Output:

```
- [long] OSV scan: modernc.org/sqlite (2026-12-26) id=8f3a...
  v1.62.0, no advisory reported. Do not rescan.
```

**The `id` is always in the output line.** `memory_forget` needs it, and an
agent that cannot get the id cannot remove a wrong memory.

The `kind` and the `tag` narrow the search, so "every lesson about the
parser" is one call instead of reading everything and picking by hand. The
tag is matched as a whole word: `api` does not match `apidocs`.

Search: FTS5 on whole words (`porter unicode61`), with a scan over the
scoped rows as the fallback when no whole word matches - natural language
rarely shares a whole token with a stored fact.

Ranking: `bm25 relevance + recency (half-life 60 days) + usage reinforcement
(0.15 per use, half-life 45 days, cap 12) + feedback weight (half-life 90
days)`.

The reinforcement cap is deliberately high (12, not 1.5). With a low cap an
item recalled twenty times scores the same as one recalled ten times - the
signal "this keeps being useful" is lost, and a wrong memory can stay at
the top of the ranking just because it keeps coming up. The cap of 12 makes
the reinforcement mean something while never letting usage outweigh the
match itself.

### `memory_update`

Changes a memory in place.

```json
{ "id": "8f3a...", "body": "v1.62.0, no advisory reported.", "tags": ["osv", "sqlite"] }
```

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | The memory to change |
| `title` | no | The new title; leave it out to keep the current one |
| `body` | no | The new body; leave it out to keep the current one |
| `tags` | no | The new tags; leave it out to keep the current ones |

The id, the lifetime and the feedback stay. A memory that is right but says
it badly is not a memory to throw away and write again: the new one would get
a new id, a new lifetime and no feedback, and the old one would sit there
next to it. The search index follows the change.

To replace a memory that is *factually wrong*, use `memory_write` with
`supersedes` instead - that also marks the old one as corrected.

### `memory_stats`

Reports the state of the store for this project.

```
- notes: 12
- facts: 88
- habits: 2
- expired: 0
- queued writes: 0
```

### `memory_audit`

Reports the memories that want attention. An audit is not a search: it asks
what is wrong with the store itself.

```
3 memories want attention:
- the parser lives in internal/store (says the same thing as 91c2...) id=8f3a...
- Never commit the lock file (a habit that nothing has applied to yet) id=2b60...
- Midtrans versioning (was reported as wrong) id=5d8e...
```

Four things make a memory worth a look: it was reported as wrong and is
still served; it is a habit that nothing applies to any more; it is a memory
nobody has used; two memories say the same thing. The id is in the output,
so a finding can be acted on with `memory_forget`, `memory_update`, or a
correction.

The overlap for "says the same thing" is looser than the one the write path
uses (0.65 against 0.85). The write path refuses a memory that is the same
as one it already holds, so the two that get through - the ones that are
nearly the same but not quite - are exactly the ones an audit should point
at.

### `memory_export` and `memory_import`

Hand the memories over as JSON, and take them in again.

```json
// memory_export
{ "tier": "long", "kind": "fact", "limit": 50, "offset": 0 }
```

The export comes in pages, because the store of a big project is a lot of
text - 129 memories was 350 KB of JSON. The result says how many there are
in all, and `offset` walks through them.

Each record carries its id, tier, kind, tags, lifetime and feedback, so an
import restores the memories as they are instead of restarting their life.

```json
// memory_import
{ "text": "<the JSON of an export>" }
```

The records come from outside, so they are checked: a record without a
title is not a memory, and a record with a broken number is not a
timestamp. Both are counted as skipped rather than written as something
empty.

A record whose id is already in the store is left alone. An import is
usually a restore, and a restore that overwrites a memory with a copy of
itself would lose whatever changed in between - and a restore that is run
twice must not change the store the second time. To change a memory that is
already there, use `memory_update`.

A record that is not global is filed under the project it is imported into.
The project id of a record is a hash of a path on the machine it was
written on, so on another machine that hash names nothing.

The import holds a habit to a week, like the write path does: a record
that says a habit lives for ten years does not get to make that true.

### `memory_feedback`

Reports how a memory turned out. This is what makes memories improve over
time: a wrong one gets demoted instead of being left at the top of the
ranking.

```json
{ "id": "8f3a...", "outcome": "corrected", "correction": "the parser lives in internal/parser" }
```

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | The id of the memory being rated |
| `outcome` | yes | `useful`, `dead_end`, or `corrected` |
| `correction` | no | The right answer, when the outcome is `corrected` |

| Outcome | Effect |
|---|---|
| `useful` | raises the weight by +1.0 |
| `dead_end` | lowers the weight by -1.0 |
| `corrected` | lowers the weight by -3.0, marks the memory as corrected, and **cuts its TTL to 7 days** |

The correction weight ages: the longer ago a memory was corrected, the less
its demotion counts, because the world may have moved on and the memory may
be right again. The 7-day TTL makes sure a corrected memory does not expire
on the spot - and does not keep its old place for a year either.

**The `correction` field is stored on the memory.** A later session that
meets the same wrong memory can read what it should have said, without
having to rediscover it. A later correction replaces the earlier text.

To put the right answer in place rather than only demoting the wrong one,
write a new memory with `supersedes` set to the id of the wrong memory.

### `memory_forget`

Removes one memory.

```json
{ "id": "8f3a..." }
```

Returns `Removed <id>.` or `No memory with id <id>.`

A wrong memory is worse than no memory. If a finding turns out to be wrong,
remove it - do not leave it there.

### The bulk tools

Three bulk tools, one for each way of changing memories. They exist for one
reason: an agent that found five facts should call one tool, not five. The
whole batch lands in one transaction, so it costs one write instead of five.

#### `memory_write_bulk`

```json
{
  "items": [
    { "title": "OSV scan: modernc.org/sqlite", "body": "v1.62.0, no advisory", "tier": "long", "kind": "cache", "scope": "global" },
    { "title": "layout project", "body": "parser lives in internal/parser", "tier": "long", "kind": "fact" }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `items` | yes | Array of items; each takes the same fields as `memory_write` |

Result:

```
Stored 2 memories in one transaction.
- 8f3a...
- 91c2...
- 4d7b... was already remembered, not written again
```

An item that already exists is not written twice - and the duplicate check
also runs inside a batch, so two items that say the same thing do not both
land.

#### `memory_forget_bulk`

```json
{ "ids": ["8f3a...", "91c2...", "no-such-id"] }
```

Result:

```
Removed 2 memories in one transaction.
1 id was not found.
```

An id that is not there does not stop the rest of the batch.

#### `memory_feedback_bulk`

```json
{
  "items": [
    { "id": "8f3a...", "outcome": "useful" },
    { "id": "91c2...", "outcome": "corrected", "correction": "the parser lives in internal/parser" }
  ]
}
```

Result:

```
Recorded 2 outcomes in one transaction.
- 8f3a...: 1
- 91c2...: -3
```

An id that is not there is reported back (`no memory with that id`) without
stopping the rest of the batch. Each outcome has the same effect as the
single `memory_feedback`: `useful` +1.0, `dead_end` -1.0, `corrected` -3.0
and the item's TTL cut to 7 days.

## 7. What goes into the prompt

Every request to the model gets two blocks in the system prompt.

**Habits** first, because that is how to work before what is known:

```
## Habits

- Git workflow: Work on a branch, commit with a semantic message, and never push without being asked.
```

The `## Habits` block appears only when a habit fits. The budget of 600
characters decides how many fit - there is no count for its own sake - and a
habit that says the same thing as one that is already there is dropped.

A habit is not served in the memory digest below. The habit block is the
only place it appears, so the same words are never paid for twice on one
request.

Then the **memory** block. It always carries the instruction, even when the
store is empty - an agent that never sees the store never looks in it:

```
## Memory

You have a memory store from previous sessions. Read it before answering, write back what was expensive to learn, and report how each memory you used turned out.

- [mem] OSV scan: modernc.org/sqlite: v1.62.0, no advisory reported. Do not rescan…
- [note] plan in progress: read the schema first before touching the query
```

`[mem]` = long tier, `[note]` = short tier. The marker tells the model which
of them still holds tomorrow and which only holds right now.

At most 6 memories are injected. The query for the injection is the **last
user message**, so the memories that are injected are the ones relevant to
what is being asked.

The instruction is three sentences, about 40 tokens. It is paid for on every
request, so it says only what the agent cannot get elsewhere: that the store
exists, and that it has to be read, written to, and rated. The tool names are
already in the agent's tool schema, and the details are in `memory_guides`,
so repeating them here would cost tokens on every request for nothing.

## 8. Picking up where the last session stopped

A new session in opencode starts blind. It knows the project it is in, and
it knows nothing about what the last session found or left open. That is
what the **resume** block is for, and it goes into the **first request of a
session** only - after that the agent has the transcript and does not need
it.

```
## Where this project stands

Project: opencode-memory
- plan in progress: the parser is half done, the tests still fail on the edge case
- OSV scan: modernc.org/sqlite: v1.62.0, no advisory reported
```

The open work comes first: a note about what is in progress is worth more
to a fresh session than a fact it will look up again. The project name comes
from the folder, because the project id is a hash and a hash cannot be
placed.

The block costs about 600 tokens, once per session. It is built from the
same store as the memory block, but it asks a different question: not "what
matches what was just asked" but "what was left open". The memories the
memory block already served are left out of it, and so are the memories the
agent reported as wrong - a corrected memory is not project truth.

### After a compaction

A compaction replaces the history with a summary, and the agent is left
without the context it had. The block comes back then, because the session
is blind again. The same goes for the habits and the memory instruction:
they are injected on every request, and a request without user text - which
is what a compaction can leave behind - still gets them.

## 9. The sidebar panel

One line in the sidebar footer:

```
🧠 12 mem · 3 note · 2 habit · 84K
```

`mem` = long tier items that have not expired, `note` = short tier, `habit`
= the standing instructions this project asked for, the last number = the
size of the file. The habits are counted apart from the memories: a habit is
a way of working, a fact is a thing that was learned, and mixing them would
make the counter lie about what is remembered. The `habit` part only appears
when there are any.

The panel is read-only: it opens the same file without writing, so it cannot
lock the server's writes.

## 10. When to recall, when to write

Practical rules for an agent:

1. **Recall first** before an operation that was done before and cost
   something: a dependency scan, an API lookup, a large file read, a long
   test suite. If the memory is there, use it - do not repeat the work.
2. **Write after** a finding that was expensive to get. `tier: "long"`,
   `kind: "cache"`, `scope: "global"` when the fact holds across projects.
3. **Write a note** when you are mid-task and need something 12 hours from
   now: the plan, the paths already checked, the questions still open.
4. **Feedback** when a memory turned out useful (`useful`), led nowhere
   (`dead_end`), or was wrong (`corrected`). A wrong memory is worse than
   no memory - report it, do not leave it.
5. **Correct** when a memory was wrong and the right answer is known: report
   `corrected` with the correction, then write the right answer with
   `supersedes` set to the id of the wrong one. The wrong memory is marked
   as corrected and the right one takes its place.
6. **Forget** when a memory no longer applies at all.
7. **Bulk** when more than one memory changes: `memory_write_bulk`,
   `memory_forget_bulk`, `memory_feedback_bulk`. One call, one transaction -
   cheaper than the single tool called over and over.

## 11. Integration with a skill pack or another agent

This plugin is not MCP - there is no MCP server to run. Another agent needs
the tool names and the shape of their inputs.

### Registering the tools

```ts
const tools = [
  {
    name: "memory_guides",
    input: { topic: '"workflow" | "tiers" | "scope" | "search" | "feedback" | "habits" | "bulk" | "upkeep" | "all"' },
    // -> the guide as text
  },
  {
    name: "memory_habit",
    input: { query: "string" },
    // -> "- Git workflow: ..."
  },
  {
    name: "memory_recall",
    input: { query: "string", tier: '"short" | "long"', kind: "string", tag: "string", limit: "number" },
    // -> "- [long] title (date) id=uuid\n  body"
  },
  {
    name: "memory_write",
    input: {
      title: "string",
      body: "string",
      tier: '"short" | "long"',
      kind: '"note" | "fact" | "lesson" | "decision" | "procedure" | "cache" | "habit"',
      tags: "string[]",
      ttl_hours: "number",
      scope: '"project" | "global"',
      supersedes: "uuid",
    },
    // -> "Stored as <uuid> in the <tier> tier."
  },
  {
    name: "memory_update",
    input: { id: "uuid", title: "string", body: "string", tags: "string[]" },
    // -> "Updated <uuid>."
  },
  {
    name: "memory_forget",
    input: { id: "uuid" },
  },
  {
    name: "memory_feedback",
    input: {
      id: "uuid",
      outcome: '"useful" | "dead_end" | "corrected"',
      correction: "string",
    },
    // -> "Recorded corrected on <id>. Its net feedback is now -3. Correction noted: ..."
  },
  {
    name: "memory_write_bulk",
    input: { items: "Array<{ title, body, tier, kind, tags, ttl_hours, scope, supersedes }>" },
    // -> "Stored 2 memories in one transaction.\n- <uuid>\n- <uuid>"
  },
  {
    name: "memory_forget_bulk",
    input: { ids: "string[]" },
    // -> "Removed 2 memories in one transaction."
  },
  {
    name: "memory_feedback_bulk",
    input: { items: "Array<{ id, outcome, correction }>" },
    // -> "Recorded 2 outcomes in one transaction.\n- <id>: 1"
  },
  {
    name: "memory_stats",
    input: {},
    // -> "- notes: 12\n- facts: 88\n- habits: 2\n- expired: 0\n- queued writes: 0"
  },
  {
    name: "memory_audit",
    input: { limit: "number" },
    // -> "3 memories want attention:\n- title (reason) id=uuid"
  },
  {
    name: "memory_export",
    input: { tier: '"short" | "long"', kind: "string", limit: "number", offset: "number" },
    // -> "129 memories, showing 50 from 0.\n{ \"version\": 1, \"items\": [...] }"
  },
  {
    name: "memory_import",
    input: { items: "Array<object>", text: "string" },
    // -> "Wrote 2 memories."
  },
]
```

### Outside opencode

The tools live inside the opencode plugin, so they cannot be called as MCP.
An agent outside opencode has two roads:

- **Inside opencode**: use `memory_recall` / `memory_write` directly.
- **Outside opencode**: read the SQLite file with ordinary SQL:

```bash
sqlite3 ~/.opencode/memories/memory.db \
  "SELECT tier, kind, title, body FROM items WHERE expires_at > unixepoch() AND project_id = 'global' LIMIT 10"
```

## 12. How the file is kept

| Thing | What happens |
|---|---|
| Expired memories | Pruned when the plugin starts, every 15 minutes, and when it closes |
| Write-ahead log | Folded back into the file (`wal_checkpoint(TRUNCATE)`) with each prune and at close |
| Deleted rows | `VACUUM` at close gives the pages back |
| Older files | Migrated in place: missing columns added, the old trigram index dropped, the search index rebuilt |

The search index is a plain FTS5 table, not an external-content one. An
external-content table keeps its index in step with the table by hand, and a
hand-kept index that gets out of step makes SQLite fail the next write with
`database disk image is malformed`. A plain table holds its own copy, so that
failure cannot happen.

The substring fallback is a scan over the scoped rows, not an index. The
trigram index it replaced was the biggest thing in the file - 1.36 MB of a
2.1 MB database, because every three characters of every body were indexed
twice.

## 13. Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `OPENCODE_MEMORY_PATH` | `$HOME/.opencode/memories` | Folder where the memory file lives |

## 14. Deliberately not here

- Embedding / vector search. FTS5 plus a substring scan is enough, and it
  needs no external model and no extra dependency.
- Sync between machines. `memory_export` and `memory_import` move the
  memories, but nothing moves them on its own.
- An interactive TUI panel. The counter is read-only.
- Integration with an existing memory store. This plugin has its own file,
  so an existing store is left untouched.
- Permanent memories. Every item has a TTL; what is used stays, what is not
  used is cleaned up.
