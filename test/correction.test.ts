import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createService } from "../src/service"

/** A fresh memory file in a temp directory. */
function tempPath(): string {
  return join(mkdtempSync(join(tmpdir(), "opencode-memory-")), "memory.db")
}

describe("the correction", () => {
  test("a memory can be replaced by a new one", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const wrong = service.write({
      title: "Midtrans API versioning lives in the URL path",
      body: "Midtrans has no global version header. The version is in the path: Snap /snap/v1/transactions.",
      tier: "long",
      kind: "fact",
      tags: ["midtrans"],
      scope: "project",
      session_id: "s1",
    })
    service.flush()

    const right = service.write({
      title: "Midtrans API versioning lives in the URL path",
      body: "Midtrans has no global version header. The version is in the path: Snap /snap/v2/transactions.",
      tier: "long",
      kind: "fact",
      tags: ["midtrans"],
      scope: "project",
      session_id: "s1",
      supersedes: wrong.id,
    })

    // The correction says the same thing as the memory it replaces, so the
    // duplicate check would have thrown it away.
    expect(right.duplicate).toBe(false)
    expect(right.supersedes).toBe(wrong.id)
    service.flush()

    const stored = service.store.db.query("SELECT count(*) AS n FROM items").get() as { n: number }
    expect(Number(stored.n)).toBe(2)
    service.close()
  })

  test("the memory that was replaced is marked as corrected", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const wrong = service.write({
      title: "a fact about the parser",
      body: "the parser lives in internal/store",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    service.write({
      title: "a fact about the parser",
      body: "the parser lives in internal/parser",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
      supersedes: wrong.id,
    })
    service.flush()

    const row = service.store.db.query("SELECT corrected_at, feedback FROM items WHERE id = ?").get(wrong.id) as {
      corrected_at: number
      feedback: number
    }
    expect(row.corrected_at).toBeGreaterThan(0)
    expect(row.feedback).toBeLessThan(0)
    service.close()
  })

  test("a replacement that names a memory that is not there is refused", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const result = service.write({
      title: "a fact",
      body: "the body",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
      supersedes: "no-such-id",
    })
    expect(result.duplicate).toBe(true)
    service.flush()
    const stored = service.store.db.query("SELECT count(*) AS n FROM items").get() as { n: number }
    expect(Number(stored.n)).toBe(0)
    service.close()
  })

  test("the text of the correction is kept on the memory", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const wrong = service.write({
      title: "a fact about the parser",
      body: "the parser lives in internal/store",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    service.write({
      title: "a fact about the parser",
      body: "the parser lives in internal/parser",
      tier: "long",
      kind: "fact",
      tags: [],
      scope: "project",
      session_id: "s1",
      supersedes: wrong.id,
    })
    service.flush()

    const row = service.store.db.query("SELECT correction FROM items WHERE id = ?").get(wrong.id) as {
      correction: string
    }
    expect(row.correction).toContain("internal/parser")
    service.close()
  })
})

describe("the correction text", () => {
  test("a feedback correction is kept on the memory", () => {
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
    service.feedback(written.id, "corrected", "the parser lives in internal/parser")
    const row = service.store.db.query("SELECT correction FROM items WHERE id = ?").get(written.id) as {
      correction: string
    }
    expect(row.correction).toBe("the parser lives in internal/parser")
    service.close()
  })

  test("a later correction replaces the earlier text", () => {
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
    service.feedback(written.id, "corrected", "the first correction")
    service.feedback(written.id, "corrected", "the second correction")
    const row = service.store.db.query("SELECT correction FROM items WHERE id = ?").get(written.id) as {
      correction: string
    }
    expect(row.correction).toBe("the second correction")
    service.close()
  })

  test("a useful feedback does not erase the correction text", () => {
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
    service.feedback(written.id, "corrected", "the correction")
    service.feedback(written.id, "useful")
    const row = service.store.db.query("SELECT correction FROM items WHERE id = ?").get(written.id) as {
      correction: string
    }
    expect(row.correction).toBe("the correction")
    service.close()
  })
})
