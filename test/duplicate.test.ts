import { describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createService } from "../src/service"
import { overlap, tokenize } from "../src/store"

/** A fresh memory file in a temp directory. */
function tempPath(): string {
  return join(mkdtempSync(join(tmpdir(), "opencode-memory-")), "memory.db")
}

describe("the duplicate check", () => {
  test("a candidate that only names part of a memory is not a duplicate", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.write({
      title: "OSV scan result",
      body: "modernc.org/sqlite v1.62.0 has no advisory at all",
      tier: "long",
      kind: "cache",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const result = service.write({
      title: "osv scan",
      body: "",
      tier: "short",
      kind: "note",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    expect(result.duplicate).toBe(false)
    service.close()
  })

  test("the same memory written twice in one flush window is stored once", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const first = service.write({
      title: "twin memory",
      body: "the same body",
      tier: "short",
      kind: "note",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    const second = service.write({
      title: "twin memory",
      body: "the same body",
      tier: "short",
      kind: "note",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    expect(second.duplicate).toBe(true)
    expect(second.duplicate_of).toBe(first.id)
    service.flush()
    expect(service.store.db.query("SELECT count(*) AS n FROM items").get()).toEqual({ n: 1 })
    service.close()
  })

  test("an expired memory does not block a new one", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.write({
      title: "expired note",
      body: "content that will expire",
      tier: "short",
      kind: "note",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    service.store.db.query("UPDATE items SET expires_at = 0").run()
    const result = service.write({
      title: "expired note",
      body: "content that will expire",
      tier: "short",
      kind: "note",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    expect(result.duplicate).toBe(false)
    service.close()
  })

  test("a global memory is one memory for every project", () => {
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
    const result = second.write({
      title: "package scan",
      body: "left-pad v1.3.0 is clean",
      tier: "long",
      kind: "cache",
      tags: [],
      scope: "global",
      session_id: "s2",
    })
    expect(result.duplicate).toBe(true)
    second.close()
  })
})

describe("the overlap", () => {
  test("the union decides, not the smaller set", () => {
    const stored = tokenize("alpha beta gamma delta")
    const candidate = tokenize("alpha beta")
    // Two of four tokens: not the same memory.
    expect(overlap(candidate, stored)).toBeCloseTo(0.5, 5)
  })

  test("the same text overlaps completely", () => {
    const text = tokenize("alpha beta")
    expect(overlap(text, text)).toBe(1)
  })
})
