/**
 * The one file that holds every memory.
 *
 * SQLite with FTS5, because one file is the requirement and SQLite is the
 * only engine that keeps one file honest: a write is a transaction, the
 * index lives inside the file, and a crash leaves the file readable.
 *
 * The schema carries the two tiers in one table. A tier is a column, not a
 * table, because every query that matters asks about scope and expiry
 * together - and splitting the tiers would mean two of everything.
 */
import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  id          TEXT PRIMARY KEY,
  tier        TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'note',
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  tags        TEXT NOT NULL DEFAULT '',
  project_id  TEXT NOT NULL DEFAULT 'global',
  session_id  TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  ttl_hours   INTEGER NOT NULL DEFAULT 24,
  use_count   INTEGER NOT NULL DEFAULT 0,
  last_used   INTEGER NOT NULL DEFAULT 0,
  feedback    INTEGER NOT NULL DEFAULT 0,
  corrected_at INTEGER NOT NULL DEFAULT 0,
  correction  TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS items_scope ON items(project_id, tier, expires_at);
CREATE INDEX IF NOT EXISTS items_expiry ON items(expires_at);
CREATE INDEX IF NOT EXISTS items_session ON items(session_id);
CREATE INDEX IF NOT EXISTS items_kind ON items(kind, project_id);

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  title, body, tags,
  tokenize="porter unicode61 remove_diacritics 2"
);

CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title, body, tags) VALUES (new.rowid, new.title, new.body, new.tags);
END;

CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN
  DELETE FROM items_fts WHERE rowid = old.rowid;
END;

CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE ON items
WHEN new.title IS NOT old.title OR new.body IS NOT old.body OR new.tags IS NOT old.tags
BEGIN
  DELETE FROM items_fts WHERE rowid = old.rowid;
  INSERT INTO items_fts(rowid, title, body, tags) VALUES (new.rowid, new.title, new.body, new.tags);
