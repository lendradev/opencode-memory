import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStore } from "../src/db"
import { createService } from "../src/service"
import { feedbackBulkTool, forgetBulkTool, writeBulkTool } from "../src/tools"

/** A fresh memory file in a temp directory. */
function tempPath(): string {
  return join(mkdtempSync(join(tmpdir(), "opencode-memory-")), "memory.db")
}

describe("the bulk write", () => {
  test("stores every item of the batch", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const results = service.writeMany([
      { title: "first fact", body: "the first body", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
      { title: "second fact", body: "the second body", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
      { title: "third note", body: "the third body", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
    ])
    expect(results.length).toBe(3)
    expect(results.every((result) => !result.duplicate)).toBe(true)
    const store = openStore(path)
    const row = store.db.query("SELECT count(*) AS n FROM items").get() as { n: number }
    expect(Number(row.n)).toBe(3)
    store.close()
    service.close()
  })

  test("the batch is readable right away, without waiting out the flush window", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "readable right away", body: "the body of the batch", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
    ])
    const hits = service.recall("readable", { limit: 5 })
    expect(hits.length).toBe(1)
    expect(hits[0].item.title).toBe("readable right away")
    service.close()
  })

  test("an item that repeats an existing memory is not written twice", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.write({
      title: "OSV scan result",
      body: "modernc.org/sqlite v1.62.0 has no advisory",
      tier: "long",
      kind: "cache",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const results = service.writeMany([
      { title: "OSV scan result", body: "modernc.org/sqlite v1.62.0 has no advisory", tier: "long", kind: "cache", tags: [], scope: "project", session_id: "s1" },
      { title: "a different fact", body: "about something else entirely", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    expect(results[0].duplicate).toBe(true)
    expect(results[1].duplicate).toBe(false)
    const store = openStore(path)
    const row = store.db.query("SELECT count(*) AS n FROM items").get() as { n: number }
    expect(Number(row.n)).toBe(2)
    store.close()
    service.close()
  })

  test("two items of one batch that say the same thing do not both land", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const results = service.writeMany([
      { title: "the same fact", body: "the very same body text", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
      { title: "the same fact", body: "the very same body text", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    expect(results[0].duplicate).toBe(false)
    expect(results[1].duplicate).toBe(true)
    expect(results[1].duplicate_of).toBe(results[0].id)
    const store = openStore(path)
    const row = store.db.query("SELECT count(*) AS n FROM items").get() as { n: number }
    expect(Number(row.n)).toBe(1)
    store.close()
    service.close()
  })
})

describe("the bulk forget", () => {
  test("removes every id of the batch", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const results = service.writeMany([
      { title: "one", body: "first body", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
      { title: "two", body: "second body", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
      { title: "three", body: "third body", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
    ])
    const removed = service.forgetMany([results[0].id, results[1].id])
    expect(removed).toBe(2)
    const store = openStore(path)
    const row = store.db.query("SELECT count(*) AS n FROM items").get() as { n: number }
    expect(Number(row.n)).toBe(1)
    store.close()
    service.close()
  })

  test("an unknown id does not stop the rest", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const results = service.writeMany([
      { title: "kept", body: "the body of the kept item", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
    ])
    const removed = service.forgetMany(["no-such-id", results[0].id])
    expect(removed).toBe(1)
    service.close()
  })
})

describe("the bulk feedback", () => {
  test("records the outcome of every item", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const results = service.writeMany([
      { title: "the useful one", body: "the body of the useful item", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
      { title: "the wrong one", body: "the body of the wrong item", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    const feedback = service.feedbackMany([
      { id: results[0].id, outcome: "useful" },
      { id: results[1].id, outcome: "corrected" },
    ])
    expect(feedback.length).toBe(2)
    expect(feedback[0].ok).toBe(true)
    expect(feedback[0].feedback).toBe(1)
    expect(feedback[1].ok).toBe(true)
    expect(feedback[1].feedback).toBe(-3)
    service.close()
  })

  test("an unknown id is reported without stopping the rest", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const results = service.writeMany([
      { title: "the real one", body: "the body of the real item", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    const feedback = service.feedbackMany([
      { id: "no-such-id", outcome: "useful" },
      { id: results[0].id, outcome: "useful" },
    ])
    expect(feedback[0].ok).toBe(false)
    expect(feedback[1].ok).toBe(true)
    expect(feedback[1].feedback).toBe(1)
    service.close()
  })

  test("a corrected item of the batch gets the week of life, not the year", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const results = service.writeMany([
      { title: "the wrong one", body: "the body of the wrong item", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    service.feedbackMany([{ id: results[0].id, outcome: "corrected" }])
    const row = service.store.db.query("SELECT ttl_hours, feedback FROM items WHERE id = ?").get(results[0].id) as {
      ttl_hours: number
      feedback: number
    }
    expect(row.ttl_hours).toBe(24 * 7)
    expect(row.feedback).toBe(-3)
    service.close()
  })
})

describe("the bulk tools", () => {
  test("the write tool reports the ids of the stored items", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    const tool = writeBulkTool(service)
    const result = await tool.execute(
      {
        items: [
          { title: "one fact", body: "the body of the first one", tier: "long", kind: "fact" },
          { title: "two fact", body: "the body of the second one", tier: "long", kind: "fact" },
        ],
      },
      { sessionID: "s1" },
    )
    const content = String((result as { content: string }).content)
    expect(content).toContain("Stored 2 memories in one transaction.")
    const store = openStore(path)
    const row = store.db.query("SELECT count(*) AS n FROM items").get() as { n: number }
    expect(Number(row.n)).toBe(2)
    store.close()
    service.close()
  })

  test("the write tool refuses an empty batch", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    const tool = writeBulkTool(service)
    const result = await tool.execute({ items: [] }, { sessionID: "s1" })
    expect(String((result as { content: string }).content)).toContain("at least one item")
    service.close()
  })

  test("the forget tool says how many were not found", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.writeMany([
      { title: "gone", body: "the body of the item to remove", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
    ])
    const tool = forgetBulkTool(service)
    const result = await tool.execute({ ids: [written[0].id, "no-such-id"] })
    const content = String((result as { content: string }).content)
    expect(content).toContain("Removed 1 memory in one transaction.")
    expect(content).toContain("1 id was not found.")
    service.close()
  })

  test("the feedback tool reports the unknown id and keeps the rest", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.writeMany([
      { title: "the real one", body: "the body of the real item", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    const tool = feedbackBulkTool(service)
    const result = await tool.execute({
      items: [
        { id: "no-such-id", outcome: "useful" },
        { id: written[0].id, outcome: "useful" },
      ],
    })
    const content = String((result as { content: string }).content)
    expect(content).toContain("Recorded 1 outcome in one transaction.")
    expect(content).toContain("no memory with that id")
    service.close()
  })
})
