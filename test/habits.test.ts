import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BUILTIN_HABITS, cut, formatHabits, HABIT_BODY_LIMIT, HABIT_TOTAL_LIMIT, isLightTask, pickHabits } from "../src/habits"
import { createService } from "../src/service"
import { countByTier } from "../src/store"
import { habitTool } from "../src/tools"

/** A fresh memory file in a temp directory. */
function tempPath(): string {
  return join(mkdtempSync(join(tmpdir(), "opencode-memory-")), "memory.db")
}

describe("the habits", () => {
  test("every built-in habit is one short line", () => {
    for (const habit of BUILTIN_HABITS) {
      expect(habit.body.length).toBeLessThanOrEqual(HABIT_BODY_LIMIT)
      expect(habit.body.split("\n").length).toBe(1)
    }
  })

  test("at most three habits ride along", () => {
    const picked = pickHabits("fix the bug in the parser and commit it")
    expect(picked.length).toBeLessThanOrEqual(3)
  })

  test("the memory loop is not a habit, it is the instruction", () => {
    // The loop is carried by the instruction in the memory block, so it is
    // not repeated as a habit. Paying for the same words twice on every
    // request is waste.
    const picked = pickHabits("anything at all").map((habit) => habit.id)
    expect(picked).not.toContain("memory-loop")
  })

  test("the light habit applies only to a light task", () => {
    expect(pickHabits("what time is it", { light: true }).map((habit) => habit.id)).toContain("light-task")
    expect(pickHabits("what time is it", { light: false }).map((habit) => habit.id)).not.toContain("light-task")
  })

  test("a keyword brings its habit", () => {
    const picked = pickHabits("commit the branch and push").map((habit) => habit.id)
    expect(picked).toContain("git-workflow")
  })

  test("a long task is not a light task", () => {
    expect(isLightTask("what time is it")).toBe(true)
    expect(isLightTask("fix the failing test in the parser")).toBe(false)
    expect(isLightTask("a ".repeat(200))).toBe(false)
  })

  test("the habits stay inside the budget", () => {
    const text = formatHabits([
      { title: "one", body: "x".repeat(HABIT_BODY_LIMIT) },
      { title: "two", body: "y".repeat(HABIT_BODY_LIMIT) },
      { title: "three", body: "z".repeat(HABIT_BODY_LIMIT) },
    ])
    expect(text.length).toBeLessThanOrEqual(HABIT_TOTAL_LIMIT)
  })

  test("the same habit twice is only shown once", () => {
    const text = formatHabits([
      { title: "one", body: "never edit a file a reviewer is reading" },
      { title: "two", body: "never edit a file a reviewer is reading" },
    ])
    expect(text.split("\n").length).toBe(1)
  })

  test("two habits that say the same thing are not shown twice", () => {
    const text = formatHabits([
      { title: "one", body: "never edit a file a running reviewer is reading" },
      { title: "two", body: "never edit a file a running reviewer reads" },
    ])
    expect(text.split("\n").length).toBe(1)
  })

  test("habits that say different things are both shown", () => {
    const text = formatHabits([
      { title: "one", body: "never edit a file a reviewer is reading" },
      { title: "two", body: "work on a branch and commit with a semantic message" },
    ])
    expect(text.split("\n").length).toBe(2)
  })

  test("as many habits as the budget allows", () => {
    // The count is not the rule - the budget is. Eight habits that say
    // different things all fit.
    const bodies = [
      "never commit the generated lockfile",
      "run the test suite before the commit",
      "write the failing test first, then the fix",
      "the parser lives in internal/parser, not in src",
      "the build goes on the remote machine, not on the host",
      "read the whole file before you change one line of it",
      "one fact per memory, never a status document",
      "the deployment waits for the human to say so",
    ]
    const habits = bodies.map((body, index) => ({ title: `habit ${index}`, body }))
    const text = formatHabits(habits)
    expect(text.split("\n").length).toBe(8)
  })

  test("a body longer than the limit is cut on a word boundary", () => {
    const text = cut("one two three four five six seven eight nine ten", 20)
    expect(text.length).toBeLessThanOrEqual(21)
    expect(text.endsWith("…")).toBe(true)
    expect(text).not.toContain("  ")
  })
})

