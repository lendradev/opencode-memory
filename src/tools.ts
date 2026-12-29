/**
 * The tools the agent uses to write and read its own memory.
 *
 * Seven tools: guide, write, recall, forget, feedback, and a bulk version of
 * each of the three that change something. The agent controls what enters the
 * memory, and the plugin puts the useful part of it into the prompt on its
 * own.
 */
import { GUIDE_TOPICS, guide } from "./guide"
import { formatHabits } from "./habits"
import type { Service, WriteInput } from "./service"
import type { FeedbackOutcome, Tier } from "./store"

const TIER_VALUES = ["short", "long"] as const

/** Reads a tier out of an untrusted argument. */
function readTier(value: unknown): Tier {
  return TIER_VALUES.includes(value as Tier) ? (value as Tier) : "short"
}

/**
 * Reads a string list out of an untrusted argument.
 *
 * The tags are stored as one space-separated column, so a tag that holds a
 * space would come back as two tags. Such a tag is dropped rather than cut
 * in half: a tag of "the parser" would be filed under "the" and "parser",
 * and neither is what was meant.
 */
function readTags(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !/\s/.test(entry))
}

/**
 * Reads a number out of an untrusted argument.
 *
 * The argument comes from the agent, so it can be anything - a string, a
 * NaN, a negative. A number that is not a number is not a number: it is
 * replaced by the fallback, so a bad limit gives the default instead of an
 * empty result that looks like an empty store.
 */
function readNumber(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.floor(number)))
}

/**
 * The tool that lists the habits.
 *
 * The habits ride along with a task on their own. This tool is for the
 * agent that wants to see them before it starts: what the plugin expects of
 * it, and which habit it wrote itself.
 */
export function habitTool(service: Service) {
  return {
    name: "memory_habit",
    description:
      "List the habits that ride along with a task: short standing instructions about how to work, such as the git workflow, the verify-before-done rule, or the way this project always wants to be worked in. They are injected automatically, so call this when you want to see them, or to add one of your own by writing a memory of kind 'habit'.",
    input: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The task, to see which habits apply to it. Omit for all of them.",
        },
      },
    },
    options: { codemode: false },
    execute: async (input: unknown) => {
      const args = (input ?? {}) as Record<string, unknown>
      const query = String(args.query ?? "").trim()
      const habits = query ? service.habits(query) : service.habits("")
      if (habits.length === 0) return { content: "No habits apply." }
      return { content: formatHabits(habits) }
    },
  }
}

/**
 * The tool that explains how to use this plugin.
 *
 * The other tool descriptions say what each tool takes. This one says when
 * to call it and what the plugin rewards, which is the part a description
 * cannot carry. An agent that reads it once knows the whole loop: recall
 * before, write after, close the loop.
 */
export function guideTool() {
  return {
    name: "memory_guides",
    description:
      "Read how to use this memory plugin: when to recall, when to write, which tier and kind to pick, what the ranking rewards, and how feedback changes it. Call it once at the start of a task that depends on what a previous session found out, or whenever the policy is unclear. Topics: 'workflow' (the loop), 'tiers' (tier, kind, TTL), 'scope' (project vs global), 'search' (how recall finds and ranks), 'feedback' (closing the loop), 'habits' (the standing instructions), 'bulk' (the bulk tools), 'upkeep' (changing, auditing and moving memories), 'all' (everything).",
    input: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          enum: [...GUIDE_TOPICS],
          description: "Which part of the guide to read. Omit for the workflow.",
        },
      },
    },
    options: { codemode: false },
    execute: async (input: unknown) => {
      const args = (input ?? {}) as Record<string, unknown>
      const topic = args.topic === undefined ? undefined : String(args.topic).trim().toLowerCase()
      return { content: guide(topic) }
    },
  }
}

/**
 * The tool that stores a memory.
 */
