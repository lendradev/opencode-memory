/**
 * The tools the agent uses to write and read its own memory.
 *
 * Three tools, and no more: write, recall, forget. The agent controls what
 * enters the memory, and the plugin puts the useful part of it into the
 * prompt on its own.
 */
import type { Service, WriteInput } from "./service"
import type { FeedbackOutcome, Tier } from "./store"

const TIER_VALUES = ["short", "long"] as const

/** Reads a tier out of an untrusted argument. */
function readTier(value: unknown): Tier {
  return TIER_VALUES.includes(value as Tier) ? (value as Tier) : "short"
}

/** Reads a string list out of an untrusted argument. */
function readTags(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean)
}

/** The tool that stores a memory. */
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
          enum: ["note", "fact", "lesson", "decision", "procedure", "cache"],
          description: "What kind of memory it is.",
        },
        tags: { type: "array", items: { type: "string" }, description: "Words the next search would use." },
        ttl_hours: { type: "number", description: "How long it lives, in hours. Overrides the tier default." },
        scope: {
          type: "string",
          enum: ["project", "global"],
          description: "'global' only works with tier 'long': the memory is then served to every project.",
        },
      },
      required: ["title", "body"],
    },
    options: { codemode: false },
    execute: async (input: unknown, context: { readonly sessionID: string }) => {
      const args = (input ?? {}) as Record<string, unknown>
      const title = String(args.title ?? "").trim()
      const body = String(args.body ?? "").trim()
      if (!title) return { content: "memory_write needs a title." }
      const request: WriteInput = {
        title,
        body,
        tier: readTier(args.tier),
        kind: String(args.kind ?? "note"),
        tags: readTags(args.tags),
        scope: args.scope === "global" ? "global" : "project",
        session_id: context.sessionID,
      }
      if (args.ttl_hours !== undefined) request.ttl_hours = Number(args.ttl_hours)
      const result = service.write(request)
      if (result.duplicate) {
        return { content: `Already remembered as ${result.duplicate_of}. Nothing was written twice.` }
      }
      return { content: `Stored as ${result.id} in the ${request.tier} tier.` }
    },
  }
}

/** The tool that reads memories back. */
export function recallTool(service: Service) {
  return {
    name: "memory_recall",
    description:
      "Search the memory for what a previous session found out. Use it when a task depends on something you were told earlier - an API's exact signature, a path that was already searched, the result of an expensive check that does not need to be repeated. The scope is this project plus the global facts. Leave the query out to list the most recent memories instead, which is how you find the id of a memory you want to remove.",
    input: {
      type: "object",
      properties: {
        query: { type: "string", description: "The words to search for. A whole word or two is enough." },
        tier: { type: "string", enum: ["short", "long"], description: "Search one tier only. Omit for both." },
        limit: { type: "number", description: "How many memories to return. Defaults to 5." },
      },
    },
    options: { codemode: false },
    execute: async (input: unknown) => {
      const args = (input ?? {}) as Record<string, unknown>
      const query = String(args.query ?? "").trim()
      const limit = args.limit === undefined ? 5 : Math.max(1, Math.min(20, Number(args.limit)))
      const tier = args.tier === undefined ? undefined : readTier(args.tier)
      const items = query
        ? service.recall(query, { limit, tier }).map((hit) => hit.item)
        : service.recent({ limit, tier })
      if (items.length === 0) {
        return { content: query ? `Nothing in memory for "${query}".` : "The memory is empty." }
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
      const result = service.feedback(id, outcome)
      if (!result) return { content: `No memory with id ${id}.` }
      const correction = String(args.correction ?? "").trim()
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
