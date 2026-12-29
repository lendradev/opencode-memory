/**
 * Which sessions have already been told where the project stands.
 *
 * The resume block goes into the first request of a session only. After
 * that the agent has the transcript and does not need to be told again.
 *
 * There is no state here on purpose. A set of seen session ids looks like
 * the obvious way to do it, but it has to be bounded, and every eviction
 * policy for it has a way to make an open session look new again - the
 * block then lands in that session twice.
 *
 * The request itself says whether it is the first one: a session that has
 * not been answered yet holds no assistant message. That is a fact about
 * the request, not a fact to be remembered, so it cannot go stale.
 */

/**
 * Whether this request is the first one of its session.
 *
 * A session the agent has not answered yet holds no assistant message.
 *
 * A compaction counts as no answer at all. A compaction replaces the
 * history with a summary, and the agent is left without the context it
 * had - so the block has to be injected again, exactly when the agent
 * needs it most. A compaction message carries the role "assistant", so
 * without this the block would never come back after a compaction.
 */
export function isFirstRequest(messages: readonly { readonly role?: string; readonly content?: unknown }[]): boolean {
  const last = lastAssistantMessage(messages)
  if (!last) return true
  return hasCompactionPart(last.content)
}

/** The last assistant message of a session, if it has one. */
function lastAssistantMessage(
  messages: readonly { readonly role?: string; readonly content?: unknown }[],
): { readonly role?: string; readonly content?: unknown } | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role === "assistant") return message
  }
  return undefined
}

/**
 * Whether a message holds a compaction part.
 *
 * The content is a list of parts, and a part of the type "compaction" is
 * the summary of a compacted history.
 */
function hasCompactionPart(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  return content.some(
    (part) => typeof part === "object" && part !== null && (part as { type?: unknown }).type === "compaction",
  )
}