export function writeTool(service: Service) {
  return {
    name: "memory_write",
    description:
      "Store something worth remembering. Use tier 'short' for working notes that only matter for this task or session (plans in progress, paths found, open questions) and tier 'long' for facts that stay true across sessions (a library's API, a project's layout, the result of an expensive check). Long items live a year by default; short ones twelve hours. scope 'global' puts a long item in every project, so use it only for facts that hold everywhere, such as a scan result for a package version.",
    input: {
      type: "object",
      properties: {
        title: { type: "string", description: "One line naming what this memory is about." },
        body: { type: "string", description: "The memory itself: the fact, the finding, the note." },
        tier: { type: "string", enum: ["short", "long"], description: "How long it should live." },
        kind: {
          type: "string",
          enum: ["note", "fact", "lesson", "decision", "procedure", "cache", "habit"],
          description: "What kind of memory it is.",
        },
        tags: { type: "array", items: { type: "string" }, description: "Words the next search would use. One word each: a tag holding a space would be filed under two words, so it is dropped." },
        ttl_hours: { type: "number", description: "How long it lives, in hours. Overrides the tier default." },
        scope: {
          type: "string",
          enum: ["project", "global"],
          description: "'global' only works with tier 'long': the memory is then served to every project.",
        },
        supersedes: {
          type: "string",
          description:
            "The id of the memory this one replaces. Use it to correct a memory: the new one is written even though it says the same thing, and the old one is marked as corrected with this body as its correction.",
        },
      },
      required: ["title", "body"],
    },
    options: { codemode: false },
    execute: async (input: unknown, context: { readonly sessionID: string }) => {
      const args = (input ?? {}) as Record<string, unknown>
      const request = readWriteInput(args, context.sessionID)
      if (!request) return { content: "memory_write needs a title." }
      const result = service.write(request)
      if (result.duplicate) {
        return { content: `Already remembered as ${result.duplicate_of}. Nothing was written twice.` }
      }
      if (result.supersedes) {
        return {
          content: `Stored as ${result.id} in the ${request.tier} tier. It replaces ${result.supersedes}, which is now marked as corrected.`,
        }
      }
      return { content: `Stored as ${result.id} in the ${request.tier} tier.` }
    },
  }
}

/**
 * Reads a write request out of an untrusted argument.
 *
 * The single write and the bulk write share this, so a bulk item is held to
 * the same rules as a single one.
 */
function readWriteInput(args: Record<string, unknown>, sessionID: string): WriteInput | undefined {
  const title = String(args.title ?? "").trim()
  const body = String(args.body ?? "").trim()
  if (!title) return undefined
  const request: WriteInput = {
    title,
    body,
    tier: readTier(args.tier),
    kind: String(args.kind ?? "note"),
    tags: readTags(args.tags),
    scope: args.scope === "global" ? "global" : "project",
    session_id: sessionID,
  }
  if (args.ttl_hours !== undefined) request.ttl_hours = Number(args.ttl_hours)
  const supersedes = String(args.supersedes ?? "").trim()
  if (supersedes) request.supersedes = supersedes
  return request
}

/**
 * The tool that stores several memories in one call.
 *
 * An agent that found five facts calls this once instead of five times: the
 * batch lands in one transaction, so it costs one write, not five.
 */
