/**
 * The policy: which tier, which scope, how long it lives, and when it is written.
 *
 * The service sits between the tools and the store. It owns the write queue -
 * an agent that writes three notes in a row should cost one transaction, not
 * three - and the digest cache, so a session that turns ten times in a minute
 * reads the memory once.
 */
import { randomUUID } from "node:crypto"
import { openStore, type NewItem, type Store } from "./db"
import { GLOBAL_SCOPE } from "./paths"
import {
  countByTier,
  findDuplicate,
  KIND_MIN_HOURS,
  listHabitMemories,
  listRecent,
  overlap,
  recordFeedback,
  remove,
  removeMany,
  search,
  tokenize,
  touch,
  TTL_HOURS,
  type FeedbackOutcome,
  type Hit,
  type Item,
  type Tier,
} from "./store"
import { BUILTIN_HABITS, formatHabits, isLightTask, pickHabits, type Habit } from "./habits"

export interface WriteInput {
  title: string
  body: string
  tier: Tier
  kind: string
  tags: string[]
  /** How long the item lives, in hours. Overrides the tier default. */
  ttl_hours?: number
  /** `global` puts the item in every project. Long tier only. */
  scope: "project" | "global"
  session_id: string
}

export interface WriteResult {
  id: string
  /** True when an item with the same content already existed. */
  duplicate: boolean
  duplicate_of?: string
}

/**
 * One item as it is waiting to be written.
 *
 * The queue holds the item itself, because a duplicate check reads the
 * database - and a queued item is not in the database yet.
 */
interface Queued {
  item: NewItem
  tokens: Set<string>
}

/** An item as it comes out of a bulk write. */
export interface BulkFeedbackEntry {
  id: string
  outcome: FeedbackOutcome
}

/** The outcome of one item of a bulk feedback. */
export interface BulkFeedbackResult {
  id: string
  /** False when no memory has that id. */
  ok: boolean
  feedback?: number
  expires_at?: number
}

/** How often the queue is flushed, in milliseconds. */
const FLUSH_INTERVAL_MS = 2000
/** How many queued writes force a flush. */
const FLUSH_THRESHOLD = 20
/** How long a cached digest stays valid, in milliseconds. */
const DIGEST_TTL_MS = 30_000
/** The overlap above which two memories are the same memory. */
const DUPLICATE_THRESHOLD = 0.85
/** How often expired memories are removed from the file, in milliseconds. */
const PRUNE_INTERVAL_MS = 15 * 60 * 1000

export interface Service {
  readonly store: Store
  readonly project_id: string
  write(input: WriteInput): WriteResult
  /** Writes several memories at once, in one transaction. */
  writeMany(inputs: readonly WriteInput[]): WriteResult[]
  recall(query: string, options: { tier?: Tier; limit?: number }): Hit[]
  /** The most recent memories, newest first. This is how an agent finds an id. */
  recent(options: { tier?: Tier; limit?: number }): Item[]
  forget(id: string): boolean
  /** Removes several memories at once, in one transaction. */
  forgetMany(ids: readonly string[]): number
  /** The outcome of a memory that was used: useful, dead end, or corrected. */
  feedback(id: string, outcome: FeedbackOutcome): { feedback: number; expires_at: number } | undefined
  /** Reports the outcome of several memories at once, in one transaction. */
  feedbackMany(entries: readonly BulkFeedbackEntry[]): BulkFeedbackResult[]
  /** The digest of the memories worth injecting into a prompt. */
  digest(query: string, limit: number): string
  /** The habits that ride along with a task. */
  habits(query: string, limit?: number): Habit[]
  stats(): { short: number; long: number; expired: number; queued: number }
  flush(): void
  close(): void
}

/**
 * Opens the memory service for one project.
 *
 * The store is opened once per plugin instance. The project id is the one
 * opencode derived from the workspace path, so a memory written in one
 * project is never served to another.
 */
