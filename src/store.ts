/**
 * Reading and writing the memories.
 *
 * The store owns the queries; the service owns the policy. That split keeps
 * the SQL in one file and the decisions - which tier, which scope, how long
 * it lives - in one other.
 */
import { createHash } from "node:crypto"
import type { Store } from "./db"
import { cut, HABIT_BODY_LIMIT } from "./habits"
import { GLOBAL_SCOPE } from "./paths"

export type Tier = "short" | "long"

export interface Item {
  id: string
  tier: Tier
  kind: string
  title: string
  body: string
  tags: string[]
  project_id: string
  session_id: string
  created_at: number
  updated_at: number
  expires_at: number
  /** How long the item lives, in hours. A recall moves the expiry by this. */
  ttl_hours: number
  use_count: number
  last_used: number
  /** The net outcome of the feedback on this memory. */
  feedback: number
  /** When the memory was last corrected, as epoch seconds. */
  corrected_at: number
  /** What the right answer was, when the memory was corrected. */
  correction: string
}

export interface Hit {
  item: Item
  /** Lexical relevance, higher is better. */
  relevance: number
  /** The final ranking score: relevance plus recency plus usage. */
  score: number
}

/** How long a memory of each tier lives, in hours. */
export const TTL_HOURS: Record<Tier, number> = {
  short: 12,
  // Ten years. Knowledge should not expire because a project was quiet for a
  // while: the API a library exposes does not change because nobody looked.
  // A memory is still kept alive by being recalled, and a fact that turned
  // out to be wrong is demoted by feedback, not by the calendar.
  long: 24 * 365 * 10,
}

/**
 * The floor for a kind of memory, in hours.
 *
 * Knowledge outlives the task that produced it. A fact about how to optimize
 * a query, a lesson learned the hard way, a decision with a reason - none of
 * those are only useful today. Someone may not touch the code for a week,
 * and the memory has to still be there when they come back.
 *
 * A note is different: it is about this task, so it lives as long as the
 * tier says.
 */
export const KIND_MIN_HOURS: Record<string, number> = {
  fact: 24 * 7,
  lesson: 24 * 7,
  decision: 24 * 7,
  procedure: 24 * 7,
  cache: 24 * 7,
  // A habit is a way of working, so it outlives a note - but not by much. A
  // standing instruction that lives for a year is a stale instruction with
  // authority, so a habit is given a week and then has to be earned again.
  habit: 24 * 7,
}

/**
 * The ceiling for a kind of memory, in hours.
 *
 * A habit is a way of working, and a way of working that lives for ten
 * years is a rule nobody re-checks. It gets a week: it lives that long
 * because it is used, and it has to be earned again after that.
 */
export const KIND_MAX_HOURS: Record<string, number> = {
  habit: 24 * 7,
}

/** Column weights for bm25: a title match says more than a body match. */
const TITLE_WEIGHT = 5.0
const BODY_WEIGHT = 1.0
const TAGS_WEIGHT = 3.0

/** Half-life of the recency weight, in days. */
const RECENCY_HALF_LIFE_DAYS = 60.0
/** Half-life of the usage reinforcement, in days. */
const USAGE_HALF_LIFE_DAYS = 45.0
/** What one recall adds to an item's score. */
const USAGE_REINFORCEMENT = 0.15
/**
 * The ceiling on the reinforcement from usage.
 *
 * The ceiling is high on purpose. A flat low cap makes the reinforcement
 * useless: an item recalled twenty times scores the same as one recalled
 * ten times, and the signal that it keeps proving useful is lost. The cap
 * only exists so that use can never outweigh the match itself.
 */
const USAGE_REINFORCEMENT_CAP = 12.0
/** What one "useful" feedback adds to an item's score. */
const FEEDBACK_USEFUL = 1.0
/** What one "dead end" feedback takes off an item's score. */
const FEEDBACK_DEAD_END = -1.0
/** What one "corrected" feedback takes off an item's score. */
const FEEDBACK_CORRECTED = -3.0
/** Half-life of the feedback weight, in days. */
const FEEDBACK_HALF_LIFE_DAYS = 90.0

/**
 * The token set of an item, cached by a hash of its title and body.
 *
 * The duplicate check compares an incoming item against every stored one, so
 * it tokenizes the same bodies over and over. The cache is keyed by the hash
 * of the text, so a repeated write costs one hash instead of one tokenizing.
 */
