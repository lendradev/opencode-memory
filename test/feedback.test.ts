import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStore } from "../src/db"
import { createService } from "../src/service"
import { feedbackWeight, search } from "../src/store"

/** A fresh memory file in a temp directory. */
function tempPath(): string {
  return join(mkdtempSync(join(tmpdir(), "opencode-memory-")), "memory.db")
}

describe("the feedback", () => {
  test("a corrected memory is demoted below a memory that was not", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.write({
      title: "the parser lives in internal/store",
      body: "first body",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    service.write({
      title: "the parser lives in internal/parser",
      body: "second body",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const wrong = service.recent({ limit: 5 }).find((item) => item.title.includes("internal/store"))
    expect(wrong).toBeDefined()
    service.feedback(wrong!.id, "corrected")
    const hits = service.recall("parser internal", { limit: 5 })
    expect(hits.length).toBeGreaterThan(0)
    const demoted = hits.find((hit) => hit.item.id === wrong!.id)
    const other = hits.find((hit) => hit.item.id !== wrong!.id)
    if (demoted && other) expect(other.score).toBeGreaterThan(demoted.score)
    service.close()
  })

  test("a corrected memory is given a week, not ten years", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "a long lived fact",
      body: "the body",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const row = service.store.db.query("SELECT expires_at, ttl_hours FROM items WHERE id = ?").get(written.id) as {
      expires_at: number
      ttl_hours: number
    }
    expect(row.ttl_hours).toBe(24 * 365 * 10)
    service.feedback(written.id, "corrected")
    const after = service.store.db.query("SELECT expires_at, ttl_hours FROM items WHERE id = ?").get(written.id) as {
      expires_at: number
      ttl_hours: number
    }
    expect(after.ttl_hours).toBe(24 * 7)
    service.close()
  })

  test("useful feedback lifts a memory", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "a useful fact",
      body: "the body",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const before = service.store.db.query("SELECT feedback FROM items WHERE id = ?").get(written.id) as {
      feedback: number
    }
    expect(before.feedback).toBe(0)
    const result = service.feedback(written.id, "useful")
    expect(result?.feedback).toBe(1)
    service.close()
  })

  test("feedback on a memory that is not there changes nothing", () => {
    const path = tempPath()
    const service = createService("p1", path)
    expect(service.feedback("no-such-id", "useful")).toBeUndefined()
    service.close()
  })

  test("the feedback weight ages away", () => {
    const now = 1_800_000_000
    // A correction from a year ago counts less than one from today.
    const fresh = feedbackWeight(-3, now, now)
    const old = feedbackWeight(-3, now - 365 * 86_400, now)
    expect(fresh).toBeLessThan(old)
    expect(fresh).toBeCloseTo(-3, 5)
  })
})

describe("the migration", () => {
  test("an older file without the feedback columns is migrated", () => {
    const path = tempPath()
    const old = new Database(path, { create: true })
    old.exec(`CREATE TABLE items (
      id TEXT PRIMARY KEY, tier TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'note',
      title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT 'global', session_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      ttl_hours INTEGER NOT NULL DEFAULT 24, use_count INTEGER NOT NULL DEFAULT 0, last_used INTEGER NOT NULL DEFAULT 0
    )`)
    old.exec(
      "INSERT INTO items (id, tier, title, body, created_at, updated_at, expires_at) VALUES ('old', 'long', 'an old memory', 'the body', 1, 1, 9999999999)",
    )
    old.close()

    const store = openStore(path)
    const row = store.db.query("SELECT feedback, corrected_at FROM items WHERE id = 'old'").get() as {
      feedback: number
      corrected_at: number
    }
    expect(row.feedback).toBe(0)
    expect(row.corrected_at).toBe(0)
    store.close()
  })

  test("a row written before the search tables existed is findable after the migration", () => {
    const path = tempPath()
    const old = new Database(path, { create: true })
    old.exec(`CREATE TABLE items (
      id TEXT PRIMARY KEY, tier TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'note',
      title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT 'global', session_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      ttl_hours INTEGER NOT NULL DEFAULT 24, use_count INTEGER NOT NULL DEFAULT 0, last_used INTEGER NOT NULL DEFAULT 0
    )`)
    old.exec(
      "INSERT INTO items (id, tier, kind, title, body, created_at, updated_at, expires_at) VALUES ('old', 'long', 'fact', 'fact about the parser', 'the body', 1, 1, 9999999999)",
    )
    old.close()

    // The search tables do not exist yet, so the row is not tokenized.
    const store = openStore(path)
    const hits = search(store, "parser", {
      project_id: "p1",
      tiers: ["short", "long"],
      limit: 5,
      now: 100,
    })
    expect(hits.length).toBe(1)
    expect(hits[0].item.id).toBe("old")
    store.close()
  })
})
