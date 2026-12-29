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
import { isFirstRequest } from "./sessions"
import {
  forgetTool,
  forgetBulkTool,
  guideTool,
  habitTool,
  recallTool,
  writeTool,
  writeBulkTool,
  updateTool,
  statsTool,
  exportTool,
  importTool,
  auditTool,
  feedbackTool,
  feedbackBulkTool,
} from "./tools"

/** How many memories go into the prompt. */
const DIGEST_LIMIT = 6
/** How many memories a fresh session is told about. */
const RESUME_LIMIT = 6

export const memoryPlugin: Plugin.Plugin = {
  id: "opencode-memory",
  async setup(ctx) {
    const service = createService(projectScope(ctx.location.project), memoryPath())
    // The name of the project, so a fresh session knows which project it is
    // in and not just an id it cannot place.
    const projectName = projectNameOf(ctx.location)
    await ctx.tool.transform((editor) => {
      editor.add(guideTool() as never)
      editor.add(habitTool(service) as never)
      editor.add(writeTool(service) as never)
      editor.add(writeBulkTool(service) as never)
      editor.add(recallTool(service) as never)
      editor.add(updateTool(service) as never)
      editor.add(statsTool(service) as never)
      editor.add(exportTool(service) as never)
      editor.add(importTool(service) as never)
      editor.add(auditTool(service) as never)
      editor.add(forgetTool(service) as never)
      editor.add(forgetBulkTool(service) as never)
      editor.add(feedbackTool(service) as never)
      editor.add(feedbackBulkTool(service) as never)
    })
    await ctx.session.hook("context", async (request) => {
      const query = lastUserText(request.messages)
      const parts: string[] = []
      // The habits go first: they are short, and they say how to work before
      // the memory says what is known.
      //
      // The habits and the memory instruction go in even when there is no
      // user text to search with. A request without one is rare - a
      // compaction can leave the session without one - and it is exactly
      // when the agent needs to be told what it knows.
      const habits = formatHabits(service.habits(query))
      if (habits) parts.push(`## Habits\n\n${habits}`)
      // The memory block always carries the instruction, even when the store
      // is empty: an agent that never sees the store never looks in it.
      const { text: digest, hits } = service.digestWithHits(query, DIGEST_LIMIT)
      const memory = digest ? `${MEMORY_INSTRUCTION}\n\n${digest}` : MEMORY_INSTRUCTION
      parts.push(`## Memory\n\n${memory}`)
      // A fresh session starts blind. It knows the project and nothing about
      // what the last session left open, so the first request of a session
      // carries that: the project, and the open work. Later requests of the
      // same session do not, because by then the agent has the transcript.
      //
      // A compaction counts as a fresh start: the history it replaced is
      // gone, so the agent has to be told again what the project is.
      if (isFirstRequest(request.messages)) {
        // The memories the digest already served are left out of the resume
        // block: the same memory twice is the same token cost twice.
        const resume = service.resume(projectName, RESUME_LIMIT, hits.map((hit) => hit.item.id))
        if (resume) parts.push(`## Where this project stands\n\n${resume}`)
      }
      request.system.push(SystemPart.make(parts.join("\n\n")))
    })
    return () => {
      service.close()
    }
  },
}

export default memoryPlugin

/**
 * The name of the project, from the directory it lives in.
 *
 * The project id is a hash, and a hash cannot be placed. The name of the
 * folder can: "opencode-memory" tells a fresh session what it is looking at,
 * where the id tells it nothing.
 */
export function projectNameOf(location: { readonly directory?: string } | undefined): string {
  const directory = location?.directory
  if (!directory) return "unknown"
  const name = directory.split("/").filter(Boolean).pop()
  return name ?? "unknown"
}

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
