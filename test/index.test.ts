import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStore } from "../src/db"
import { createService } from "../src/service"
import { search } from "../src/store"

/** A fresh memory file in a temp directory. */
function tempPath(): string {
  return join(mkdtempSync(join(tmpdir(), "opencode-memory-")), "memory.db")
}

/**
 * A file as an older version wrote it: an external-content FTS table and a
 * trigram table beside it.
 */
function writeOldFile(path: string): void {
  const old = new Database(path, { create: true })
  old.exec(`CREATE TABLE items (
    id TEXT PRIMARY KEY, tier TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'note',
    title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '',
    project_id TEXT NOT NULL DEFAULT 'global', session_id TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    ttl_hours INTEGER NOT NULL DEFAULT 24, use_count INTEGER NOT NULL DEFAULT 0, last_used INTEGER NOT NULL DEFAULT 0,
    feedback INTEGER NOT NULL DEFAULT 0, corrected_at INTEGER NOT NULL DEFAULT 0
  )`)
  old.exec(`CREATE VIRTUAL TABLE items_fts USING fts5(
    title, body, tags, content='items', content_rowid='rowid',
    tokenize="porter unicode61 remove_diacritics 2"
  )`)
  old.exec(`CREATE VIRTUAL TABLE items_tri USING fts5(
    title, body, content='items', content_rowid='rowid', tokenize="trigram"
  )`)
  old.exec(`CREATE TRIGGER items_ai AFTER INSERT ON items BEGIN
    INSERT INTO items_fts(rowid, title, body, tags) VALUES (new.rowid, new.title, new.body, new.tags);
    INSERT INTO items_tri(rowid, title, body) VALUES (new.rowid, new.title, new.body);
  END`)
  old.exec(`CREATE TRIGGER items_ad AFTER DELETE ON items BEGIN
    INSERT INTO items_fts(items_fts, rowid, title, body, tags) VALUES('delete', old.rowid, old.title, old.body, old.tags);
    INSERT INTO items_tri(items_tri, rowid, title, body) VALUES('delete', old.rowid, old.title, old.body);
  END`)
  old.exec(`CREATE TRIGGER items_au AFTER UPDATE ON items
    WHEN new.title IS NOT old.title OR new.body IS NOT old.body OR new.tags IS NOT old.tags
    BEGIN
      INSERT INTO items_fts(items_fts, rowid, title, body, tags) VALUES('delete', old.rowid, old.title, old.body, old.tags);
      INSERT INTO items_fts(rowid, title, body, tags) VALUES (new.rowid, new.title, new.body, new.tags);
      INSERT INTO items_tri(items_tri, rowid, title, body) VALUES('delete', old.rowid, old.title, old.body);
      INSERT INTO items_tri(rowid, title, body) VALUES (new.rowid, new.title, new.body);
    END`)
  old.exec(
    "INSERT INTO items (id, tier, kind, title, body, project_id, session_id, created_at, updated_at, expires_at, ttl_hours) VALUES ('old', 'long', 'fact', 'modernc sqlite scan', 'the postgresql driver is pure go', 'p1', 's1', 1, 1, 9999999999, 24)",
  )
  old.close()
}

