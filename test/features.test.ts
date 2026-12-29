import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createService } from "../src/service"
import { exportTool, importTool, statsTool, updateTool, auditTool } from "../src/tools"
import { recallTool } from "../src/tools"

/** A fresh memory file in a temp directory. */
function tempPath(): string {
  return join(mkdtempSync(join(tmpdir(), "opencode-memory-")), "memory.db")
}

/** The text a tool returned. */
async function textOf(tool: { execute: (input: unknown) => Promise<unknown> }, input: unknown): Promise<string> {
  const result = (await tool.execute(input)) as { content: string }
  return String(result.content)
}

describe("the update", () => {
  test("changes the body and keeps the id", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "a fact about the parser",
      body: "the parser lives in internal/store",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    expect(service.update(written.id, { body: "the parser lives in internal/parser" })).toBe(true)
    const row = service.store.db.query("SELECT id, body FROM items WHERE id = ?").get(written.id) as {
      id: string
      body: string
    }
    expect(row.id).toBe(written.id)
    expect(row.body).toBe("the parser lives in internal/parser")
    service.close()
  })

  test("keeps the lifetime and the feedback", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "a fact about the parser",
      body: "the parser lives in internal/store",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    service.feedback(written.id, "useful")
    const before = service.store.db.query("SELECT ttl_hours, feedback, expires_at FROM items WHERE id = ?").get(written.id) as {
      ttl_hours: number
      feedback: number
      expires_at: number
    }
    service.update(written.id, { body: "the parser lives in internal/parser" })
    const after = service.store.db.query("SELECT ttl_hours, feedback, expires_at FROM items WHERE id = ?").get(written.id) as {
      ttl_hours: number
      feedback: number
      expires_at: number
    }
    expect(after.ttl_hours).toBe(before.ttl_hours)
    expect(after.feedback).toBe(before.feedback)
    expect(after.expires_at).toBe(before.expires_at)
    service.close()
  })

  test("the search index follows the change", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "a fact about the parser",
      body: "the parser lives in internal/store",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    service.update(written.id, { body: "the parser lives in internal/lexer" })
    const hits = service.recall("lexer", { limit: 5 })
    expect(hits.length).toBe(1)
    expect(hits[0].item.id).toBe(written.id)
    service.close()
  })

  test("an empty change keeps what is there", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "a fact about the parser",
      body: "the parser lives in internal/store",
      tier: "long",
      kind: "fact",
      tags: ["one"],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    service.update(written.id, { title: "", body: "", tags: [] })
    const row = service.store.db.query("SELECT title, body, tags FROM items WHERE id = ?").get(written.id) as {
      title: string
      body: string
      tags: string
    }
    expect(row.title).toBe("a fact about the parser")
    expect(row.body).toBe("the parser lives in internal/store")
    expect(row.tags).toBe("one")
    service.close()
  })

  test("a memory that is not there is not changed", () => {
    const path = tempPath()
    const service = createService("p1", path)
    expect(service.update("no-such-id", { body: "x" })).toBe(false)
    service.close()
  })

  test("the tool reports what it did", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "a fact",
      body: "the old body",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const tool = updateTool(service)
    const content = await textOf(tool, { id: written.id, body: "the new body" })
    expect(content).toContain(written.id)
    service.close()
  })

  test("the tool asks for something to change", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "a fact",
      body: "the body",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const tool = updateTool(service)
    const content = await textOf(tool, { id: written.id })
    expect(content).toContain("needs a title, a body, or tags")
    service.close()
  })
})

describe("the stats", () => {
  test("reports the state of the store", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "a note", body: "b", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
      { title: "a fact", body: "b", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
      { title: "a habit", body: "b", tier: "long", kind: "habit", tags: ["always"], scope: "project", session_id: "s1" },
    ])
    const content = await textOf(statsTool(service), {})
    expect(content).toContain("notes: 1")
    expect(content).toContain("facts: 1")
    expect(content).toContain("habits: 1")
    service.close()
  })
})