export function writeBulkTool(service: Service) {
  return {
    name: "memory_write_bulk",
    description:
      "Store several memories at once. Use this instead of calling memory_write repeatedly when you have more than one thing worth remembering - the whole batch lands in one transaction, so it costs one write instead of one per memory. Each item takes the same fields as memory_write. An item that says the same thing as an existing memory is not written twice; the result names the id it was already stored under.",
    input: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "The memories to store.",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "One line naming what this memory is about." },
              body: { type: "string", description: "The memory itself: the fact, the finding, the note." },
              tier: { type: "string", enum: ["short", "long"], description: "How long it should live." },
              kind: {
                type: "string",
                enum: ["note", "fact", "lesson", "decision", "procedure", "cache", "habit"],
                description: "What kind of memory it is.",
              },
              tags: { type: "array", items: { type: "string" }, description: "Words the next search would use." },
              ttl_hours: { type: "number", description: "How long it lives, in hours. Overrides the tier default." },
              scope: {
                type: "string",
                enum: ["project", "global"],
                description: "'global' only works with tier 'long': the memory is then served to every project.",
              },
              supersedes: {
                type: "string",
                description: "The id of the memory this one replaces. Use it to correct a memory.",
              },
            },
            required: ["title", "body"],
          },
        },
      },
      required: ["items"],
    },
    options: { codemode: false },
    execute: async (input: unknown, context: { readonly sessionID: string }) => {
      const args = (input ?? {}) as Record<string, unknown>
      const items = Array.isArray(args.items) ? args.items : []
      if (items.length === 0) return { content: "memory_write_bulk needs at least one item." }
      const requests: WriteInput[] = []
      for (const entry of items) {
        const request = readWriteInput((entry ?? {}) as Record<string, unknown>, context.sessionID)
        if (request) requests.push(request)
      }
      if (requests.length === 0) return { content: "memory_write_bulk needs items with a title." }
      const results = service.writeMany(requests)
      const stored = results.filter((result) => !result.duplicate)
      const duplicates = results.filter((result) => result.duplicate)
      const lines = [
        `Stored ${stored.length} ${stored.length === 1 ? "memory" : "memories"} in one transaction.`,
      ]
      for (const result of stored) lines.push(`- ${result.id}`)
      for (const result of duplicates) lines.push(`- ${result.id} was already remembered, not written again`)
      return { content: lines.join("\n") }
    },
  }
}

/** The tool that reads memories back. */
export function recallTool(service: Service) {
  return {
    name: "memory_recall",
    description:
      "Search the memory for what a previous session found out. Use it when a task depends on something you were told earlier - an API's exact signature, a path that was already searched, the result of an expensive check that does not need to be repeated. The scope is this project plus the global facts. Leave the query out to list the most recent memories instead, which is how you find the id of a memory you want to remove. Narrow it with kind and tag when you want one family of memories: kind 'lesson' for what went wrong before, tag 'api' for everything filed under that word.",
    input: {
      type: "object",
      properties: {
        query: { type: "string", description: "The words to search for. A whole word or two is enough." },
        tier: { type: "string", enum: ["short", "long"], description: "Search one tier only. Omit for both." },
        kind: {
          type: "string",
          enum: ["note", "fact", "lesson", "decision", "procedure", "cache", "habit"],
          description: "Search one kind only. Omit for all of them.",
        },
        tag: { type: "string", description: "Search one tag only, matched as a whole word. Omit for all of them." },
        limit: { type: "number", description: "How many memories to return. Defaults to 5." },
      },
    },
    options: { codemode: false },
    execute: async (input: unknown) => {
      const args = (input ?? {}) as Record<string, unknown>
      const query = String(args.query ?? "").trim()
      const limit = readNumber(args.limit, 5, 1, 20)
      const tier = args.tier === undefined ? undefined : readTier(args.tier)
      const kind = args.kind === undefined ? undefined : String(args.kind).trim()
      const tag = args.tag === undefined ? undefined : String(args.tag).trim()
      const items =
        kind || tag
          ? service.recallFiltered(query, { limit, tier, kind, tag }).map((hit) => hit.item)
          : query
            ? service.recall(query, { limit, tier }).map((hit) => hit.item)
            : service.recent({ limit, tier })
      if (items.length === 0) {
        if (query) return { content: `Nothing in memory for "${query}".` }
        // A filter that matches nothing is not the same as an empty store:
        // the store may hold plenty of memories of another kind.
        if (kind) return { content: `No memory of kind "${kind}"${tag ? ` tagged "${tag}"` : ""}.` }
        if (tag) return { content: `No memory tagged "${tag}".` }
        return { content: "The memory is empty." }
      }
      // The id is part of the line, because memory_forget needs it. An agent
      // that cannot get the id cannot remove a wrong memory.
      const lines = items.map((item) => {
        const when = new Date(item.updated_at * 1000).toISOString().slice(0, 10)
        return `- [${item.tier}] ${item.title} (${when}) id=${item.id}\n  ${item.body.replace(/\s+/g, " ").trim()}`
      })
      return { content: lines.join("\n") }
    },
  }
}