describe("the habit memories", () => {
  test("a written habit rides along with a task that names its tag", () => {    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      {
        title: "Run the OSV gate first",
        body: "Never install before the OSV scan passes.",
        tier: "long",
        kind: "habit",
        tags: ["osv", "install"],
        scope: "project",
        session_id: "s1",
      },
    ])
    const picked = service.habits("install a new package")
    expect(picked.map((habit) => habit.body).join(" ")).toContain("OSV")
    service.close()
  })

  test("a written habit stays quiet for a task that does not name its tag", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      {
        title: "Run the OSV gate first",
        body: "Never install before the OSV scan passes.",
        tier: "long",
        kind: "habit",
        tags: ["osv"],
        scope: "project",
        session_id: "s1",
      },
    ])
    const picked = service.habits("what time is it").map((habit) => habit.body).join(" ")
    expect(picked).not.toContain("OSV")
    service.close()
  })

  test("a written habit tagged always rides along with every task", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      {
        title: "Never commit the lock file",
        body: "The lock file is generated.",
        tier: "long",
        kind: "habit",
        tags: ["always"],
        scope: "project",
        session_id: "s1",
      },
    ])
    const picked = service.habits("implement the parser").map((habit) => habit.body).join(" ")
    expect(picked).toContain("lock file")
    service.close()
  })

  test("an always habit comes before the built-in ones", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      {
        title: "Never commit the lock file",
        body: "The lock file is generated.",
        tier: "long",
        kind: "habit",
        tags: ["always"],
        scope: "project",
        session_id: "s1",
      },
    ])
    const picked = service.habits("implement the parser")
    expect(picked[0].title).toBe("Never commit the lock file")
    service.close()
  })

  test("an always habit does not push out every built-in one", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      {
        title: "Never commit the lock file",
        body: "The lock file is generated.",
        tier: "long",
        kind: "habit",
        tags: ["always"],
        scope: "project",
        session_id: "s1",
      },
    ])
    const picked = service.habits("fix the bug in the parser").map((habit) => habit.title)
    expect(picked).toContain("Verify before done")
    service.close()
  })

  test("a written habit body is cut to the limit", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      {
        title: "Long habit",
        body: `${"word ".repeat(120)}`,
        tier: "long",
        kind: "habit",
        tags: ["osv"],
        scope: "project",
        session_id: "s1",
      },
    ])
    const picked = service.habits("osv install")
    const body = picked.find((habit) => habit.title === "Long habit")?.body ?? ""
    expect(body.length).toBeLessThanOrEqual(HABIT_BODY_LIMIT + 1)
    service.close()
  })
})

describe("the counter", () => {
  test("a habit is counted apart from the memories", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "a fact", body: "the body of a fact", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
      { title: "a note", body: "the body of a note", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
      { title: "a habit", body: "the body of a habit", tier: "long", kind: "habit", tags: [], scope: "project", session_id: "s1" },
    ])
    service.flush()
    const counted = countByTier(service.store, "p1", Math.floor(Date.now() / 1000))
    expect(counted.long).toBe(1)
    expect(counted.short).toBe(1)
    expect(counted.habits).toBe(1)
    service.close()
  })

  test("an expired habit is not counted", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "a habit", body: "the body of a habit", tier: "long", kind: "habit", tags: [], scope: "project", session_id: "s1" },
    ])
    service.flush()
    service.store.db.query("UPDATE items SET expires_at = 0").run()
    const counted = countByTier(service.store, "p1", Math.floor(Date.now() / 1000))
    expect(counted.habits).toBe(0)
    service.close()
  })
})

describe("the resume text", () => {
  test("it names the project", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "plan in progress", body: "the parser is half done", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
    ])
    service.flush()
    const resume = service.resume("opencode-memory", 6)
    expect(resume).toContain("Project: opencode-memory")
    expect(resume).toContain("plan in progress")
    service.close()
  })

  test("it is empty when the store is empty", () => {
    const path = tempPath()
    const service = createService("p1", path)
    expect(service.resume("opencode-memory", 6)).toBe("")
    service.close()
  })

  test("the open work comes before the old facts", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "an old fact", body: "a fact from long ago", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
      { title: "an open note", body: "still working on this", tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
    ])
    service.flush()
    const resume = service.resume("p", 6)
    expect(resume.indexOf("an open note")).toBeLessThan(resume.indexOf("an old fact"))
    service.close()
  })

  test("a long body is cut", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "a long note", body: "x".repeat(1000), tier: "short", kind: "note", tags: [], scope: "project", session_id: "s1" },
    ])
    service.flush()
    const resume = service.resume("p", 6)
    expect(resume.length).toBeLessThan(500)
    service.close()
  })

  test("a memory the agent reported as wrong is left out", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.writeMany([
      { title: "the db is postgres", body: "a fact that turned out to be wrong", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    service.flush()
    service.feedback(written[0].id, "corrected")
    expect(service.resume("p", 6)).toBe("")
    service.close()
  })

  test("a habit is not repeated as project state", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      { title: "Never commit the lock file", body: "The lock file is generated.", tier: "long", kind: "habit", tags: ["always"], scope: "project", session_id: "s1" },
    ])
    service.flush()
    expect(service.resume("p", 6)).toBe("")
    service.close()
  })

  test("a memory the digest already served is left out", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.writeMany([
      { title: "the parser lives in internal/parser", body: "the path of the parser", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    service.flush()
    expect(service.resume("p", 6)).toContain("the parser")
    expect(service.resume("p", 6, [written[0].id])).toBe("")
    service.close()
  })

  test("leaving memories out does not make the block short", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const many = []
    for (let index = 0; index < 20; index++) {
      many.push({ title: `fact ${index}`, body: "a durable fact", tier: "long" as const, kind: "fact" as const, tags: [], scope: "project" as const, session_id: "s1" })
    }
    service.writeMany(many)
    service.flush()
    const excluded = service.store.db.query("SELECT id FROM items LIMIT 4").all() as Array<{ id: string }>
    const lines = service.resume("p", 6, excluded.map((row) => row.id)).split("\n").filter((line) => line.startsWith("- "))
    expect(lines.length).toBe(6)
    service.close()
  })

  test("the long tier keeps room even when there are many notes", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const notes = []
    for (let index = 0; index < 6; index++) {
      notes.push({ title: `note ${index}`, body: "an open note", tier: "short" as const, kind: "note" as const, tags: [], scope: "project" as const, session_id: "s1" })
    }
    service.writeMany([
      ...notes,
      { title: "a durable fact", body: "a fact that outlives the notes", tier: "long", kind: "fact", tags: [], scope: "project", session_id: "s1" },
    ])
    service.flush()
    const resume = service.resume("p", 4)
    expect(resume).toContain("a durable fact")
    service.close()
  })
})

