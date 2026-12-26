/**
 * Where the memory lives, and which project it belongs to.
 */
import { homedir } from "node:os"
import { join } from "node:path"

/** The project id used for memories that belong to no single project. */
export const GLOBAL_SCOPE = "global"

/**
 * The memory file.
 *
 * One file, under the opencode home, so it survives a plugin reinstall and
 * sits next to the other agent state.
 */
export function memoryPath(): string {
  const base = process.env.OPENCODE_MEMORY_PATH ?? join(homedir(), ".opencode", "memories")
  return join(base, "memory.db")
}

/** The id of the project a session belongs to. */
export function projectScope(project?: { readonly id?: string } | undefined): string {
  const id = project?.id
  if (!id || id === GLOBAL_SCOPE) return GLOBAL_SCOPE
  return id
}
