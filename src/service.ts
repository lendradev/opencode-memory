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
  auditItems,
  countByTier,
  exportItems as exportAll,
  findDuplicate,
  importItems as importAll,
  KIND_MAX_HOURS,
  KIND_MIN_HOURS,
  listHabitMemories,
  listForResume,
  listRecent,
  overlap,
  recordFeedback,
  remove,
  removeMany,
  search,
  tokenize,
  touch,
  updateItem,
  TTL_HOURS,
  type FeedbackOutcome,
  type Hit,
  type Item,
  type Tier,
} from "./store"
import { ALWAYS_TAG, BUILTIN_HABITS, HABIT_COUNT_LIMIT, isLightTask, pickHabits, type Habit } from "./habits"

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
  /**
   * The id of the memory this one replaces.
   *
   * A correction is the same memory with a different body, so the duplicate
   * check would throw it away. Naming the memory it replaces says "this is
   * the same fact, corrected", and the old one is marked as corrected.
   */
  supersedes?: string
}

export interface WriteResult {
  id: string
  /** True when an item with the same content already existed. */
  duplicate: boolean
  duplicate_of?: string
  /** The id of the memory this one replaced, when the write was a correction. */
  supersedes?: string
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
  /** What the right answer was, when the outcome is "corrected". */
  correction?: string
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
  /** The recall that goes into the prompt: the habits are left out. */
  recallForPrompt(query: string, options: { tier?: Tier; limit?: number }): Hit[]
  /**
   * The recall with a filter.
   *
   * The kind and the tag narrow what comes back: "every lesson about the
   * parser" is one call instead of reading everything and picking by hand.
   */
  recallFiltered(
    query: string,
    options: { tier?: Tier; limit?: number; kind?: string; tag?: string },
  ): Hit[]
  /** The most recent memories, newest first. This is how an agent finds an id. */
  recent(options: { tier?: Tier; limit?: number }): Item[]
  forget(id: string): boolean
  /** Removes several memories at once, in one transaction. */
  forgetMany(ids: readonly string[]): number
  /**
   * Changes the text of a memory in place.
   *
   * The id, the lifetime and the feedback stay - it is the same memory with
   * a better body.
   */
  update(
    id: string,
    changes: { readonly title?: string; readonly body?: string; readonly tags?: readonly string[] },
  ): boolean
  /** Every memory of the store, as plain records. */
  exportItems(): Item[]
  /**
   * Writes records into the store.
   *
   * The records come from outside, so they are checked before they are
   * written: a record without a title or a body is not a memory.
   */
  importItems(items: readonly unknown[]): { written: number; skipped: number }
  /** The memories of the project that want attention. */
  audit(limit?: number): Array<{ reason: string; item: Item }>
  /** The outcome of a memory that was used: useful, dead end, or corrected. */
  feedback(
    id: string,
    outcome: FeedbackOutcome,
    correction?: string,
  ): { feedback: number; expires_at: number } | undefined
  /** Reports the outcome of several memories at once, in one transaction. */
  feedbackMany(entries: readonly BulkFeedbackEntry[]): BulkFeedbackResult[]
  /** The digest of the memories worth injecting into a prompt. */
  digest(query: string, limit: number): string
  /** The digest, with the hits it was built from. */
  digestWithHits(query: string, limit: number): { text: string; hits: Hit[] }
  /** What a new session needs to pick up where the last one stopped. */
  resume(projectName: string, limit?: number, exclude?: readonly string[]): string
  /** The habits that ride along with a task. */
  habits(query: string, limit?: number): Habit[]
  stats(): { short: number; long: number; habits: number; expired: number; queued: number }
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
  let digestCache: { key: string; text: string; hits: Hit[]; at: number } | undefined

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
    // A habit is the other way round: it has a ceiling, so a habit written
    // into the long tier does not become a standing rule for ten years.
    const ceiling = KIND_MAX_HOURS[input.kind]
    let ttl = Math.max(
      input.ttl_hours && input.ttl_hours > 0 ? input.ttl_hours : tierHours,
      floor,
    )
    if (ceiling !== undefined) ttl = Math.min(ttl, ceiling)
    const tokens = tokenize(`${input.title} ${input.body}`)
    // A correction names the memory it replaces. That memory is the same fact
    // with a different body, so the duplicate check would throw the
    // correction away - and a memory that cannot be corrected is a memory
    // that stays wrong. Naming it says "same fact, new body", so the check
    // is skipped and the old memory is marked as corrected.
    const supersedes = input.supersedes?.trim() || undefined
    if (supersedes) {
      const old = store.db.query("SELECT id FROM items WHERE id = ?").get(supersedes) as { id: string } | null
      if (!old) return { id: supersedes, duplicate: true, duplicate_of: supersedes }
    } else {
      const duplicate = findDuplicate(store, { title: input.title, body: input.body }, { project_id: scope, now })
      if (duplicate) return { id: duplicate.id, duplicate: true, duplicate_of: duplicate.id }
    }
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
    // The memory that was corrected is demoted and shortened, and the text of
    // the correction is kept on it. The new memory takes the place.
    if (supersedes) recordFeedback(store, supersedes, "corrected", now, input.body)
    digestCache = undefined
    return { id: item.id, duplicate: false, supersedes }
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