const tokenCache = new Map<string, Set<string>>()
const TOKEN_CACHE_LIMIT = 4096

/**
 * The tokens of a text, lowercased and cut into words.
 *
 * A token of one letter is dropped: it matches too much to be evidence. A
 * single digit is kept, because a version is mostly digits - "v1.62.0" and
 * "v1.62.1" are different packages, and a token set that cannot tell them
 * apart calls two different memories one.
 */
export function tokenize(text: string): Set<string> {
  const tokens = new Set<string>()
  for (const raw of text.toLowerCase().split(/[^a-z0-9_.-]+/)) {
    if (raw.length === 0) continue
    if (raw.length === 1 && !/[0-9]/.test(raw)) continue
    tokens.add(raw)
  }
  return tokens
}

/** The token set of a title and body, cached. */
function tokensOf(title: string, body: string): Set<string> {
  const key = createHash("sha256").update(`${title}\u0000${body}`).digest("hex")
  const cached = tokenCache.get(key)
  if (cached) return cached
  const tokens = tokenize(`${title} ${body}`)
  if (tokenCache.size >= TOKEN_CACHE_LIMIT) tokenCache.clear()
  tokenCache.set(key, tokens)
  return tokens
}

/**
 * How much two items overlap, from 0 to 1.
 *
 * Jaccard over the token sets: the share of the union that both sides hold.
 * The union, not the smaller set - a two-word candidate is not the same fact
 * as a four-word memory, even when both of its words are in it.
 */
export function overlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const token of a) if (b.has(token)) shared++
  return shared / new Set([...a, ...b]).size
}

/**
 * The query terms of a search, cut into the tokens worth matching.
 *
 * The words an agent would type are the ones that matter; a two-letter word
 * matches too much to be evidence.
 */
export function queryTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^a-z0-9_.-]+/))].filter((term) => term.length >= 2)
}

/** Quotes a term for an FTS5 MATCH expression. */
function quote(term: string): string {
  return `"${term.replaceAll('"', '""')}"`
}

/**
 * Escapes the characters that carry a meaning in a LIKE pattern.
 *
 * A term comes from the agent, so it can hold a percent sign or an
 * underscore. Left alone, they would match every character and the search
 * would return the whole store.
 */
function likeEscape(term: string): string {
  return term.replace(/[\\%_]/g, (character) => `\\${character}`)
}

/**
 * Reads the memories that match a query.
 *
 * The FTS table finds the items that share a whole word with the query.
 * When it finds nothing, a scan finds the items that share a substring -
 * natural language rarely shares a whole token with a stored fact.
 *
 * The scan is a LIKE over the scoped rows, not an index. The trigram index
 * that used to answer this was the biggest thing in the file: 1.36 MB of a
 * 2.1 MB database, because every three characters of every body were
 * indexed twice. The scan reads the same rows the duplicate check already
 * reads, and it is faster than the index at the size this store reaches.
 *
 * The scan is ordered by the time the memory was last touched, so the cap
 * keeps the newest of the matches and not an arbitrary row.
 */