END;
`

/**
 * Brings an older file up to the current schema.
 *
 * A file written by an earlier version has no `ttl_hours` column, and a query
 * that reads it fails. SQLite has no "ADD COLUMN IF NOT EXISTS", so the
 * column list is checked first. The old column `pinned` is left alone: it
 * holds nothing, and dropping it would rewrite a table that does not need
 * it.
 */
function migrate(db: Database): void {
  const columns = new Set<string>()
  const rows = db.query("PRAGMA table_info(items)").all() as Array<{ name: string }>
  for (const row of rows) columns.add(row.name)
  if (columns.size === 0) return
  let changed = false
  if (!columns.has("ttl_hours")) {
    db.exec("ALTER TABLE items ADD COLUMN ttl_hours INTEGER NOT NULL DEFAULT 24")
    changed = true
  }
  if (!columns.has("feedback")) {
    db.exec("ALTER TABLE items ADD COLUMN feedback INTEGER NOT NULL DEFAULT 0")
    changed = true
  }
  if (!columns.has("corrected_at")) {
    db.exec("ALTER TABLE items ADD COLUMN corrected_at INTEGER NOT NULL DEFAULT 0")
    changed = true
  }
  // The text of a correction. Without it the agent that reported a memory as
  // wrong had to say what the right answer was in its own words, and those
  // words died with the session. The store keeps them, so a later session can
  // read what the memory should have said.
  if (!columns.has("correction")) {
    db.exec("ALTER TABLE items ADD COLUMN correction TEXT NOT NULL DEFAULT ''")
  }
  // A file that needed a column is a file written by an older version. Its
  // rows were written before the triggers existed, so the search index has
  // the rows but not their tokens: a search finds nothing. The rebuild is
  // what makes those rows findable.
  if (changed) reindex(db)

  // The trigram table is gone. It cost more file than the whole store: on a
  // real file it was 1.36 MB of a 2.1 MB database, because every three
  // characters of every body were indexed twice. The substring lookup it
  // served is done by a scan now, and the scan is fast enough at the size
  // this store reaches.
  //
  // The trigram index is replaced by a plain FTS5 table. The old one was an
  // external-content table, which keeps its index in step with the table by
  // hand - and a hand-kept index that gets out of step makes SQLite say
  // "database disk image is malformed" on the next write. A plain table
  // holds its own copy, so a write can never fail that way.
  if (!hasPlainIndex(db)) {
    // The triggers go first. The ones in the file are the old ones, and they
    // write into the trigram table - so a write after the table is dropped
    // would fail with "no such table".
    db.exec("DROP TRIGGER IF EXISTS items_ai")
    db.exec("DROP TRIGGER IF EXISTS items_ad")
    db.exec("DROP TRIGGER IF EXISTS items_au")
    db.exec("DROP TRIGGER IF EXISTS items_au_old")
    db.exec("DROP TRIGGER IF EXISTS items_au_new")
    db.exec("DROP TRIGGER IF EXISTS items_tri_ai")
    db.exec("DROP TRIGGER IF EXISTS items_tri_ad")
    db.exec("DROP TRIGGER IF EXISTS items_tri_au")
    db.exec("DROP TABLE IF EXISTS items_tri")
    db.exec("DROP TABLE IF EXISTS items_fts")
    // The schema puts the table and its triggers back, in their new shape.
    db.exec(SCHEMA)
    reindex(db)
  }
}

/**
 * Whether the search index is already the one this version wants.
 *
 * An external-content table is stored as a table with a `content` option, so
 * the two kinds are told apart by their definition. The tokenizer is checked
 * too: a plain table without the porter tokenizer indexes the words
 * unstemmed, and a search for a stemmed word would miss it.
 *
 * The check is what keeps the migration from rewriting the index on every
 * open - the index of a store with thousands of memories is not cheap to
 * rebuild.
 */
function hasPlainIndex(db: Database): boolean {
  const row = db
    .query("SELECT sql FROM sqlite_master WHERE name = 'items_fts'")
    .get() as { sql?: string } | null
  if (!row?.sql) return false
  if (/content\s*=/.test(row.sql)) return false
  return /porter/i.test(row.sql)
}

/**
 * Puts every item into the search index.
 *
 * The index is a plain FTS5 table, so it holds its own copy of the text and
 * the rows are copied in one by one. The standard 'rebuild' command only
 * works for an external-content table, and the point of leaving that kind
 * behind was to stop relying on it.
 */
function reindex(db: Database): void {
  db.exec("DELETE FROM items_fts")
  const rows = db.query("SELECT rowid, title, body, tags FROM items").all() as Array<{
    rowid: number
    title: string
    body: string
    tags: string
  }>
  const insert = db.query("INSERT INTO items_fts(rowid, title, body, tags) VALUES (?, ?, ?, ?)")
  db.transaction(() => {
    for (const row of rows) insert.run(row.rowid, row.title, row.body, row.tags)
  })()
}

/** The database one store owns. */
export interface Store {
  readonly db: Database
  readonly path: string
  /** Writes a queued batch of items in one transaction. */
  writeBatch(items: readonly NewItem[]): void
  /** Removes every expired item. Returns how many went. */
  prune(now: number): number
  /** Folds the write-ahead log back into the file and empties it. */
  checkpoint(): void
  /** Rewrites the file so it gives back the space of deleted rows. */
  compact(): void
  close(): void
}

/** One item as it is handed to the store. */
export interface NewItem {
  id: string
  tier: string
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
}

/**
 * Opens the memory file, creating the directory and the schema if needed.
 *
 * `readonly` opens the file for reading only, which is what the TUI half
 * wants: it counts rows and never writes, so it cannot lock the server half.
 */
export function openStore(path: string, options: { readonly?: boolean } = {}): Store {
  if (!options.readonly) mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { readonly: options.readonly ?? false, create: !options.readonly })
  db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA busy_timeout = 5000")
  if (!options.readonly) {
    db.exec(SCHEMA)
    migrate(db)
    db.exec("PRAGMA synchronous = NORMAL")
  }
  return {
    db,
    path,
    writeBatch(items) {
      if (items.length === 0) return
      const insert = db.query(
        `INSERT INTO items (id, tier, kind, title, body, tags, project_id, session_id, created_at, updated_at, expires_at, ttl_hours)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      db.transaction(() => {
        for (const item of items) {
          insert.run(
            item.id,
            item.tier,
            item.kind,
            item.title,
            item.body,
            item.tags.join(" "),
            item.project_id,
            item.session_id,
            item.created_at,
            item.updated_at,
            item.expires_at,
            item.ttl_hours,
          )
        }
      })()
    },
    prune(now) {
      // Every memory has an expiry. There is no permanent item.
      const result = db.query("DELETE FROM items WHERE expires_at <= ?").run(now)
      return Number(result.changes)
    },
    checkpoint() {
      // The write-ahead log grows with every write and is only folded back
      // into the file when SQLite decides to. On a real file it reached
      // 4 MB next to a 2 MB database. TRUNCATE folds it back and empties it.
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
      } catch {
        // A locked file is not a reason to break the session.
      }
    },
    compact() {
      // VACUUM gives the file back the pages the deleted memories took.
      // It rewrites the whole file, so it runs when the file is closed and
      // not while a session is working.
      try {
        db.exec("VACUUM")
      } catch {
        // A locked file is not a reason to break the session.
      }
    },
    close() {
      db.close()
    },
  }
}