/** The tool that reports how a memory turned out. */
export function feedbackTool(service: Service) {
  return {
    name: "memory_feedback",
    description:
      "Report how a memory turned out. Use 'useful' when it was right and helped, 'dead_end' when it led nowhere, and 'corrected' when it was wrong - 'corrected' demotes it in the ranking and shortens its life, and the correction field says what the right answer was. A memory that is wrong is worse than no memory, so report it instead of leaving it.",
    input: {
      type: "object",
      properties: {
        id: { type: "string", description: "The id of the memory the feedback is about." },
        outcome: {
          type: "string",
          enum: ["useful", "dead_end", "corrected"],
          description: "How the memory turned out.",
        },
        correction: { type: "string", description: "What the right answer was, when the outcome is 'corrected'." },
      },
      required: ["id", "outcome"],
    },
    options: { codemode: false },
    execute: async (input: unknown) => {
      const args = (input ?? {}) as Record<string, unknown>
      const id = String(args.id ?? "").trim()
      if (!id) return { content: "memory_feedback needs an id." }
      const outcome = readOutcome(args.outcome)
      if (!outcome) return { content: `memory_feedback needs an outcome: useful, dead_end or corrected.` }
      const correction = String(args.correction ?? "").trim()
      const result = service.feedback(id, outcome, correction)
      if (!result) return { content: `No memory with id ${id}.` }
      const suffix = correction ? ` Correction noted: ${correction}` : ""
      return { content: `Recorded ${outcome} on ${id}. Its net feedback is now ${result.feedback}.${suffix}` }
    },
  }
}

/** Reads an outcome out of an untrusted argument. */
function readOutcome(value: unknown): FeedbackOutcome | undefined {
  const text = String(value ?? "").trim().toLowerCase()
  return text === "useful" || text === "dead_end" || text === "corrected" ? text : undefined
}

/**
 * The tool that changes a memory in place.
 *
 * A memory that is nearly right is not a memory to throw away and write
 * again: the new one would get a new id, a new lifetime and no feedback, and
 * the old one would sit there next to it. This tool keeps the id and fixes
 * the text.
 */
export function updateTool(service: Service) {
  return {
    name: "memory_update",
    description:
      "Change the text of a memory that is already stored. Use it when a memory is right but says it badly - a wrong detail, a missing line, a body that has grown stale. The id, the lifetime and the feedback of the memory stay as they are, so nothing that was learned about it is lost. Give the id the memory_write or memory_recall returned. To replace a memory that is factually wrong, use memory_write with supersedes instead.",
    input: {
      type: "object",
      properties: {
        id: { type: "string", description: "The id of the memory to change." },
        title: { type: "string", description: "The new title. Leave it out to keep the current one." },
        body: { type: "string", description: "The new body. Leave it out to keep the current one." },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "The new tags. Leave it out to keep the current ones.",
        },
      },
      required: ["id"],
    },
    options: { codemode: false },
    execute: async (input: unknown) => {
      const args = (input ?? {}) as Record<string, unknown>
      const id = String(args.id ?? "").trim()
      if (!id) return { content: "memory_update needs an id." }
      const changes: { title?: string; body?: string; tags?: string[] } = {}
      const title = String(args.title ?? "").trim()
      if (title) changes.title = title
      const body = String(args.body ?? "").trim()
      if (body) changes.body = body
      if (Array.isArray(args.tags)) {
        const tags = readTags(args.tags)
        if (tags.length > 0) changes.tags = tags
      }
      if (changes.title === undefined && changes.body === undefined && changes.tags === undefined) {
        return { content: "memory_update needs a title, a body, or tags to change." }
      }
      if (!service.update(id, changes)) return { content: `No memory with id ${id}.` }
      return { content: `Updated ${id}.` }
    },
  }
}

