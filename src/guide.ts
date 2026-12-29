/**
 * The guide: how to use this plugin, as text an agent can read.
 *
 * The tool descriptions say what each tool takes. They cannot say when to
 * call it, what the ranking rewards, or which mistakes cost a memory its
 * place. That is what the guide is for: the policy the tools implement, in
 * words, so an agent that has never used the plugin can still use it right.
 *
 * The text lives here, apart from the tools, because it is documentation
 * about the plugin - not behaviour. One file, one owner.
 */

/** The topics the guide can answer. */
export const GUIDE_TOPICS = ["workflow", "tiers", "scope", "search", "feedback", "habits", "bulk", "upkeep", "all"] as const

export type GuideTopic = (typeof GUIDE_TOPICS)[number]

/** One topic of the guide, apart from "all". */
export type GuideSection = Exclude<GuideTopic, "all">

/** The text of every topic. */
const TOPICS: Record<GuideSection, string> = {
  workflow: `## Memory: the loop

Recall before, write after, close the loop.

1. **Recall first** before any operation that was done before and cost
   something: a dependency scan, an API lookup, a large file read, a long
   test suite. A memory that already holds the answer turns that work into
   one tool call.
2. **Write after** a finding that was expensive to get: what it is, how to
   reproduce it, and where it applies. Use tier "long" and a kind that
   matches the content.
3. **Write a note** for things needed in the next hours, not beyond: the
   plan in progress, the paths already searched, the open questions.
4. **Report the outcome** of every memory you actually used. A memory that
   was wrong and left in place is worse than no memory: it keeps answering
   with the wrong thing.
5. **Forget** a memory that is no longer true at all.
6. **Use the bulk tools** when more than one memory changes. One call, one
   transaction - cheaper than the single tool called repeatedly.

Tools: memory_recall, memory_write, memory_write_bulk, memory_feedback,
memory_feedback_bulk, memory_forget, memory_forget_bulk, memory_update,
memory_stats, memory_audit, memory_export, memory_import.`,

  tiers: `## Memory: tier, kind, TTL

Two tiers, one file. Every memory has a TTL; none is permanent. A memory
that is recalled gets its expiry pushed out by its own lifetime, so being
used is what keeps it alive. A memory nobody uses runs out and is pruned.

| tier | For | TTL |
|---|---|---|
| short | working notes: plan in progress, paths found, open questions | 12 hours |
| long | facts that stay true: a library's API, a project layout, an expensive scan result | 3650 days (10 years) |

\`kind\` sets a floor, because knowledge outlives the task that produced it:

| kind | For | Minimum TTL |
|---|---|---|
| note | working note | follows the tier (12 hours in short) |
| fact | fact about a system, API or configuration | 7 days |
| lesson | lesson from a failure | 7 days |
| decision | a decision and its reason | 7 days |
| procedure | steps that can be repeated | 7 days |
| cache | the result of an expensive check | 7 days |
| habit | a standing instruction about how to work | 7 days, and no more |

The final TTL is max(ttl_hours, kind floor, tier default). A "short" memory
of kind "fact" lives 7 days, not 12 hours; a "long" memory of kind "note"
lives 10 years. \`ttl_hours\` overrides the tier default but never the kind
floor.

A habit is the one kind with a ceiling: a way of working that lives for ten
years is a rule nobody re-checks, so a habit lives a week. It keeps that
week by being used - a habit that rides along with a task gets its life
pushed out, one like every other memory.`,

  scope: `## Memory: scope

Every memory carries a project id, taken from the opencode project of the
workspace. Two workspaces have different ids, so a memory written in one
project is never served in another. A search always looks at this project
plus the global ones.

\`scope: "global"\` (long tier only) puts the memory in every project. Use it
only for facts that hold everywhere - the result of a scan of one package
version, a toolchain gotcha that is not tied to a codebase.

\`scope: "project"\` (the default) keeps the memory inside this workspace.
Everything about a specific codebase belongs here: its layout, its APIs, its
decisions.

Global memories are checked for duplicates against global memories only; a
project memory is checked against its own project and the global ones it
inherits.`,

  search: `## Memory: how a recall finds things

Lookup is FTS5 on whole words (porter stemming, unicode61). If no whole
word matches, a scan over the scoped rows finds the items that share a
substring of three characters or more. Natural language rarely shares a
whole token with a stored fact, so the fallback is what makes recall work
in practice.

Ranking is: lexical relevance + decayed recency + usage reinforcement +
feedback weight.

- relevance: bm25, a title match counts more than a body match, a tag match
  counts more than a body match.
- recency: half-life 60 days.
- reinforcement: 0.15 per use, half-life 45 days, capped at 12.
- feedback: useful +1.0, dead end -1.0, corrected -3.0, half-life 90 days.

A query of one or two words is enough. Leave the query out to list the most
recent memories instead - that is how you find the id of a memory you want
to remove.

A recall can be narrowed: \`kind\` keeps one kind of memory, \`tag\` keeps
the memories filed under one word. The tag is matched as a whole word, so
"api" does not match "apidocs". Use them when you want one family of
memories - "every lesson about the parser" - instead of reading everything
and picking by hand.`,

  feedback: `## Memory: closing the loop

Feedback is not a log. It changes the ranking immediately, and the effect
decays over time (half-life 90 days), so a memory that keeps being wrong
loses its place and a memory that keeps proving useful rises.

| outcome | When | Effect |
|---|---|---|
| useful | it was right and helped | +1.0 |
| dead_end | it led nowhere | -1.0 |
| corrected | it was wrong | -3.0, marked as corrected, and its TTL cut to 7 days |

A corrected memory is not deleted by the correction. It may be right again
after a change, but it must not keep its old place in the ranking while
that is unproven.

When you report "corrected", give the correction field: what the right
answer was. The store keeps it on the memory, so a later session that
meets the same wrong memory can read what it should have said.

To put the right answer in place, write a new memory with the
\`supersedes\` field set to the id of the wrong one. The new memory is
written even though it says the same thing - that is what supersedes is
for - and the old one is marked as corrected with the new body as its
correction. The id of the wrong memory comes from memory_recall.

If you use several memories in one piece of work, use memory_feedback_bulk:
one call, one transaction.`,

  habits: `## Memory: the habits

A habit is not a memory. A memory holds a fact about the world; a habit holds
a way of working. The memory is asked for, the habit shows up.

Habits are injected automatically with every request they apply to, at the
top of the prompt, before the memory. They are short on purpose: a habit is
one line, and at most three of them ride along. The built-in ones are:

- Light task: a light task is answered and stopped. Nothing there is worth a
  memory - no write, no feedback, no cleanup.
- Git workflow: work on a branch, commit with a semantic message, never push
  without being asked.
- Verify before done: do not report done without a tool result from after the
  last edit.

A habit applies when the task names one of its words, or - for the light task
habit - when the task is short and asks for an answer rather than a change.

You can write a habit yourself: a memory of kind "habit" whose body is the
instruction and whose tags are the words that make it apply. The tag
"always" makes it apply to every task. A habit body is cut to 240
characters, and it lives for a week unless it keeps being used - a standing
instruction that outlives its own week is a stale instruction with
authority.

Read the habits of a task with memory_habit.`,

  bulk: `## Memory: the bulk tools

Three bulk tools, one for each way of changing memories. They exist for one
reason: an agent that found five facts should call one tool, not five. The
whole batch lands in one transaction, so it costs one write instead of
five.

| tool | Input | Result |
|---|---|---|
| memory_write_bulk | items: [{ title, body, tier, kind, tags, ttl_hours, scope }] | "Stored N memories in one transaction." plus the ids |
| memory_forget_bulk | ids: [uuid] | "Removed N memories in one transaction." plus how many ids were not found |
| memory_feedback_bulk | items: [{ id, outcome, correction }] | "Recorded N outcomes in one transaction." plus the new net feedback per id

The duplicate check runs inside a batch too, so two items of one batch that
say the same thing do not both land. An unknown id is reported back without
stopping the rest of the batch.`,

  upkeep: `## Memory: the upkeep tools

Four tools that are not about adding a memory, but about the store itself.

| tool | For |
|---|---|
| memory_update | changing a memory that is right but says it badly |
| memory_stats | the state of the store: notes, facts, habits, expired, queued |
| memory_audit | the memories that want attention |
| memory_export / memory_import | moving the memories to another store, or back |

**memory_update** changes the text and keeps the id, the lifetime and the
feedback. A memory that is nearly right is not a memory to throw away and
write again - the new one would get a new id and no feedback, and the old
one would sit there next to it. Use it for a wrong detail or a stale line.
For a memory that is factually wrong, use memory_write with supersedes
instead - that also marks the old one as corrected.

**memory_audit** asks what is wrong with the store, not what matches a
word. It names the memories that were reported as wrong and are still
served, the habits nothing applies to any more, the memories nobody used,
and the ones that say the same thing as another. The id is in the output, so
a finding can be acted on.

**memory_export** hands the memories over as JSON, in pages - the store of
a big project is a lot of text, so it comes with a limit and an offset.
**memory_import** takes them in again; a record that is not a memory is
counted as skipped, not written as something empty. A record that is
already in the store is left alone - an import is a restore, and a restore
must not change what is already there.`,
}

/**
 * The guide for one topic.
 *
 * An unknown topic falls back to the workflow, which is the part an agent
 * needs first.
 */
export function guide(topic?: string): string {
  const name = (topic ?? "workflow").trim().toLowerCase()
  if (name === "all") {
    return Object.values(TOPICS).join("\n\n")
  }
  const found = (GUIDE_TOPICS as readonly string[]).includes(name) ? (name as GuideSection) : undefined
  return TOPICS[found ?? "workflow"]
}