export function createService(project_id: string, path: string): Service {
  const store = openStore(path)
  const queue: Queued[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let pruneTimer: ReturnType<typeof setInterval> | undefined
  let digestCache: { key: string; value: string; at: number } | undefined

  // Expired memories are removed when the plugin starts and every so often
  // after it. Without this the file only ever grows: the expiry stops the
  // memory from being served, but it stays on disk.
  const prune = () => {
    try {
      store.prune(Math.floor(Date.now() / 1000))
      // The log grows with every write and is only folded back into the file
      // when SQLite decides to. On a real file it reached 4 MB next to a
      // 2 MB database. The prune runs every fifteen minutes, so the fold
      // runs with it.
      store.checkpoint()
    } catch {
      // A locked file is not a reason to break the session.
    }
  }
  prune()
  pruneTimer = setInterval(prune, PRUNE_INTERVAL_MS)
  pruneTimer.unref?.()

  const flush = () => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    if (queue.length === 0) return
    const batch = queue.splice(0, queue.length)
    store.writeBatch(batch.map((entry) => entry.item))
  }

  const schedule = () => {
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      flush()
    }, FLUSH_INTERVAL_MS)
    timer.unref?.()
  }

  const write = (input: WriteInput): WriteResult => {
    const now = Math.floor(Date.now() / 1000)
    const tier = input.tier
    const scope = input.scope === "global" && tier === "long" ? GLOBAL_SCOPE : project_id
    const tierHours = TTL_HOURS[tier]
    // Knowledge lives longer than a note, whatever tier it was filed under:
    // a week at the very least, so a week of not working does not lose it.
    const floor = KIND_MIN_HOURS[input.kind] ?? 0
    const ttl = Math.max(
      input.ttl_hours && input.ttl_hours > 0 ? input.ttl_hours : tierHours,
      floor,
    )
    const tokens = tokenize(`${input.title} ${input.body}`)
    const duplicate = findDuplicate(store, { title: input.title, body: input.body }, { project_id: scope, now })
    if (duplicate) return { id: duplicate.id, duplicate: true, duplicate_of: duplicate.id }
    // A queued item is not in the file yet, so the duplicate check cannot see
    // it. Two writes of the same memory in one flush window would both land.
    for (const entry of queue) {
      if (overlap(tokens, entry.tokens) > DUPLICATE_THRESHOLD) {
        return { id: entry.item.id, duplicate: true, duplicate_of: entry.item.id }
      }
    }
    const item: NewItem = {
      id: randomUUID(),
      tier,
      kind: input.kind,
      title: input.title,
      body: input.body,
      tags: input.tags,
      project_id: scope,
      session_id: input.session_id,
      created_at: now,
      updated_at: now,
      expires_at: now + Math.floor(ttl * 3600),
      ttl_hours: Math.floor(ttl),
    }
    queue.push({ item, tokens })
    if (queue.length >= FLUSH_THRESHOLD) flush()
    else schedule()
    digestCache = undefined
    return { id: item.id, duplicate: false }
  }

  /**
   * Writes several memories at once.
   *
   * The batch goes into the same queue as a single write, so it costs one
   * transaction instead of one per item. The duplicate check runs against the
   * queue as well, so two items of the same batch that say the same thing
   * do not both land.
   */
  const writeMany = (inputs: readonly WriteInput[]): WriteResult[] => {
    const results: WriteResult[] = []
    for (const input of inputs) results.push(write(input))
    // The batch is flushed right away: the agent asked for these to be
    // stored, so waiting out the flush window would leave them unreadable.
    flush()
    return results
  }

  const recall = (query: string, options: { tier?: Tier; limit?: number } = {}): Hit[] => {
    // A queued write is not in the file yet, so a recall right after a write
    // would miss it. The queue is flushed first: the agent's own memory has
    // to be readable by the agent.
    flush()
    const now = Math.floor(Date.now() / 1000)
    const tiers = options.tier ? [options.tier] : (["short", "long"] as const)
    const hits = search(store, query, {
      project_id,
      tiers: [...tiers],
      limit: options.limit ?? 5,
      now,
    })
    // A recalled memory is a memory that proved useful, so it is given more
    // life. A memory nobody recalls runs out and is pruned.
    for (const hit of hits) touch(store, hit.item.id, now, hit.item.ttl_hours)
    return hits
  }

  const recent = (options: { tier?: Tier; limit?: number } = {}): Item[] => {
    flush()
    const now = Math.floor(Date.now() / 1000)
    const tiers = options.tier ? [options.tier] : (["short", "long"] as const)
    const items = listRecent(store, {
      project_id,
      limit: options.limit ?? 5,
      now,
      tiers: [...tiers],
    })
    return items
  }

  const digest = (query: string, limit: number): string => {
    const key = `${query}\u0000${limit}`
    const now = Date.now()
    if (digestCache && digestCache.key === key && now - digestCache.at < DIGEST_TTL_MS) return digestCache.value
    const hits = recall(query, { limit })
    const value = format(hits)
    digestCache = { key, value, at: now }
    return value
  }

  const forget = (id: string): boolean => {
    const removed = remove(store, id)
    if (removed) digestCache = undefined
    return removed
  }

  /**
   * Removes several memories at once, in one transaction.
   *
   * The count of the memories that were there is returned, so the caller can
   * tell the agent that some ids were unknown.
   */
  const forgetMany = (ids: readonly string[]): number => {
    const removed = removeMany(store, ids)
    if (removed > 0) digestCache = undefined
    return removed
  }

  const feedback = (id: string, outcome: FeedbackOutcome): { feedback: number; expires_at: number } | undefined => {
    const result = recordFeedback(store, id, outcome, Math.floor(Date.now() / 1000))
    if (result) digestCache = undefined
    return result
  }

  /**
   * Reports the outcome of several memories at once.
   *
   * Each outcome is its own row, so one unknown id does not hold up the
   * rest: the entry for it comes back with ok false.
   */
  const feedbackMany = (entries: readonly BulkFeedbackEntry[]): BulkFeedbackResult[] => {
    const now = Math.floor(Date.now() / 1000)
    const results: BulkFeedbackResult[] = []
    // One transaction for the whole batch: the outcomes land together, so a
    // failure in the middle does not leave half of them applied.
    store.db.transaction(() => {
      for (const entry of entries) {
        const result = recordFeedback(store, entry.id, entry.outcome, now)
        if (!result) {
          results.push({ id: entry.id, ok: false })
          continue
        }
        results.push({ id: entry.id, ok: true, feedback: result.feedback, expires_at: result.expires_at })
      }
    })()
    if (results.some((result) => result.ok)) digestCache = undefined
    return results
  }

  /**
   * The habits that ride along with a task.
   *
   * The habit memories of the project come first: they are the ones this
   * codebase asked for, and they outrank the built-in ones. The built-in
   * habits fill what is left.
   *
   * A written habit applies when the task names one of its tags, or when it
   * has no tags and the task is light.
   *
   * The list is short on purpose. Three lines of habit cost less than one
   * paragraph, and the paragraph would cost itself on every request.
   */
  const habits = (query: string, limit?: number): Habit[] => {
    flush()
    const now = Math.floor(Date.now() / 1000)
    const max = limit ?? 3
    const light = isLightTask(query)
    const picked: Habit[] = []
    const text = query.toLowerCase()
    for (const memory of listHabitMemories(store, { project_id, now })) {
      if (picked.length >= max) break
      const applies =
        memory.keywords.length > 0
          ? memory.keywords.some((keyword) => text.includes(keyword.toLowerCase()))
          : light
      if (applies) picked.push({ id: "", title: memory.title, body: memory.body })
    }
    if (picked.length < max) {
      for (const habit of pickHabits(query, { light, limit: max - picked.length })) {
        picked.push(habit)
      }
    }
    return picked
  }

  const stats = () => {
    const now = Math.floor(Date.now() / 1000)
    const counts = countByTier(store, project_id, now)
    return { ...counts, queued: queue.length }
  }

  return {
    store,
    project_id,
    write,
    writeMany,
    recall,
    recent,
    forget,
    forgetMany,
    feedback,
    feedbackMany,
    digest,
    habits,
    stats,
    flush,
    close() {
      flush()
      if (pruneTimer) clearInterval(pruneTimer)
      // The file is closed for good, so this is the moment to give back the
      // space of the expired memories and to fold the write-ahead log back
      // in. Without it the file only ever grows.
      store.prune(Math.floor(Date.now() / 1000))
      store.compact()
      store.checkpoint()
      store.close()
    },
  }
}

/**
 * The instruction that rides with the memory.
 *
 * The agent has to know the store is there, or it never looks. The text is
 * one paragraph, and it says the three things that matter: the store is
 * yours, read it before you answer, and close the loop when you are done.
 */
export const MEMORY_INSTRUCTION = `This session has a memory store. It holds what previous sessions
found out, so read it before you answer instead of working from scratch:
recall what is already known, and do not guess what a memory would say.
Write back what was expensive to learn, and report the outcome of every
memory you used - a memory that was wrong is worse than no memory.`

/**
 * The digest of the memories: the lines that go into the prompt.
 *
 * One line per memory, with the tier marked, so the model can tell a note
 * that expires tomorrow from a fact that outlives the project.
 */
export function format(hits: readonly Hit[]): string {
  if (hits.length === 0) return ""
  const lines = hits.map((hit) => {
    const marker = hit.item.tier === "short" ? "[note]" : "[mem]"
    const body = hit.item.body.replace(/\s+/g, " ").trim()
    const text = body.length > 400 ? `${body.slice(0, 400)}…` : body
    return `- ${marker} ${hit.item.title}: ${text}`
  })
  return lines.join("\n")
}

/** Removes one item. Kept separate so the service does not import the whole store surface. */
export type { Item } from "./store"
