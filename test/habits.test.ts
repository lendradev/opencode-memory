import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BUILTIN_HABITS, cut, formatHabits, HABIT_BODY_LIMIT, HABIT_TOTAL_LIMIT, isLightTask, pickHabits } from "../src/habits"
import { createService } from "../src/service"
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

  test("the memory loop always applies", () => {
    const picked = pickHabits("anything at all")
    expect(picked.map((habit) => habit.id)).toContain("memory-loop")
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

  test("a body longer than the limit is cut on a word boundary", () => {
    const text = cut("one two three four five six seven eight nine ten", 20)
    expect(text.length).toBeLessThanOrEqual(21)
    expect(text.endsWith("…")).toBe(true)
    expect(text).not.toContain("  ")
  })
})

describe("the habit memories", () => {
  test("a written habit rides along with a task that names its tag", () => {
    const path = tempPath()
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
    expect(content).toContain("Memory loop")
    service.close()
  })
})
