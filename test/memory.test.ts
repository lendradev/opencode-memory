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

describe("the memory file", () => {
  test("holds the schema and survives a reopen", () => {
    const path = tempPath()
    const store = openStore(path)
    store.writeBatch([
      {
        id: "a",
        tier: "long",
        kind: "fact",
        title: "opencode plugin API",
        body: "ctx.tool.transform registers a tool",
        tags: ["opencode"],
        project_id: "p1",
        session_id: "s1",
        created_at: 100,
        updated_at: 100,
        expires_at: 200,
        ttl_hours: 24,
      },
    ])
    store.close()

    const reopened = openStore(path)
    const row = reopened.db.query("SELECT title FROM items WHERE id = 'a'").get() as { title: string } | null
    expect(row?.title).toBe("opencode plugin API")
    reopened.close()
  })

  test("an older file without the ttl column is migrated", () => {
    const path = tempPath()
    // A file as the first version wrote it: no ttl_hours column.
    const old = new Database(path, { create: true })
    old.exec(`CREATE TABLE items (
      id TEXT PRIMARY KEY, tier TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'note',
      title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT 'global', session_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0, use_count INTEGER NOT NULL DEFAULT 0, last_used INTEGER NOT NULL DEFAULT 0
    )`)
    old.exec("INSERT INTO items (id, tier, title, body, created_at, updated_at, expires_at) VALUES ('old', 'long', 'an old memory', 'the body', 1, 1, 9999999999)")
    old.close()

    const store = openStore(path)
    const row = store.db.query("SELECT ttl_hours FROM items WHERE id = 'old'").get() as { ttl_hours: number }
    expect(row.ttl_hours).toBe(24)
    store.close()
  })

  test("prunes every expired item", () => {
    const path = tempPath()
    const store = openStore(path)
    const base = {
      tier: "short",
      kind: "note",
      body: "b",
      tags: [],
      project_id: "p1",
      session_id: "s1",
      created_at: 0,
      updated_at: 0,
      ttl_hours: 24,
    }
    store.writeBatch([
      { ...base, id: "expired", title: "old", expires_at: 100 },
      { ...base, id: "alive", title: "new", expires_at: 200 },
    ])
    expect(store.prune(150)).toBe(1)
    const rows = store.db.query("SELECT id FROM items ORDER BY id").all() as Array<{ id: string }>
    expect(rows.map((row) => row.id)).toEqual(["alive"])
    store.close()
  })
})

