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
  corrected_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS items_scope ON items(project_id, tier, expires_at);
CREATE INDEX IF NOT EXISTS items_expiry ON items(expires_at);
CREATE INDEX IF NOT EXISTS items_session ON items(session_id);

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  title, body, tags,
  content='items', content_rowid='rowid',
  tokenize="porter unicode61 remove_diacritics 2"
);

CREATE VIRTUAL TABLE IF NOT EXISTS items_tri USING fts5(
  title, body,
  content='items', content_rowid='rowid',
  tokenize="trigram"
);

CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title, body, tags) VALUES (new.rowid, new.title, new.body, new.tags);
  INSERT INTO items_tri(rowid, title, body) VALUES (new.rowid, new.title, new.body);
END;

CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, body, tags) VALUES('delete', old.rowid, old.title, old.body, old.tags);
  INSERT INTO items_tri(items_tri, rowid, title, body) VALUES('delete', old.rowid, old.title, old.body);
END;

CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE ON items
WHEN new.title IS NOT old.title OR new.body IS NOT old.body OR new.tags IS NOT old.tags
BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, body, tags) VALUES('delete', old.rowid, old.title, old.body, old.tags);
  INSERT INTO items_fts(rowid, title, body, tags) VALUES (new.rowid, new.title, new.body, new.tags);
  INSERT INTO items_tri(items_tri, rowid, title, body) VALUES('delete', old.rowid, old.title, old.body);
  INSERT INTO items_tri(rowid, title, body) VALUES (new.rowid, new.title, new.body);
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
  // A file that needed a column is a file written by an older version. Its
  // rows were written before the triggers existed, so the search index has
  // the rows but not their tokens: a search finds nothing. The rebuild is
  // the standard FTS5 rebuild, and it is what makes those rows findable.
  if (changed) reindex(db)
}

/**
 * Puts every item into the search index.
 *
 * The rebuild is the standard FTS5 rebuild: delete everything from the index
 * and insert it again from the table.
 */
function reindex(db: Database): void {
  db.exec("INSERT INTO items_fts(items_fts) VALUES('rebuild')")
  db.exec("INSERT INTO items_tri(items_tri) VALUES('rebuild')")
}

/** The database one store owns. */
export interface Store {
  readonly db: Database
  readonly path: string
  /** Writes a queued batch of items in one transaction. */
  writeBatch(items: readonly NewItem[]): void
  /** Removes every expired item. Returns how many went. */
  prune(now: number): number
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
    close() {
      db.close()
    },
  }
}
