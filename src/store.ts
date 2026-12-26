/**
 * Reading and writing the memories.
 *
 * The store owns the queries; the service owns the policy. That split keeps
 * the SQL in one file and the decisions - which tier, which scope, how long
 * it lives - in one other.
 */
import { createHash } from "node:crypto"
import type { Store } from "./db"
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
  long: 24 * 365,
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
/** The cap on the total reinforcement from usage. */
const USAGE_REINFORCEMENT_CAP = 1.5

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
 * Reads the memories that match a query.
 *
 * The token FTS table finds the items that share a whole word with the query.
 * When it finds nothing, the trigram table finds the items that share a
 * substring - natural language rarely shares a whole token with a stored
 * fact.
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
  },
): Hit[] {
  const terms = queryTerms(query)
  if (terms.length === 0) return []
  const tierFilter = options.tiers.map(() => "?").join(",")
  const expiryClause = options.includeExpired ? "" : "AND i.expires_at > ?"
  const args = [
    TITLE_WEIGHT,
    BODY_WEIGHT,
    TAGS_WEIGHT,
    terms.map(quote).join(" OR "),
    options.project_id,
    ...options.tiers,
    ...(options.includeExpired ? [] : [options.now]),
  ]
  const rows = store.db
    .query(
      `SELECT i.id, i.tier, i.kind, i.title, i.body, i.tags, i.project_id, i.session_id,
              i.created_at, i.updated_at, i.expires_at, i.ttl_hours, i.use_count, i.last_used,
              bm25(items_fts, ?, ?, ?) AS rank
         FROM items_fts
         JOIN items i ON i.rowid = items_fts.rowid
        WHERE items_fts MATCH ?
          AND (i.project_id = ? OR i.project_id = 'global')
          AND i.tier IN (${tierFilter})
          ${expiryClause}
        ORDER BY rank
        LIMIT 100`,
    )
    .all(...args) as Array<Record<string, unknown>>

  let hits = rows.map((row) => toHit(row, options.now))
  if (hits.length === 0) {
    const trigramTerms = terms.filter((term) => term.length >= 3)
    if (trigramTerms.length === 0) return []
    const triRows = store.db
      .query(
        `SELECT i.id, i.tier, i.kind, i.title, i.body, i.tags, i.project_id, i.session_id,
                i.created_at, i.updated_at, i.expires_at, i.ttl_hours, i.use_count, i.last_used,
                bm25(items_tri) AS rank
           FROM items_tri
           JOIN items i ON i.rowid = items_tri.rowid
          WHERE items_tri MATCH ?
            AND (i.project_id = ? OR i.project_id = 'global')
            AND i.tier IN (${tierFilter})
            ${expiryClause}
          ORDER BY rank
          LIMIT 100`,
      )
      .all(
        trigramTerms.map(quote).join(" OR "),
        options.project_id,
        ...options.tiers,
        ...(options.includeExpired ? [] : [options.now]),
      ) as Array<Record<string, unknown>>
    hits = triRows.map((row) => toHit(row, options.now))
  }

  return hits
    .map((hit) => ({ ...hit, score: score(hit.item, hit.relevance, options.now) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, options.limit)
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
  }
  // bm25 is negative, and the more negative it is the better the match.
  return { item, relevance: -Number(row.rank ?? 0), score: 0 }
}

/**
 * The ranking score: lexical relevance, decayed recency and usage.
 *
 * The relevance carries the match; recency breaks a tie between two items
 * that match equally well, and the usage reward keeps an item that keeps
 * proving useful in front.
 */
export function score(item: Item, relevance: number, now: number): number {
  const ageDays = Math.max(0, (now - item.updated_at) / 86_400_000)
  const recency = Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS)
  const usageAgeDays = Math.max(0, (now - item.last_used) / 86_400_000)
  const reinforcement =
    item.use_count <= 0
      ? 0
      : Math.min(USAGE_REINFORCEMENT_CAP, item.use_count * USAGE_REINFORCEMENT * Math.pow(0.5, usageAgeDays / USAGE_HALF_LIFE_DAYS))
  return relevance + recency + reinforcement
}

/**
 * Counts the memories of one project, per tier.
 *
 * The TUI half reads this, so it opens the file read-only.
 */
export function countByTier(store: Store, project_id: string, now: number): { short: number; long: number; expired: number } {
  const row = store.db
    .query(
      `SELECT
         sum(CASE WHEN tier = 'short' AND expires_at > ? THEN 1 ELSE 0 END) AS short_count,
         sum(CASE WHEN tier = 'long'  AND expires_at > ? THEN 1 ELSE 0 END) AS long_count,
         sum(CASE WHEN expires_at <= ? THEN 1 ELSE 0 END) AS expired_count
       FROM items
       WHERE project_id = ? OR project_id = 'global'`,
    )
    .get(now, now, now, project_id) as Record<string, number | null> | null
  return {
    short: Number(row?.short_count ?? 0),
    long: Number(row?.long_count ?? 0),
    expired: Number(row?.expired_count ?? 0),
  }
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
      `SELECT id, tier, kind, title, body, tags, project_id, session_id, created_at, updated_at, expires_at, ttl_hours, use_count, last_used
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
      `SELECT id, tier, kind, title, body, tags, project_id, session_id, created_at, updated_at, expires_at, ttl_hours, use_count, last_used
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

/** Removes one item. Returns whether it was there. */
export function remove(store: Store, id: string): boolean {
  const result = store.db.query("DELETE FROM items WHERE id = ?").run(id)
  return Number(result.changes) > 0
}