/**
 * The tool that reports the state of the store.
 *
 * The counter in the sidebar shows the totals. This tool shows what is
 * behind them: the memories that ran out, the habits that went stale, the
 * memories that were demoted. An agent that wants to tidy the store needs
 * to see that, and the sidebar cannot say it.
 */
export function statsTool(service: Service) {
  return {
    name: "memory_stats",
    description:
      "Report the state of the memory store for this project: how many notes, facts and habits it holds, how many ran out, and how many writes are still queued. Use it before tidying up, or when the store does not hold what the task needs.",
    input: {
      type: "object",
      properties: {},
    },
    options: { codemode: false },
    execute: async () => {
      const stats = service.stats()
      const lines = [
        `- notes: ${stats.short}`,
        `- facts: ${stats.long}`,
        `- habits: ${stats.habits}`,
        `- expired: ${stats.expired}`,
        `- queued writes: ${stats.queued}`,
      ]
      return { content: lines.join("\n") }
    },
  }
}

/**
 * The tool that hands the memories out as plain data.
 *
 * The store is one SQLite file. A file is a poor way to move memories
 * somewhere else: the schema, the index and the row ids come with it. This
 * tool hands over plain records instead, so whatever holds the memories next
 * can read them without knowing SQLite.
 */
export function exportTool(service: Service) {
  return {
    name: "memory_export",
    description:
      "Hand over the memories of this project as JSON. Use it to move the memories to another store, to keep a copy outside the plugin, or to read the whole store at once when a task needs the full picture and no single search will do. The records carry their id, tier, kind, tags, lifetime and feedback, so an import restores them as they are. The store of a big project is a lot of text, so it comes in pages: the result says how many memories there are in all, and the offset walks through them.",
    input: {
      type: "object",
      properties: {
        tier: { type: "string", enum: ["short", "long"], description: "Export one tier only. Omit for both." },
        kind: {
          type: "string",
          enum: ["note", "fact", "lesson", "decision", "procedure", "cache", "habit"],
          description: "Export one kind only. Omit for all of them.",
        },
        limit: { type: "number", description: "How many records to return. Defaults to 50." },
        offset: { type: "number", description: "Where to start. Defaults to 0." },
      },
    },
    options: { codemode: false },
    execute: async (input: unknown) => {
      const args = (input ?? {}) as Record<string, unknown>
      const all = service.exportItems()
      const tier = args.tier === undefined ? undefined : String(args.tier).trim()
      const kind = args.kind === undefined ? undefined : String(args.kind).trim()
      const limit = readNumber(args.limit, 50, 1, 500)
      const offset = readNumber(args.offset, 0, 0, 1_000_000)
      const filtered = all.filter((item) => (!tier || item.tier === tier) && (!kind || item.kind === kind))
      if (filtered.length === 0) return { content: "The store is empty." }
      const page = filtered.slice(offset, offset + limit)
      const body = JSON.stringify({ version: 1, total: filtered.length, offset, limit, items: page }, null, 2)
      const header = `${filtered.length} ${filtered.length === 1 ? "memory" : "memories"}, showing ${page.length} from ${offset}.`
      return { content: `${header}\n${body}` }
    },
  }
}

/**
 * The tool that takes records in.
 *
 * The records come from outside, so they are checked: a record without a
 * title is not a memory, and one with a broken number is not a timestamp.
 * Both are counted as skipped rather than written as something empty.
 */
