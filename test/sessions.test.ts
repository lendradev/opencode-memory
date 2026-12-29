import { describe, expect, test } from "bun:test"
import { isFirstRequest } from "../src/sessions"

describe("the first request of a session", () => {
  test("a session with no assistant message is a first request", () => {
    expect(isFirstRequest([])).toBe(true)
    expect(isFirstRequest([{ role: "user" }])).toBe(true)
    expect(isFirstRequest([{ role: "user" }, { role: "system" }])).toBe(true)
  })

  test("a session the agent has answered is not a first request", () => {
    expect(isFirstRequest([{ role: "user" }, { role: "assistant" }])).toBe(false)
    expect(isFirstRequest([{ role: "assistant" }])).toBe(false)
  })

  test("the answer does not depend on anything remembered", () => {
    // There is no set of seen sessions, so there is nothing to go stale and
    // nothing that can be evicted wrongly.
    const request = [{ role: "user" }, { role: "assistant" }]
    expect(isFirstRequest(request)).toBe(false)
    expect(isFirstRequest(request)).toBe(false)
  })

  test("a tool message is not an answer", () => {
    // The agent is still waiting for its answer, so the session has not
    // started yet.
    expect(isFirstRequest([{ role: "user" }, { role: "tool" }])).toBe(true)
  })

  test("a compaction is not an answer, so the block comes back", () => {
    // This is the case that matters: a compaction replaces the history with
    // a summary and the agent is left without what it knew. The block has
    // to be injected again, or the agent works blind after a compaction.
    const compacted = [
      { role: "user" },
      { role: "assistant", content: [{ type: "compaction", provider: "anthropic", encrypted: "..." }] },
    ]
    expect(isFirstRequest(compacted)).toBe(true)
  })

  test("a compaction among other messages is not an answer", () => {
    const messages = [
      { role: "user" },
      { role: "assistant", content: [{ type: "text", text: "an answer" }] },
      { role: "user" },
      { role: "assistant", content: [{ type: "compaction", provider: "anthropic", encrypted: "..." }] },
    ]
    expect(isFirstRequest(messages)).toBe(true)
  })

  test("a real answer still ends the first request", () => {
    const messages = [
      { role: "user" },
      { role: "assistant", content: [{ type: "text", text: "an answer" }] },
    ]
    expect(isFirstRequest(messages)).toBe(false)
  })

  test("an assistant message with no content is an answer", () => {
    // An assistant message with no parts is not a compaction, so it counts.
    expect(isFirstRequest([{ role: "user" }, { role: "assistant" }])).toBe(false)
  })
})