describe("the filter", () => {
  test("a kind narrows the search", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "the parser lesson", body: "the parser was wrong", tier: "long", kind: "lesson", tags: [], scope: "project", session_id: "s1" },
      { title: "the parser fact", body: "the parser lives here", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    const hits = service.recallFiltered("parser", { kind: "lesson", limit: 5 })
    expect(hits.length).toBe(1)
    expect(hits[0].item.kind).toBe("lesson")
    service.close()
  })

  test("a tag narrows the search", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "the api of the parser", body: "the parser takes a token", tier: "long", kind: "fact", tags: ["api"], scope: "project", session_id: "s1" },
      { title: "the ui of the parser", body: "the parser shows a panel", tier: "long", kind: "fact", tags: ["ui"], scope: "project", session_id: "s1" },
    ])
    const hits = service.recallFiltered("parser", { tag: "api", limit: 5 })
    expect(hits.length).toBe(1)
    expect(hits[0].item.title).toContain("api")
    service.close()
  })

  test("a tag is matched as a whole word", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "the apidocs of the parser", body: "the parser has apidocs", tier: "long", kind: "fact", tags: ["apidocs"], scope: "project", session_id: "s1" },
    ])
    const hits = service.recallFiltered("parser", { tag: "api", limit: 5 })
    expect(hits.length).toBe(0)
    service.close()
  })

  test("a filter without a query lists the newest of that family", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "a lesson", body: "the parser was wrong", tier: "long", kind: "lesson", tags: ["parser"], scope: "project", session_id: "s1" },
      { title: "a fact", body: "the parser lives here", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    // A filter that matches nothing is not an empty store: the store holds
    // plenty of memories of another kind.
    const content = await textOf(recallTool(service), { kind: "lesson" })
    expect(content).toContain("a lesson")
    expect(content).not.toContain("a fact")
    service.close()
  })

  test("a filter that matches nothing says so", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "a fact", body: "the parser lives here", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    const content = await textOf(recallTool(service), { kind: "lesson" })
    expect(content).toContain("No memory of kind")
    expect(content).not.toContain("The memory is empty")
    service.close()
  })

  test("the tool takes the filter", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "the parser lesson", body: "the parser was wrong", tier: "long", kind: "lesson", tags: [], scope: "project", session_id: "s1" },
      { title: "the parser fact", body: "the parser lives here", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    const content = await textOf(recallTool(service), { query: "parser", kind: "lesson" })
    expect(content).toContain("lesson")
    expect(content).not.toContain("the parser fact")
    service.close()
  })
})

describe("the export and the import", () => {
  test("a broken limit falls back to the default", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "a note", body: "b", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
    ])
    // A limit that is not a number must not read as "show nothing": the
    // store would look empty when it is not.
    const content = await textOf(exportTool(service), { limit: "abc" })
    expect(content).toContain("showing 1 from 0")
    service.close()
  })

  test("the export holds every memory", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "a note", body: "the body of the note", tier: "short", kind: "note", tags: ["one"], scope: "project", session_id: "s1" },
      { title: "a fact", body: "the body of the fact", tier: "long", kind: "fact", tags: ["two"], scope: "project", session_id: "s1" },
    ])
    const content = await textOf(exportTool(service), {})
    const parsed = JSON.parse(content.slice(content.indexOf("{"))) as {
      version: number
      total: number
      items: Array<{ title: string; tier: string; tags: string[] }>
    }
    expect(parsed.version).toBe(1)
    expect(parsed.total).toBe(2)
    expect(parsed.items.length).toBe(2)
    expect(parsed.items.map((item) => item.title)).toContain("a note")
    service.close()
  })

  test("the export comes in pages", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany(
      Array.from({ length: 6 }, (_, index) => ({
        title: `note ${index}`,
        body: "the body",
        tier: "short" as const,
        kind: "note" as const,
        tags: [],
        scope: "project" as const,
        session_id: "s1",
      })),
    )
    const first = await textOf(exportTool(service), { limit: 2, offset: 0 })
    const parsed = JSON.parse(first.slice(first.indexOf("{"))) as { total: number; items: unknown[] }
    expect(parsed.total).toBe(6)
    expect(parsed.items.length).toBe(2)
    const second = await textOf(exportTool(service), { limit: 2, offset: 2 })
    const parsed2 = JSON.parse(second.slice(second.indexOf("{"))) as { items: Array<{ title: string }> }
    expect(parsed2.items[0].title).not.toBe(
      (JSON.parse(first.slice(first.indexOf("{"))) as { items: Array<{ title: string }> }).items[0].title,
    )
    service.close()
  })

  test("the export can be filtered by kind", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "a note", body: "b", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
      { title: "a fact", body: "b", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    const content = await textOf(exportTool(service), { kind: "fact" })
    const parsed = JSON.parse(content.slice(content.indexOf("{"))) as { total: number; items: Array<{ kind: string }> }
    expect(parsed.total).toBe(1)
    expect(parsed.items[0].kind).toBe("fact")
    service.close()
  })

  test("an import writes the memories back", async () => {
    const sourcePath = tempPath()
    const source = createService("p1", sourcePath)
    source.writeMany([
      { title: "a note", body: "the body of the note", tier: "short", kind: "note", tags: ["one"], scope: "project", session_id: "s1" },
    ])
    const exported = await textOf(exportTool(source), {})
    source.close()

    const target = createService("p2", tempPath())
    const content = await textOf(importTool(target), { items: JSON.parse(exported.slice(exported.indexOf("{"))).items })
    expect(content).toContain("Wrote 1 memory")
    const hits = target.recall("body of the note", { limit: 5 })
    expect(hits.length).toBe(1)
    target.close()
  })

  test("an import of the export text works too", async () => {
    const sourcePath = tempPath()
    const source = createService("p1", sourcePath)
    source.writeMany([
      { title: "a note", body: "the body of the note", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
    ])
    const exported = await textOf(exportTool(source), {})
    source.close()

    const target = createService("p2", tempPath())
    const content = await textOf(importTool(target), { text: exported })
    expect(content).toContain("Wrote 1 memory")
    target.close()
  })

  test("an import leaves a memory that is already there alone", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "an important fact",
      body: "the correct body",
      tier: "long",
      kind: "fact",
      tags: ["keep"],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    // An import is usually a restore, and a restore must not change what is
    // already in the store.
    const content = await textOf(importTool(service), {
      items: [{ id: written.id, title: "an important fact", body: "a different body", tier: "long", kind: "fact" }],
    })
    expect(content).toContain("Wrote 0 memories")
    const row = service.store.db.query("SELECT body FROM items WHERE id = ?").get(written.id) as { body: string }
    expect(row.body).toBe("the correct body")
    service.close()
  })
  test("a record that is not a memory is skipped", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    const content = await textOf(importTool(service), {
      items: [{ body: "no title" }, { title: "a real one", body: "b" }, "not an object"],
    })
    expect(content).toContain("Wrote 1 memory")
    expect(content).toContain("2 records were skipped")
    service.close()
  })

  test("an import of broken json is refused", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    const content = await textOf(importTool(service), { text: "{not json" })
    expect(content).toContain("could not read the JSON")
    service.close()
  })

  test("an import holds a habit to a week, like the write path", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const now = Math.floor(Date.now() / 1000)
    service.importItems([
      {
        id: "h",
        title: "a habit",
        body: "b",
        tier: "long",
        kind: "habit",
        tags: [],
        project_id: "p1",
        created_at: now,
        updated_at: now,
        expires_at: now + 100 * 365 * 86_400,
        ttl_hours: 87_600,
        use_count: 0,
        last_used: 0,
        feedback: 0,
        corrected_at: 0,
        correction: "",
      },
    ])
    const row = service.store.db.query("SELECT ttl_hours, expires_at FROM items WHERE id = 'h'").get() as {
      ttl_hours: number
      expires_at: number
    }
    expect(row.ttl_hours).toBe(24 * 7)
    expect(row.expires_at).toBeLessThanOrEqual(now + 24 * 7 * 3600)
    service.close()
  })

  test("an import keeps the id, so it does not double the store", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "a note", body: "the body", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
    ])
    const exported = JSON.parse(await textOf(exportTool(service), {}).then((text) => text.slice(text.indexOf("{")))) as {
      items: unknown[]
    }
    await textOf(importTool(service), { items: exported.items })
    const row = service.store.db.query("SELECT count(*) AS n FROM items").get() as { n: number }
    expect(Number(row.n)).toBe(1)
    service.close()
  })
})

