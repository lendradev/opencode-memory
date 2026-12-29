/**
 * The server half: the tools, and the memory that goes into the prompt.
 *
 * opencode calls the `context` hook every time it builds a request for the
 * model. That is the one place where the memory can be added without the
 * agent having to ask for it: the agent already asked, in the tool call two
 * turns ago, and it should not have to ask again.
 */
import { SystemPart } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin"
import { formatHabits } from "./habits"
import { memoryPath, projectScope } from "./paths"
import { createService, MEMORY_INSTRUCTION, type Service } from "./service"
import {
  forgetTool,
  forgetBulkTool,
  guideTool,
  habitTool,
  recallTool,
  writeTool,
  writeBulkTool,
  feedbackTool,
  feedbackBulkTool,
} from "./tools"

/** How many memories go into the prompt. */
const DIGEST_LIMIT = 6

export const memoryPlugin: Plugin.Plugin = {
  id: "opencode-memory",
  async setup(ctx) {
    const service = createService(projectScope(ctx.location.project), memoryPath())
    await ctx.tool.transform((editor) => {
      editor.add(guideTool() as never)
      editor.add(habitTool(service) as never)
      editor.add(writeTool(service) as never)
      editor.add(writeBulkTool(service) as never)
      editor.add(recallTool(service) as never)
      editor.add(forgetTool(service) as never)
      editor.add(forgetBulkTool(service) as never)
      editor.add(feedbackTool(service) as never)
      editor.add(feedbackBulkTool(service) as never)
    })
    await ctx.session.hook("context", async (request) => {
      const query = lastUserText(request.messages)
      if (!query) return
      const parts: string[] = []
      // The habits go first: they are short, and they say how to work before
      // the memory says what is known.
      const habits = formatHabits(service.habits(query))
      if (habits) parts.push(`## Habits\n\n${habits}`)
      // The memory block always carries the instruction, even when the store
      // is empty: an agent that never sees the store never looks in it.
      const digest = service.digest(query, DIGEST_LIMIT)
      const memory = digest ? `${MEMORY_INSTRUCTION}\n\n${digest}` : MEMORY_INSTRUCTION
      parts.push(`## Memory\n\n${memory}`)
      request.system.push(SystemPart.make(parts.join("\n\n")))
    })
    return () => {
      service.close()
    }
  },
}

export default memoryPlugin

/**
 * The text of the last user message.
 *
 * The memory that matters is the memory about what is being asked now, so
 * the query is the user's own words.
 */
export function lastUserText(messages: readonly { role?: string; content?: unknown }[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role !== "user") continue
    return textOf(message.content)
  }
  return ""
}

/** The text of a message content, which is a list of parts. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part)
      continue
    }
    if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string") {
      parts.push((part as { text: string }).text)
    }
  }
  return parts.join(" ").trim()
}

export type { Service }