describe("the service", () => {
  test("writes a memory and reads it back", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "OSV scan result",
      body: "modernc.org/sqlite v1.62.0 has no advisory",
      tier: "long",
      kind: "cache",
      tags: ["osv", "sqlite"],
      scope: "project",
      session_id: "s1",
    })
    expect(written.duplicate).toBe(false)
    service.flush()

    const hits = service.recall("sqlite advisory", { limit: 5 })
    expect(hits.length).toBe(1)
    expect(hits[0].item.title).toBe("OSV scan result")
    expect(hits[0].item.tier).toBe("long")
    service.close()
  })

  test("a duplicate is not written twice", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const first = service.write({
      title: "OSV scan result",
      body: "modernc.org/sqlite v1.62.0 has no advisory",
      tier: "long",
      kind: "cache",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const second = service.write({
      title: "OSV scan result",
      body: "modernc.org/sqlite v1.62.0 has no advisory",
      tier: "long",
      kind: "cache",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    expect(second.duplicate).toBe(true)
    expect(second.duplicate_of).toBe(first.id)
    service.close()
  })

  test("a memory of one project is not served to another", () => {
    const path = tempPath()
    const first = createService("p1", path)
    first.write({
      title: "project one layout",
      body: "the parser lives in internal/store",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    first.flush()
    first.close()

    const second = createService("p2", path)
    const hits = second.recall("parser store", { limit: 5 })
    expect(hits.length).toBe(0)
    second.close()
  })

  test("a global memory is served to every project", () => {
    const path = tempPath()
    const first = createService("p1", path)
    first.write({
      title: "package scan",
      body: "left-pad v1.3.0 is clean",
      tier: "long",
      kind: "cache",
      tags: [],
      scope: "global",
      session_id: "s1",
    })
    first.flush()
    first.close()

    const second = createService("p2", path)
    const hits = second.recall("left-pad", { limit: 5 })
    expect(hits.length).toBe(1)
    second.close()
  })

  test("a short memory expires and is not served", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.write({
      title: "plan in progress",
      body: "read the schema first",
      tier: "short",
      kind: "note",
      tags: [],
      ttl_hours: 0,
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const now = Math.floor(Date.now() / 1000)
    const store = openStore(path)
    store.db.query("UPDATE items SET expires_at = ?").run(now - 1)
    store.close()
    const hits = service.recall("schema", { limit: 5 })
    expect(hits.length).toBe(0)
    service.close()
  })

  test("the digest names the tier of every memory", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.write({
      title: "a note",
      body: "the parser lives here",
      tier: "short",
      kind: "note",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.write({
      title: "a fact",
      body: "the parser lives in internal/store",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const digest = service.digest("parser", 6)
    expect(digest).toContain("[note]")
    expect(digest).toContain("[mem]")
    service.close()
  })

  test("a write is readable by the next recall", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.write({
      title: "smoke test memory",
      body: "plugin works",
      tier: "short",
      kind: "note",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    const hits = service.recall("plugin", { limit: 5 })
    expect(hits.length).toBe(1)
    expect(hits[0].item.title).toBe("smoke test memory")
    service.close()
  })

  test("a recalled memory is given more life", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.write({
      title: "useful fact",
      body: "the body of the fact",
      tier: "short",
      kind: "note",
      tags: [],
      ttl_hours: 2,
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    // The expiry is a sliding window: the last use plus the item's own
    // lifetime. A recall moves it out; a memory nobody recalls runs out.
    service.recall("useful", { limit: 5 })
    const row = service.store.db.query("SELECT expires_at, last_used, ttl_hours FROM items").get() as {
      expires_at: number
      last_used: number
      ttl_hours: number
    }
    expect(row.expires_at - row.last_used).toBe(2 * 3600)
    service.close()
  })

  test("knowledge lives at least a week", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.write({
      title: "how to optimize the query",
      body: "index the joined column",
      tier: "short",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const row = service.store.db.query("SELECT expires_at, ttl_hours FROM items").get() as {
      expires_at: number
      ttl_hours: number
    }
    expect(row.ttl_hours).toBe(24 * 7)
    service.close()
  })

  test("a note keeps the tier lifetime", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.write({
      title: "plan in progress",
      body: "read the schema first",
      tier: "short",
      kind: "note",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const row = service.store.db.query("SELECT ttl_hours FROM items").get() as { ttl_hours: number }
    expect(row.ttl_hours).toBe(12)
    service.close()
  })

  test("the recent list names the id of every memory", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "browsable note",
      body: "the body",
      tier: "short",
      kind: "note",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const items = service.recent({ limit: 5 })
    expect(items.length).toBe(1)
    expect(items[0].id).toBe(written.id)
    service.close()
  })

  test("a write queue becomes one transaction", () => {
    const path = tempPath()
    const service = createService("p1", path)
    for (let index = 0; index < 5; index++) {
      service.write({
        title: `note ${index}`,
        body: `body ${index}`,
        tier: "short",
        kind: "note",
        tags: [],
        scope: "project",
        session_id: "s1",
      })
    }
    expect(service.stats().queued).toBe(5)
    service.flush()
    expect(service.stats().queued).toBe(0)
    const store = openStore(path)
    const row = store.db.query("SELECT count(*) AS n FROM items").get() as { n: number }
    expect(Number(row.n)).toBe(5)
    store.close()
    service.close()
  })
})

describe("the search", () => {
  test("finds a memory by a substring when no whole word matches", () => {
    const path = tempPath()
    const store = openStore(path)
    store.writeBatch([
      {
        id: "a",
        tier: "long",
        kind: "fact",
        title: "modernc sqlite",
        body: "the postgresql driver is pure go",
        tags: [],
        project_id: "p1",
        session_id: "s1",
        created_at: 0,
        updated_at: 0,
        expires_at: 9_999_999_999,
        ttl_hours: 24,
      },
    ])
    // "gres" is a substring of "postgresql" and shares no whole token with it.
    const hits = search(store, "gres", {
      project_id: "p1",
      tiers: ["short", "long"],
      limit: 5,
      now: 1000,
    })
    expect(hits.length).toBe(1)
    store.close()
  })
})