describe("the migration off the old index", () => {
  test("the trigram table is gone", () => {
    const path = tempPath()
    writeOldFile(path)
    const store = openStore(path)
    const row = store.db
      .query("SELECT name FROM sqlite_master WHERE name = 'items_tri'")
      .get() as { name?: string } | null
    expect(row).toBeNull()
    store.close()
  })

  test("the rows of the old file survive", () => {
    const path = tempPath()
    writeOldFile(path)
    const store = openStore(path)
    const row = store.db.query("SELECT title, body FROM items WHERE id = 'old'").get() as {
      title: string
      body: string
    }
    expect(row.title).toBe("modernc sqlite scan")
    expect(row.body).toBe("the postgresql driver is pure go")
    store.close()
  })

  test("a whole word is still found", () => {
    const path = tempPath()
    writeOldFile(path)
    const store = openStore(path)
    const hits = search(store, "sqlite", {
      project_id: "p1",
      tiers: ["short", "long"],
      limit: 5,
      now: 100,
    })
    expect(hits.length).toBe(1)
    expect(hits[0].item.id).toBe("old")
    store.close()
  })

  test("a substring is still found, without the trigram index", () => {
    const path = tempPath()
    writeOldFile(path)
    const store = openStore(path)
    // "gres" is a substring of "postgresql" and shares no whole token with it.
    const hits = search(store, "gres", {
      project_id: "p1",
      tiers: ["short", "long"],
      limit: 5,
      now: 100,
    })
    expect(hits.length).toBe(1)
    expect(hits[0].item.id).toBe("old")
    store.close()
  })

  test("a write after the migration does not fail", () => {
    const path = tempPath()
    writeOldFile(path)
    const service = createService("p1", path)
    const result = service.write({
      title: "a new memory after the migration",
      body: "the body of a memory written into a migrated file",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    expect(result.duplicate).toBe(false)
    service.flush()
    const row = service.store.db.query("SELECT count(*) AS n FROM items").get() as { n: number }
    expect(Number(row.n)).toBe(2)
    service.close()
  })

  test("a delete after the migration does not fail", () => {
    const path = tempPath()
    writeOldFile(path)
    const service = createService("p1", path)
    expect(service.forget("old")).toBe(true)
    service.close()
  })

  test("opening the migrated file a second time does not fail", () => {
    const path = tempPath()
    writeOldFile(path)
    openStore(path).close()
    const store = openStore(path)
    const row = store.db.query("SELECT count(*) AS n FROM items").get() as { n: number }
    expect(Number(row.n)).toBe(1)
    store.close()
  })

  test("the index is not rebuilt on every open", () => {
    const path = tempPath()
    writeOldFile(path)
    openStore(path).close()
    // A marker row in the index: a rebuild would wipe it, a plain open
    // would not.
    const store = openStore(path)
    store.db.query("INSERT INTO items_fts(rowid, title, body, tags) VALUES (?, ?, ?, ?)").run(9999, "marker", "b", "t")
    store.close()

    const again = openStore(path)
    const row = again.db.query("SELECT count(*) AS n FROM items_fts WHERE rowid = 9999").get() as { n: number }
    expect(Number(row.n)).toBe(1)
    again.close()
  })

  test("the index keeps the porter tokenizer", () => {
    const path = tempPath()
    writeOldFile(path)
    const store = openStore(path)
    const row = store.db.query("SELECT sql FROM sqlite_master WHERE name = 'items_fts'").get() as { sql: string }
    expect(row.sql).toContain("porter")
    store.close()
  })

  test("a stemmed word is still found", () => {
    const path = tempPath()
    writeOldFile(path)
    const store = openStore(path)
    // "scan" is stored; "scans" is what a query would hold.
    const hits = search(store, "scans", {
      project_id: "p1",
      tiers: ["short", "long"],
      limit: 5,
      now: 100,
    })
    expect(hits.length).toBe(1)
    store.close()
  })
})

describe("the search index", () => {
  test("the index holds the same rows as the table", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "one fact", body: "the body of the first one", tier: "long", kind: "fact", tags: ["a"], scope: "project", session_id: "s1" },
      { title: "two fact", body: "the body of the second one", tier: "long", kind: "fact", tags: ["b"], scope: "project", session_id: "s1" },
    ])
    service.flush()
    const items = service.store.db.query("SELECT count(*) AS n FROM items").get() as { n: number }
    const indexed = service.store.db.query("SELECT count(*) AS n FROM items_fts").get() as { n: number }
    expect(Number(indexed.n)).toBe(Number(items.n))
    service.close()
  })

  test("the index survives an update of a row", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "the old title",
      body: "the body",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    service.store.db.query("UPDATE items SET title = ? WHERE id = ?").run("the new title", written.id)
    const hits = search(service.store, "new", {
      project_id: "p1",
      tiers: ["short", "long"],
      limit: 5,
      now: 100,
    })
    expect(hits.length).toBe(1)
    service.close()
  })

  test("a term with a percent sign does not match everything", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "plain memory", body: "a body that holds nothing special", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
      { title: "percent memory", body: "a body that holds a percent sign", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    service.flush()
    const hits = search(service.store, "%", {
      project_id: "p1",
      tiers: ["short", "long"],
      limit: 5,
      now: 100,
    })
    // The percent sign is not a search term, so the scan finds nothing.
    expect(hits.length).toBe(0)
    service.close()
  })
})

describe("the file size", () => {
  test("the write-ahead log is folded back into the file", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    for (let index = 0; index < 200; index++) {
      service.write({
        title: `memory ${index}`,
        body: "a body that is long enough to make the log grow a little",
        tier: "short",
        kind: "note",
        tags: [],
        scope: "project",
        session_id: "s1",
      })
    }
    service.flush()
    service.close()
    const wal = Bun.file(`${path}-wal`)
    expect(await wal.exists()).toBe(false)
  })
})