describe("the audit", () => {
  test("names a memory that was found wrong", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "a fact that turned out wrong",
      body: "the body",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    service.feedback(written.id, "corrected", "the right answer")
    const findings = service.audit(20)
    expect(findings.some((finding) => finding.item.id === written.id)).toBe(true)
    expect(findings.some((finding) => finding.reason.includes("wrong"))).toBe(true)
    service.close()
  })

  test("names two memories that say the same thing", () => {
    const path = tempPath()
    const service = createService("p1", path)
    // The write path refuses a memory that is the same as one it already
    // holds, so the two that get through are the ones an import brings in
    // or the ones that are nearly the same. Both are worth a look.
    service.importItems([
      {
        id: "one",
        title: "the parser lives in internal/store",
        body: "the parser lives in internal/store",
        tier: "long",
        kind: "fact",
        tags: [],
        project_id: "p1",
        created_at: 1,
        updated_at: 1,
        expires_at: 9_999_999_999,
        ttl_hours: 24,
        use_count: 0,
        last_used: 0,
        feedback: 0,
        corrected_at: 0,
        correction: "",
      },
      {
        id: "two",
        title: "the parser lives in internal/store",
        body: "the parser lives in internal/store",
        tier: "long",
        kind: "fact",
        tags: [],
        project_id: "p1",
        created_at: 1,
        updated_at: 1,
        expires_at: 9_999_999_999,
        ttl_hours: 24,
        use_count: 0,
        last_used: 0,
        feedback: 0,
        corrected_at: 0,
        correction: "",
      },
    ])
    const findings = service.audit(20)
    expect(findings.some((finding) => finding.reason.includes("says the same thing"))).toBe(true)
    service.close()
  })

  test("a memory that was used is not reported as never used", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "a fact about the parser", body: "the parser lives here", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    service.recall("parser", { limit: 5 })
    const findings = service.audit(20)
    expect(findings.some((finding) => finding.reason === "never used")).toBe(false)
    service.close()
  })

  test("the tool names the id, so a finding can be acted on", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "a fact that turned out wrong",
      body: "the body",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    service.feedback(written.id, "corrected", "the right answer")
    const content = await textOf(auditTool(service), {})
    expect(content).toContain(written.id)
    service.close()
  })
})