export function search(
  store: Store,
  query: string,
  options: {
    readonly project_id: string
    readonly tiers: readonly Tier[]
    readonly limit: number
    readonly now: number
    readonly includeExpired?: boolean
    /**
     * The kinds to leave out.
     *
     * A habit is injected on its own, at the top of the prompt. Serving it
     * again in the digest pays for the same words twice on every request.
     */
    readonly excludeKinds?: readonly string[]
  },
): Hit[] {
  const terms = queryTerms(query)
  if (terms.length === 0) return []
  const tierFilter = options.tiers.map(() => "?").join(",")
  const expiryClause = options.includeExpired ? "" : "AND i.expires_at > ?"
  const kindFilter = options.excludeKinds?.length
    ? `AND i.kind NOT IN (${options.excludeKinds.map(() => "?").join(",")})`
    : ""
  const args = [
    TITLE_WEIGHT,
    BODY_WEIGHT,
    TAGS_WEIGHT,
    terms.map(quote).join(" OR "),
    options.project_id,
    ...options.tiers,
    ...(options.includeExpired ? [] : [options.now]),
    ...(options.excludeKinds ?? []),
  ]
  const rows = store.db
    .query(
      `SELECT i.id, i.tier, i.kind, i.title, i.body, i.tags, i.project_id, i.session_id,
              i.created_at, i.updated_at, i.expires_at, i.ttl_hours, i.use_count, i.last_used, i.feedback, i.corrected_at, i.correction,
              bm25(items_fts, ?, ?, ?) AS rank
         FROM items_fts
         JOIN items i ON i.rowid = items_fts.rowid
        WHERE items_fts MATCH ?
          AND (i.project_id = ? OR i.project_id = 'global')
          AND i.tier IN (${tierFilter})
          ${expiryClause}
          ${kindFilter}
        ORDER BY rank
        LIMIT 100`,
    )
    .all(...args) as Array<Record<string, unknown>>

  let hits = rows.map((row) => toHit(row, options.now))
  if (hits.length === 0) {
    hits = substringHits(store, terms, options)
  }

  return hits
    .map((hit) => ({ ...hit, score: score(hit.item, hit.relevance, options.now) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, options.limit)
}

/**
 * The memories that share a substring with the query.
 *
 * The scan reads the rows of the scope and asks SQLite for the ones whose
 * title or body holds the term. The relevance is the share of the terms
 * that were found, so a memory that holds all of them outranks one that
 * holds a single one.
 */
function substringHits(
  store: Store,
  terms: readonly string[],
  options: {
    readonly project_id: string
    readonly tiers: readonly Tier[]
    readonly limit: number
    readonly now: number
    readonly includeExpired?: boolean
    readonly excludeKinds?: readonly string[]
  },
): Hit[] {
  const longTerms = terms.filter((term) => term.length >= 3)
  if (longTerms.length === 0) return []
  const tierFilter = options.tiers.map(() => "?").join(",")
  const expiryClause = options.includeExpired ? "" : "AND expires_at > ?"
  const kindFilter = options.excludeKinds?.length
    ? `AND kind NOT IN (${options.excludeKinds.map(() => "?").join(",")})`
    : ""
  const rows = store.db
    .query(
      `SELECT id, tier, kind, title, body, tags, project_id, session_id,
              created_at, updated_at, expires_at, ttl_hours, use_count, last_used, feedback, corrected_at, correction
         FROM items
        WHERE (project_id = ? OR project_id = 'global')
          AND tier IN (${tierFilter})
          ${expiryClause}
          ${kindFilter}
          AND (${longTerms.map(() => "(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')").join(" OR ")})
        ORDER BY updated_at DESC
        LIMIT 200`,
    )
    .all(
      options.project_id,
      ...options.tiers,
      ...(options.includeExpired ? [] : [options.now]),
      ...(options.excludeKinds ?? []),
      ...longTerms.flatMap((term) => {
        const pattern = `%${likeEscape(term)}%`
        return [pattern, pattern]
      }),
    ) as Array<Record<string, unknown>>

  const hits: Hit[] = []
  for (const row of rows) {
    const text = `${String(row.title ?? "")} ${String(row.body ?? "")}`.toLowerCase()
    let found = 0
    for (const term of longTerms) if (text.includes(term)) found++
    if (found === 0) continue
    const item = toHit({ ...row, rank: 0 }, options.now).item
    hits.push({ item, relevance: found / longTerms.length, score: 0 })
  }
  return hits
}

/** Reads one row into a hit. */
function toHit(row: Record<string, unknown>, now: number): Hit {
  const item: Item = {
    id: String(row.id),
    tier: String(row.tier) as Tier,
    kind: String(row.kind),
    title: String(row.title),
    body: String(row.body),
    tags: String(row.tags ?? "").split(/\s+/).filter(Boolean),
    project_id: String(row.project_id),
    session_id: String(row.session_id),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    expires_at: Number(row.expires_at),
    ttl_hours: Number(row.ttl_hours ?? 24),
    use_count: Number(row.use_count),
    last_used: Number(row.last_used),
    feedback: Number(row.feedback ?? 0),
    corrected_at: Number(row.corrected_at ?? 0),
    correction: String(row.correction ?? ""),
  }
  // bm25 is negative, and the more negative it is the better the match.
  return { item, relevance: -Number(row.rank ?? 0), score: 0 }
}

/**
 * The ranking score: lexical relevance, decayed recency, usage and feedback.
 *
 * The relevance carries the match; recency breaks a tie between two items
 * that match equally well, the usage reward keeps an item that keeps
 * proving useful in front, and the feedback pushes a memory that was found
 * to be wrong down.
 */
export function score(item: Item, relevance: number, now: number): number {
  const ageDays = Math.max(0, (now - item.updated_at) / 86_400_000)
  const recency = Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS)
  const usageAgeDays = Math.max(0, (now - item.last_used) / 86_400_000)
  const reinforcement =
    item.use_count <= 0
      ? 0
      : Math.min(
          USAGE_REINFORCEMENT_CAP,
          item.use_count * USAGE_REINFORCEMENT * Math.pow(0.5, usageAgeDays / USAGE_HALF_LIFE_DAYS),
        )
  return relevance + recency + reinforcement + feedbackWeight(item.feedback, item.corrected_at, now)
}

/**
 * The weight of the feedback on an item.
 *
 * The feedback is a sum: one "useful" adds, one "dead end" takes, one
 * "corrected" takes more. A correction also ages: the longer ago the memory
 * was corrected, the less the demotion counts, because the world may have
 * moved on and the memory may be right again.
 */
export function feedbackWeight(feedback: number, correctedAt: number, now: number): number {
  if (feedback === 0) return 0
  const ageDays = Math.max(0, (now - correctedAt) / 86_400_000)
  const decay = correctedAt > 0 ? Math.pow(0.5, ageDays / FEEDBACK_HALF_LIFE_DAYS) : 1
  return feedback * decay
}

/**
 * Counts the memories of one project, per tier.
 *
 * The TUI half reads this, so it opens the file read-only.
 */
export function countByTier(
  store: Store,
  project_id: string,
  now: number,
): { short: number; long: number; habits: number; expired: number } {
  const row = store.db
    .query(
      `SELECT
         sum(CASE WHEN tier = 'short' AND kind != 'habit' AND expires_at > ? THEN 1 ELSE 0 END) AS short_count,
         sum(CASE WHEN tier = 'long'  AND kind != 'habit' AND expires_at > ? THEN 1 ELSE 0 END) AS long_count,
         sum(CASE WHEN kind = 'habit' AND expires_at > ? THEN 1 ELSE 0 END) AS habit_count,
         sum(CASE WHEN expires_at <= ? THEN 1 ELSE 0 END) AS expired_count
       FROM items
       WHERE project_id = ? OR project_id = 'global'`,
    )
    .get(now, now, now, now, project_id) as Record<string, number | null> | null
  return {
    short: Number(row?.short_count ?? 0),
    long: Number(row?.long_count ?? 0),
    habits: Number(row?.habit_count ?? 0),
    expired: Number(row?.expired_count ?? 0),
  }
}

/**
 * The habit memories of one project.
 *
 * A habit can be built in (see habits.ts) or written by the agent as a memory
 * of kind "habit". The tags of such a memory are the keywords that make it
 * apply: a habit tagged "git" rides along with a task that talks about git.
 *
 * The body is cut to the habit limit. A habit is one instruction, and an
 * instruction that needs a paragraph is not one - it is a document that
 * costs a document on every request.
 */
export function listHabitMemories(
  store: Store,
  options: { readonly project_id: string; readonly now: number },
): Array<{ id: string; title: string; body: string; keywords: string[]; ttl_hours: number }> {
  const rows = store.db
    .query(
      `SELECT id, title, body, tags, ttl_hours
         FROM items
        WHERE kind = 'habit'
          AND (project_id = ? OR project_id = 'global')
          AND expires_at > ?`,
    )
    .all(options.project_id, options.now) as Array<Record<string, unknown>>
  return rows.map((row) => ({
    id: String(row.id),
    title: String(row.title),
    body: cut(String(row.body ?? ""), HABIT_BODY_LIMIT),
    keywords: String(row.tags ?? "").split(/\s+/).filter(Boolean),
    ttl_hours: Number(row.ttl_hours ?? 24),
  }))
}

/**
 * The item a new write would duplicate, if any.
 *
 * The check compares against every item of the scope, because a filter that
 * hides duplicates lets the same fact be written twice. An expired item is
 * not a duplicate: it is already gone, as far as the agent is concerned.
 *
 * The overlap is measured on the tokens both sides hold, and a candidate
 * that only names a part of a stored item is not a duplicate of it. The
 * threshold is on the union, so a two-word candidate is not a match for a
 * four-word memory just because both words are in it.
 */
export function findDuplicate(
  store: Store,
  candidate: { title: string; body: string },
  options: { readonly project_id: string; readonly threshold?: number; readonly now: number },
): Item | undefined {
  const threshold = options.threshold ?? 0.85
  const candidateTokens = tokensOf(candidate.title, candidate.body)
  if (candidateTokens.size === 0) return undefined
  // A global memory is one memory for every project, so a global write is
  // checked against the global items only. A project memory is checked
  // against its own project and against the global ones it inherits.
  const scopeClause = options.project_id === GLOBAL_SCOPE ? "project_id = 'global'" : "(project_id = ? OR project_id = 'global')"
  const rows = store.db
    .query(
      `SELECT id, tier, kind, title, body, tags, project_id, session_id, created_at, updated_at, expires_at, ttl_hours, use_count, last_used, feedback, corrected_at, correction
         FROM items
        WHERE ${scopeClause} AND expires_at > ?`,
    )
    .all(...(options.project_id === GLOBAL_SCOPE ? [options.now] : [options.project_id, options.now])) as Array<
    Record<string, unknown>
  >
  let best: Item | undefined
  let bestScore = threshold
  for (const row of rows) {
    const item = toHit(row, options.now).item
    const value = overlap(candidateTokens, tokensOf(item.title, item.body))
    if (value > bestScore) {
      best = item
      bestScore = value
    }
  }
  return best
}

/**
 * Records that an item was served to a caller, and gives it more life.
 *
 * A memory that is recalled is a memory that proved useful, so its expiry
 * moves out by its own lifetime. A memory nobody recalls runs out and is
 * pruned - that is what keeps the file free of noise. Nothing is permanent:
 * an item is kept alive by being used, not by a flag.
 */
export function touch(store: Store, id: string, now: number, ttlHours: number): void {
  store.db
    .query("UPDATE items SET use_count = use_count + 1, last_used = ?, expires_at = ? WHERE id = ?")
    .run(now, now + Math.floor(ttlHours * 3600), id)
}

/**
 * The memories of one project, newest first.
 *
 * This is what an agent browses when it does not know what to search for.
 */
export function listRecent(
  store: Store,
  options: { readonly project_id: string; readonly limit: number; readonly now: number; readonly tiers: readonly Tier[] },
): Item[] {
  const tierFilter = options.tiers.map(() => "?").join(",")
  const rows = store.db
    .query(
      `SELECT id, tier, kind, title, body, tags, project_id, session_id, created_at, updated_at, expires_at, ttl_hours, use_count, last_used, feedback, corrected_at, correction
         FROM items
        WHERE (project_id = ? OR project_id = 'global')
          AND expires_at > ?
          AND tier IN (${tierFilter})
        ORDER BY updated_at DESC
        LIMIT ?`,
    )
    .all(options.project_id, options.now, ...options.tiers, options.limit) as Array<Record<string, unknown>>
  return rows.map((row) => toHit(row, options.now).item)
}

/**
 * The memories of one project that a new session should pick up.
 *
 * A new session starts blind: it knows the project, and nothing else. What
 * it needs is the open work - the notes and the plans of the last session -
 * and the facts that were learned recently, because those are the ones the
 * previous session would have had in front of it.
 *
 * The open work comes first. A note about what is in progress is worth more
 * to a fresh session than a fact about an API it will look up again.
 *
 * A memory the agent reported as wrong is left out. The resume block is
 * read as the truth about the project, and a corrected memory in it would
 * be the exact failure the feedback loop exists to prevent.
 */
export function listForResume(
  store: Store,
  options: {
    readonly project_id: string
    readonly limit: number
    readonly now: number
    /** The ids to leave out: the memories that were served already. */
    readonly exclude?: ReadonlySet<string>
  },
): Item[] {
  const max = options.limit
  const skipped = options.exclude?.size ?? 0
  // The rows are read tier by tier, and the excluded ones are inside those
  // rows, so each tier has to be read with room for them: reading exactly
  // "max" rows and dropping the excluded ones afterwards would leave the
  // block short.
  const notes = scopedRows(store, options, "short", OPEN_WORK_LIMIT + skipped)
  const notesLeft = notes.filter((item) => !options.exclude?.has(item.id)).slice(0, OPEN_WORK_LIMIT)
  const facts = scopedRows(store, options, "long", Math.max(0, max - notesLeft.length) + skipped)
  const factsLeft = facts.filter((item) => !options.exclude?.has(item.id))
  return [...notesLeft, ...factsLeft].slice(0, max)
}

/** How many open notes the resume block holds. */
const OPEN_WORK_LIMIT = 3

/**
 * The rows of one tier, newest first.
 *
 * The scope, the expiry and the corrections are the same for both tiers:
 * a memory the agent reported as wrong is not project truth, whatever tier
 * it is filed under.
 */
function scopedRows(
  store: Store,
  options: { readonly project_id: string; readonly now: number },
  tier: Tier,
  limit: number,
): Item[] {
  if (limit <= 0) return []
  const rows = store.db
    .query(
      `SELECT id, tier, kind, title, body, tags, project_id, session_id, created_at, updated_at, expires_at, ttl_hours, use_count, last_used, feedback, corrected_at, correction
         FROM items
        WHERE (project_id = ? OR project_id = 'global')
          AND expires_at > ?
          AND corrected_at = 0
          AND kind != 'habit'
          AND tier = ?
        ORDER BY updated_at DESC
        LIMIT ?`,
    )
    .all(options.project_id, options.now, tier, limit) as Array<Record<string, unknown>>
  return rows.map((row) => toHit(row, options.now).item)
}
/**
 * The net feedback on an item.
 *
 * "useful" adds, "dead end" takes, "corrected" takes more and marks the
 * memory as corrected. The net value is what the ranking reads.
 */
export type FeedbackOutcome = "useful" | "dead_end" | "corrected"

/** What one outcome does to the net feedback. */
export const FEEDBACK_WEIGHT: Record<FeedbackOutcome, number> = {
  useful: FEEDBACK_USEFUL,
  dead_end: FEEDBACK_DEAD_END,
  corrected: FEEDBACK_CORRECTED,
}

/**
 * Records the outcome of a memory that was used.
 *
 * A corrected memory is demoted and its life is shortened: a memory that
 * turned out to be wrong should not sit in the ranking for another year.
 *
 * The text of a correction is kept on the memory. The agent that found the
 * memory wrong said what the right answer was, and that sentence is worth
 * more than the demotion: a later session that meets the same wrong memory
 * can read what it should have said.
 */
export function recordFeedback(
  store: Store,
  id: string,
  outcome: FeedbackOutcome,
  now: number,
  correction?: string,
): { feedback: number; expires_at: number } | undefined {
  const row = store.db.query("SELECT feedback, corrected_at, expires_at, ttl_hours FROM items WHERE id = ?").get(id) as
    | { feedback: number; corrected_at: number; expires_at: number; ttl_hours: number }
    | null
  if (!row) return undefined
  const feedback = Number(row.feedback ?? 0) + FEEDBACK_WEIGHT[outcome]
  const corrected = outcome === "corrected" ? now : Number(row.corrected_at ?? 0)
  // A corrected memory is given a week, not a year: it may be right again
  // after a change, but it must not keep its old place in the ranking.
  const ttl = outcome === "corrected" ? 24 * 7 : Number(row.ttl_hours ?? 24)
  const expires = outcome === "corrected" ? now + ttl * 3600 : Number(row.expires_at)
  const text = correction?.trim() ?? ""
  store.db
    .query(
      "UPDATE items SET feedback = ?, corrected_at = ?, expires_at = ?, ttl_hours = ?, correction = CASE WHEN ? = '' THEN correction ELSE ? END WHERE id = ?",
    )
    .run(feedback, corrected, expires, ttl, text, text, id)
  return { feedback, expires_at: expires }
}

/**
 * Removes one item. Returns whether it was there.
 */
export function remove(store: Store, id: string): boolean {
  const result = store.db.query("DELETE FROM items WHERE id = ?").run(id)
  return Number(result.changes) > 0
}

/**
 * Removes several items in one transaction.
 *
 * The ids that were not there are simply not deleted, so the caller learns
 * which ones went by comparing the count. The ids are bound as parameters,
 * never interpolated.
 */
export function removeMany(store: Store, ids: readonly string[]): number {
  if (ids.length === 0) return 0
  const del = store.db.query("DELETE FROM items WHERE id = ?")
  let removed = 0
  store.db.transaction(() => {
    for (const id of ids) removed += Number(del.run(id).changes)
  })()
  return removed
}