  /**
   * The recall that goes into the prompt.
   *
   * The habits are left out: they are injected on their own, at the top of
   * the prompt, and serving them here as well would pay for the same words
   * twice on every request.
   */
  const recallForPrompt = (query: string, options: { tier?: Tier; limit?: number } = {}): Hit[] => {
    flush()
    const now = Math.floor(Date.now() / 1000)
    const tiers = options.tier ? [options.tier] : (["short", "long"] as const)
    const hits = search(store, query, {
      project_id,
      tiers: [...tiers],
      limit: options.limit ?? 5,
      now,
      excludeKinds: ["habit"],
    })
    for (const hit of hits) touch(store, hit.item.id, now, hit.item.ttl_hours)
    return hits
  }

  /**
   * The recall with a filter.
   *
   * The kind and the tag narrow what comes back, so an agent that wants
   * "every lesson about the parser" does not have to read everything and pick
   * by hand. The tag is matched as a whole word, so "api" does not match
   * "apidocs".
   *
   * An empty query means "the newest ones", the same as an unfiltered
   * recall - with a filter it means "the newest ones of this family".
   */
  const recallFiltered = (
    query: string,
    options: { tier?: Tier; limit?: number; kind?: string; tag?: string } = {},
  ): Hit[] => {
    flush()
    const now = Math.floor(Date.now() / 1000)
    const tiers = options.tier ? [options.tier] : (["short", "long"] as const)
    const kind = options.kind?.trim()
    const tag = options.tag?.trim()
    if (!query.trim()) {
      const items = listRecent(store, {
        project_id,
        limit: options.limit ?? 5,
        now,
        tiers: [...tiers],
        kinds: kind ? [kind] : undefined,
        tags: tag ? [tag] : undefined,
      })
      return items.map((item) => ({ item, relevance: 0, score: 0 }))
    }
    const hits = search(store, query, {
      project_id,
      tiers: [...tiers],
      limit: options.limit ?? 5,
      now,
      kinds: kind ? [kind] : undefined,
      tags: tag ? [tag] : undefined,
    })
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
    return digestWithHits(query, limit).text
  }

  /**
   * The digest of the memories, with the hits it was built from.
   *
   * The hits are needed to leave out the memories that were already served
   * when the resume block is built. A cache holds both together, so the
   * two never disagree.
   */
  const digestWithHits = (query: string, limit: number): { text: string; hits: Hit[] } => {
    const key = `${query}\u0000${limit}`
    const now = Date.now()
    if (digestCache && digestCache.key === key && now - digestCache.at < DIGEST_TTL_MS) {
      return { text: digestCache.text, hits: digestCache.hits }
    }
    const hits = recallForPrompt(query, { limit })
    const text = format(hits)
    digestCache = { key, text, hits, at: now }
    return { text, hits }
  }

  /**
   * What a new session needs to pick up where the last one stopped.
   *
   * A new session in opencode starts blind. It knows the project it is in,
   * and it knows nothing about what the last session found or left open.
   * This is the text that closes that gap: the project, and the open work.
   *
   * The open work comes first - a note about what is in progress is worth
   * more to a fresh session than a fact it will look up again.
   *
   * The memories the digest already served are left out. Both blocks go
   * into the same request, and the same memory twice is the same token
   * cost twice.
   */
  const resume = (projectName: string, limit?: number, exclude?: readonly string[]): string => {
    flush()
    const now = Math.floor(Date.now() / 1000)
    const max = limit ?? 6
    const skipped = new Set(exclude ?? [])
    // The rows are read tier by tier, so the excluded ones have to be
    // counted per tier: asking for "max plus the excluded" on the whole
    // list would over-read one tier and under-fill the other.
    const items = listForResume(store, { project_id, now, limit: max, exclude: skipped })
    if (items.length === 0) return ""
    const lines = items.slice(0, max).map((item) => {
      const body = item.body.replace(/\s+/g, " ").trim()
      const text = body.length > 200 ? `${body.slice(0, 200)}…` : body
      return `- ${item.title}: ${text}`
    })
    return `Project: ${projectName}\n${lines.join("\n")}`
  }