export function importTool(service: Service) {
  return {
    name: "memory_import",
    description:
      "Write memories from JSON into the store. Use it to move memories from another store into this one, or to restore a copy that memory_export made. Give the records as an 'items' array, or as 'text' holding the JSON of an export. A record without a title is skipped and counted, not written as an empty memory, and a record whose id is already in the store is left alone - an import is a restore, and it does not change what is already there.",
    input: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "The records to write. Each one takes the same fields as an exported memory.",
          items: { type: "object" },
        },
        text: {
          type: "string",
          description: "The JSON text of an export, as a string. Use this when the records are too many to pass as an array.",
        },
      },
    },
    options: { codemode: false },
    execute: async (input: unknown) => {
      const args = (input ?? {}) as Record<string, unknown>
      let items: unknown[] = []
      // The records can come as an array or as the text of an export. An
      // empty array is not a reason to ignore the text: the caller may have
      // sent both, and the text is the one that holds the records.
      if (Array.isArray(args.items) && args.items.length > 0) {
        items = args.items
      } else {
        const raw = String(args.text ?? args.json ?? "").trim()
        if (!raw) {
          return {
            content: Array.isArray(args.items)
              ? "memory_import needs at least one record."
              : "memory_import needs items, or the JSON text of an export.",
          }
        }
        // The export comes with a header line - how many memories there are
        // and which page is shown - so the JSON starts at the first brace.
        const start = raw.indexOf("{")
        const text = start > 0 ? raw.slice(start) : raw
        try {
          const parsed = JSON.parse(text) as unknown
          items = Array.isArray(parsed)
            ? parsed
            : Array.isArray((parsed as { items?: unknown })?.items)
              ? ((parsed as { items: unknown[] }).items)
              : []
        } catch {
          return { content: "memory_import could not read the JSON." }
        }
      }
      if (items.length === 0) return { content: "memory_import needs at least one record." }
      const result = service.importItems(items)
      const lines = [`Wrote ${result.written} ${result.written === 1 ? "memory" : "memories"}.`]
      if (result.skipped > 0) {
        const word = result.skipped === 1 ? "record was" : "records were"
        lines.push(`${result.skipped} ${word} skipped: they were not memories, or they were already in the store.`)
      }
      return { content: lines.join("\n") }
    },
  }
}

/**
 * The tool that reports what is wrong with the store.
 *
 * A search finds a memory by its words. An audit asks the other question:
 * which memories in this store want attention - the ones that were found
 * wrong and are still served, the habits nothing applies to, the memories
 * nobody ever used, the ones that say the same thing as another.
 */
export function auditTool(service: Service) {
  return {
    name: "memory_audit",
    description:
      "Report the memories of this project that want attention: the ones that were reported as wrong and are still being served, the habits that nothing applies to any more, the memories nobody has used, and the ones that say the same thing as another. Use it before tidying up a store, or when a memory keeps coming back and you do not know why. The id of each memory is in the output, so a finding can be acted on with memory_forget, memory_update, or a correction.",
    input: {
      type: "object",
      properties: {
        limit: { type: "number", description: "How many findings to report. Defaults to 20." },
      },
    },
    options: { codemode: false },
    execute: async (input: unknown) => {
      const args = (input ?? {}) as Record<string, unknown>
      const limit = readNumber(args.limit, 20, 1, 100)
      const findings = service.audit(limit)
      if (findings.length === 0) return { content: "Nothing in this store wants attention." }
      const lines = [`${findings.length} ${findings.length === 1 ? "memory" : "memories"} want attention:`]
      for (const finding of findings) {
        lines.push(`- ${finding.item.title} (${finding.reason}) id=${finding.item.id}`)
      }
      return { content: lines.join("\n") }
    },
  }
}