describe("the habit tool", () => {
  test("lists the habits of a task", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    const tool = habitTool(service)
    const result = await tool.execute({ query: "commit the branch" })
    const content = String((result as { content: string }).content)
    expect(content).toContain("Git workflow")
    service.close()
  })

  test("lists the built-in habits when no query is given", async () => {
    const path = tempPath()
    const service = createService("p1", path)
    const tool = habitTool(service)
    const result = await tool.execute({})
    const content = String((result as { content: string }).content)
    expect(content).toContain("Git workflow")
    expect(content).toContain("Light task")
    service.close()
  })
})

describe("the life of a habit", () => {
  test("a habit lives a week, not ten years", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "Never commit the lock file",
      body: "The lock file is generated.",
      tier: "long",
      kind: "habit",
      tags: ["always"],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const row = service.store.db.query("SELECT expires_at, created_at, ttl_hours FROM items WHERE id = ?").get(written.id) as {
      expires_at: number
      created_at: number
      ttl_hours: number
    }
    expect(row.ttl_hours).toBe(24 * 7)
    expect(row.expires_at - row.created_at).toBe(24 * 7 * 3600)
    service.close()
  })

  test("a habit that rides along is given more life", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "Never commit the lock file",
      body: "The lock file is generated.",
      tier: "long",
      kind: "habit",
      tags: ["always"],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    // The habit expires a week from now. The clock is pushed back so the
    // difference is visible.
    service.store.db.query("UPDATE items SET expires_at = expires_at - 86400 WHERE id = ?").run(written.id)
    const before = service.store.db.query("SELECT expires_at FROM items WHERE id = ?").get(written.id) as {
      expires_at: number
    }
    service.habits("implement the parser")
    const after = service.store.db.query("SELECT expires_at, use_count FROM items WHERE id = ?").get(written.id) as {
      expires_at: number
      use_count: number
    }
    expect(after.expires_at).toBeGreaterThan(before.expires_at)
    expect(after.use_count).toBe(1)
    service.close()
  })

  test("a habit that did not ride along is not given more life", () => {
    const path = tempPath()
    const service = createService("p1", path)
    const written = service.write({
      title: "Run the OSV gate first",
      body: "Never install before the OSV scan passes.",
      tier: "long",
      kind: "habit",
      tags: ["osv"],
      scope: "project",
      session_id: "s1",
    })
    service.flush()
    const before = service.store.db.query("SELECT expires_at FROM items WHERE id = ?").get(written.id) as {
      expires_at: number
    }
    service.habits("implement the parser")
    const after = service.store.db.query("SELECT expires_at, use_count FROM items WHERE id = ?").get(written.id) as {
      expires_at: number
      use_count: number
    }
    expect(after.expires_at).toBe(before.expires_at)
    expect(after.use_count).toBe(0)
    service.close()
  })
})

describe("the habit and the digest", () => {
  test("a habit is not served in the digest", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      {
        title: "Never commit the lock file",
        body: "The lock file is generated.",
        tier: "long",
        kind: "habit",
        tags: ["always"],
        scope: "project",
        session_id: "s1",
      },
      {
        title: "a fact about the lock file",
        body: "the lock file is written by the package manager",
        tier: "long",
        kind: "fact",
        tags: [],
        scope: "project",
        session_id: "s1",
      },
    ])
    const digest = service.digest("lock file", 6)
    // The habit is injected on its own, at the top of the prompt. Serving it
    // here as well pays for the same words twice on every request.
    expect(digest).not.toContain("The lock file is generated.")
    expect(digest).toContain("the lock file is written by the package manager")
    service.close()
  })

  test("a habit is still findable by an agent that asks for it", () => {
    const path = tempPath()
    const service = createService("p1", path)
    service.writeMany([
      {
        title: "Never commit the lock file",
        body: "The lock file is generated.",
        tier: "long",
        kind: "habit",
        tags: ["always"],
        scope: "project",
        session_id: "s1",
      },
    ])
    const hits = service.recall("lock file", { limit: 5 })
    expect(hits.length).toBe(1)
    expect(hits[0].item.kind).toBe("habit")
    service.close()
  })
})