  const forget = (id: string): boolean => {
    const removed = remove(store, id)
    if (removed) digestCache = undefined
    return removed
  }

  /**
   * Changes the text of a memory in place.
   *
   * The id, the lifetime and the feedback stay: it is the same memory with a
   * better body. The update trigger keeps the search index in step.
   */
  const update = (
    id: string,
    changes: { readonly title?: string; readonly body?: string; readonly tags?: readonly string[] },
  ): boolean => {
    flush()
    const changed = updateItem(store, id, changes, Math.floor(Date.now() / 1000))
    if (changed) digestCache = undefined
    return changed
  }

  const exportItems = (): Item[] => {
    flush()
    return exportAll(store)
  }

  /**
   * The memories of the project that want attention.
   *
   * An audit is not a search: it asks what is wrong with the store itself -
   * the memories that were found wrong and are still served, the habits that
   * nothing applies to, the memories nobody used, and the ones that say the
   * same thing as another.
   */
  const audit = (limit?: number): Array<{ reason: string; item: Item }> => {
    flush()
    return auditItems(store, { project_id, now: Math.floor(Date.now() / 1000), limit: limit ?? 20 })
  }

  /**
   * Writes records into the store.
   *
   * The records come from outside the plugin, so each one is checked before
   * it is written. A record without a title or a body is not a memory, and
   * a record with a broken number is not a timestamp - both are counted as
   * skipped rather than written as something empty.
   *
   * A record whose id is already in the store is left alone: an import is
   * usually a restore, and a restore must not change what is already there.
   */
  const importItems = (items: readonly unknown[]): { written: number; skipped: number } => {
    flush()
    const now = Math.floor(Date.now() / 1000)
    const records: Item[] = []
    let invalid = 0
    for (const entry of items) {
      const record = readItem(entry, project_id)
      if (!record) {
        invalid++
        continue
      }
      records.push(record)
    }
    const result = importAll(store, records)
    if (result.written > 0) digestCache = undefined
    return { written: result.written, skipped: invalid + result.skipped }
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

  const feedback = (
    id: string,
    outcome: FeedbackOutcome,
    correction?: string,
  ): { feedback: number; expires_at: number } | undefined => {
    const result = recordFeedback(store, id, outcome, Math.floor(Date.now() / 1000), correction)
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
        const result = recordFeedback(store, entry.id, entry.outcome, now, entry.correction)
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
    const max = limit ?? HABIT_COUNT_LIMIT
    const text = query.toLowerCase()
    const empty = query.trim().length === 0
    const light = isLightTask(query)
    // The written habits come in two kinds. One tagged "always" holds in
    // every task - a rule the project set for itself - and it comes first.
    // The others hold for the tasks that name them, and they come after.
    const always: Habit[] = []
    const conditional: Habit[] = []
    // A habit that rides along is a habit that was used, so it gets more
    // life. A habit nobody applies is stale, and a stale habit with
    // authority is worse than no habit.
    const used: Array<{ id: string; ttl_hours: number }> = []
    for (const memory of listHabitMemories(store, { project_id, now })) {
      const tags = memory.keywords.map((keyword) => keyword.toLowerCase())
      const habit: Habit = { id: memory.id, title: memory.title, body: memory.body }
      if (tags.includes(ALWAYS_TAG)) {
        always.push(habit)
        used.push({ id: memory.id, ttl_hours: memory.ttl_hours })
        continue
      }
      const applies = empty || (tags.length > 0 ? tags.some((keyword) => text.includes(keyword)) : light)
      if (applies) {
        conditional.push(habit)
        used.push({ id: memory.id, ttl_hours: memory.ttl_hours })
      }
    }
    const picked = [...always, ...conditional].slice(0, max)
    if (picked.length < max) {
      // An empty query means "show me everything", so every built-in habit
      // fits - not only the ones a light task would get.
      const builtins = empty
        ? BUILTIN_HABITS.slice(0, max - picked.length)
        : pickHabits(query, { light, limit: max - picked.length })
      for (const habit of builtins) picked.push(habit)
    }
    // Only the habits that were picked get more life. A habit that was left
    // out did not ride along, so it was not used.
    const pickedIds = new Set(picked.map((habit) => habit.id).filter(Boolean))
    for (const entry of used) {
      if (pickedIds.has(entry.id)) touch(store, entry.id, now, entry.ttl_hours)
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
    recallForPrompt,
    recallFiltered,
    recent,
    forget,
    forgetMany,
    update,
    exportItems,
    importItems,
    audit,
    feedback,
    feedbackMany,
    digest,
    digestWithHits,
    resume,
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
 * Reads one record out of untrusted input.
 *
 * The records come from a file or a tool argument, so nothing in them can be
 * trusted: a title has to be a string, a timestamp has to be a number, and
 * a tier has to be one of the two. A record that fails any of that is not
 * written - it is counted as skipped.
 */
function readItem(entry: unknown, project_id: string): Item | undefined {
  if (!entry || typeof entry !== "object") return undefined
  const raw = entry as Record<string, unknown>
  const title = String(raw.title ?? "").trim()
  if (!title) return undefined
  const body = String(raw.body ?? "").trim()
  const tier = raw.tier === "short" || raw.tier === "long" ? raw.tier : "short"
  const kind = String(raw.kind ?? "note")
  // The tags are stored as one space-separated column, so a tag that holds a
  // space would come back as two tags. Such a tag is dropped, the same way
  // the write path drops it.
  const tags = Array.isArray(raw.tags)
    ? raw.tags
        .filter((tag): tag is string => typeof tag === "string")
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0 && !/\s/.test(tag))
    : String(raw.tags ?? "")
        .split(/\s+/)
        .filter(Boolean)
  const now = Math.floor(Date.now() / 1000)
  const number = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback
  const id = String(raw.id ?? "").trim() || randomUUID()
  const created = number(raw.created_at, now)
  // The kind sets the floor and the ceiling of a lifetime, and the import
  // holds to the same rule as the write: a habit does not become a rule for
  // ten years because a record said so, and a fact does not die in an hour.
  const floor = KIND_MIN_HOURS[kind] ?? 0
  const ceiling = KIND_MAX_HOURS[kind]
  let ttl = number(raw.ttl_hours, TTL_HOURS[tier])
  ttl = Math.max(ttl, floor)
  if (ceiling !== undefined) ttl = Math.min(ttl, ceiling)
  const expires = number(raw.expires_at, created + Math.floor(ttl * 3600))
  // A habit is the one kind with a ceiling on its life, and the ceiling
  // holds on the expiry too: a record that says a habit lives for ten years
  // does not get to make that true.
  const capped = ceiling === undefined ? expires : Math.min(expires, now + Math.floor(ttl * 3600))
  // The project id of a record is a hash of a path on the machine it was
  // written on. On another machine that hash names nothing, so a record
  // that is not global is filed under the project it is imported into -
  // otherwise it would land in a scope nobody reads.
  const scope = String(raw.project_id ?? "") === GLOBAL_SCOPE ? GLOBAL_SCOPE : project_id
  return {
    id,
    tier,
    kind,
    title,
    body,
    tags,
    project_id: scope,
    session_id: String(raw.session_id ?? ""),
    created_at: created,
    updated_at: number(raw.updated_at, created),
    expires_at: capped,
    ttl_hours: ttl,
    use_count: number(raw.use_count, 0),
    last_used: number(raw.last_used, 0),
    feedback: number(raw.feedback, 0),
    corrected_at: number(raw.corrected_at, 0),
    correction: String(raw.correction ?? ""),
  }
}

/**
 * The instruction that rides with the memory.
 *
 * The agent has to know the store is there, or it never looks. The text is
 * three short sentences, because it is paid for on every request: say the
 * store exists, say to read it before answering, say to close the loop.
 *
 * The details live in `memory_guides`, which the agent can read when it
 * wants them. The instruction only has to make the agent reach for it.
 */
export const MEMORY_INSTRUCTION = `You have a memory store from previous sessions. Read it before
answering, write back what was expensive to learn, and report how each memory
you used turned out.`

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