/** The tool that removes a memory that is no longer true. */
export function forgetTool(service: Service) {
  return {
    name: "memory_forget",
    description:
      "Remove a memory that turned out to be wrong or is no longer useful. Give the id the memory_write or memory_recall returned. A memory that is wrong is worse than no memory, so remove it instead of leaving it.",
    input: {
      type: "object",
      properties: {
        id: { type: "string", description: "The id of the memory to remove." },
      },
      required: ["id"],
    },
    options: { codemode: false },
    execute: async (input: unknown) => {
      const args = (input ?? {}) as Record<string, unknown>
      const id = String(args.id ?? "").trim()
      if (!id) return { content: "memory_forget needs an id." }
      if (!service.forget(id)) return { content: `No memory with id ${id}.` }
      return { content: `Removed ${id}.` }
    },
  }
}

/**
 * The tool that removes several memories in one call.
 *
 * An agent that cleaned up five wrong memories calls this once instead of
 * five times.
 */
export function forgetBulkTool(service: Service) {
  return {
    name: "memory_forget_bulk",
    description:
      "Remove several memories at once. Use this instead of calling memory_forget repeatedly - the whole batch is removed in one transaction. Give the ids the memory_write or memory_recall returned. The result says how many were there and which ids were not found.",
    input: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "string" },
          description: "The ids of the memories to remove.",
        },
      },
      required: ["ids"],
    },
    options: { codemode: false },
    execute: async (input: unknown) => {
      const args = (input ?? {}) as Record<string, unknown>
      const ids = readTags(args.ids)
      if (ids.length === 0) return { content: "memory_forget_bulk needs at least one id." }
      const removed = service.forgetMany(ids)
      const missing = ids.length - removed
      const lines = [`Removed ${removed} ${removed === 1 ? "memory" : "memories"} in one transaction.`]
      if (missing > 0) lines.push(`${missing} ${missing === 1 ? "id was" : "ids were"} not found.`)
      return { content: lines.join("\n") }
    },
  }
}

/**
 * The tool that reports the outcome of several memories in one call.
 *
 * An agent that used four memories and wants to close the loop on all of
 * them calls this once instead of four times.
 */
export function feedbackBulkTool(service: Service) {
  return {
    name: "memory_feedback_bulk",
    description:
      "Report how several memories turned out. Use this instead of calling memory_feedback repeatedly - the whole batch is recorded in one transaction. Each entry takes the same fields as memory_feedback: 'useful' when it was right, 'dead_end' when it led nowhere, and 'corrected' when it was wrong. An id that does not exist is reported back without stopping the rest.",
    input: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description: "The outcomes to record.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "The id of the memory the feedback is about." },
              outcome: {
                type: "string",
                enum: ["useful", "dead_end", "corrected"],
                description: "How the memory turned out.",
              },
              correction: { type: "string", description: "What the right answer was, when the outcome is 'corrected'." },
            },
            required: ["id", "outcome"],
          },
        },
      },
      required: ["items"],
    },
    options: { codemode: false },
    execute: async (input: unknown) => {
      const args = (input ?? {}) as Record<string, unknown>
      const items = Array.isArray(args.items) ? args.items : []
      if (items.length === 0) return { content: "memory_feedback_bulk needs at least one item." }
      const entries: { id: string; outcome: FeedbackOutcome; correction?: string }[] = []
      for (const entry of items) {
        const args2 = (entry ?? {}) as Record<string, unknown>
        const id = String(args2.id ?? "").trim()
        const outcome = readOutcome(args2.outcome)
        if (id && outcome) {
          const correction = String(args2.correction ?? "").trim()
          entries.push(correction ? { id, outcome, correction } : { id, outcome })
        }
      }
      if (entries.length === 0) {
        return { content: "memory_feedback_bulk needs items with an id and an outcome." }
      }
      const results = service.feedbackMany(entries)
      const ok = results.filter((result) => result.ok)
      const lines = [`Recorded ${ok.length} ${ok.length === 1 ? "outcome" : "outcomes"} in one transaction.`]
      for (const result of results) {
        if (result.ok) lines.push(`- ${result.id}: ${result.feedback}`)
        else lines.push(`- ${result.id}: no memory with that id`)
      }
      return { content: lines.join("\n") }
    },
  }
}
