import { describe, expect, test } from "bun:test"
import { GUIDE_TOPICS, guide } from "../src/guide"
import { MEMORY_INSTRUCTION } from "../src/service"
import { guideTool } from "../src/tools"

describe("the guide", () => {
  test("every topic has its own text", () => {
    const texts = GUIDE_TOPICS.filter((topic) => topic !== "all").map((topic) => guide(topic))
    expect(texts.length).toBeGreaterThan(0)
    expect(new Set(texts).size).toBe(texts.length)
  })

  test("an unknown topic falls back to the workflow", () => {
    expect(guide("no-such-topic")).toBe(guide("workflow"))
    expect(guide(undefined)).toBe(guide("workflow"))
  })

  test("all of it holds every topic", () => {
    const everything = guide("all")
    for (const topic of GUIDE_TOPICS.filter((topic) => topic !== "all")) {
      expect(everything).toContain(guide(topic))
    }
  })

  test("the topic names what the policy is", () => {
    expect(guide("tiers")).toContain("12 hours")
    expect(guide("tiers")).toContain("10 years")
    expect(guide("scope")).toContain("global")
    expect(guide("search")).toContain("bm25")
    expect(guide("feedback")).toContain("dead_end")
    expect(guide("bulk")).toContain("memory_write_bulk")
  })
})

describe("the guide tool", () => {
  test("returns the workflow when no topic is given", async () => {
    const tool = guideTool()
    const result = await tool.execute({})
    expect(String((result as { content: string }).content)).toBe(guide("workflow"))
  })

  test("returns the topic that was asked for", async () => {
    const tool = guideTool()
    const result = await tool.execute({ topic: "feedback" })
    expect(String((result as { content: string }).content)).toBe(guide("feedback"))
  })

  test("an unknown topic falls back to the workflow", async () => {
    const tool = guideTool()
    const result = await tool.execute({ topic: "nonsense" })
    expect(String((result as { content: string }).content)).toBe(guide("workflow"))
  })
})

describe("the memory instruction", () => {
  test("it is short enough to be paid for on every request", () => {
    // The instruction goes into the system prompt of every request, so its
    // cost is paid over and over. Three sentences is the budget.
    expect(MEMORY_INSTRUCTION.length).toBeLessThan(200)
  })

  test("it says the three things that matter", () => {
    expect(MEMORY_INSTRUCTION).toContain("memory store")
    expect(MEMORY_INSTRUCTION).toContain("before")
    expect(MEMORY_INSTRUCTION).toContain("report")
  })
})
