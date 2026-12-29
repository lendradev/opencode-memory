/**
 * The TUI half: the memory counter in the sidebar.
 *
 * The panel answers one question - how much is remembered right now - and it
 * answers it from the same file the server half writes to. It opens the file
 * read-only, so it cannot lock a write and cannot change a memory.
 */
import type { Plugin } from "@opencode/plugin/tui"
import { statSync } from "node:fs"
import { createEffect, createSignal, onCleanup } from "solid-js"
import { openStore } from "./db"
import { memoryPath } from "./paths"
import { countByTier } from "./store"

/** How often the counter is read. The memory changes when the agent writes, not every frame. */
const TICK_MS = 5000

export const memoryTui: Plugin.Definition = {
  id: "opencode-memory",
  async setup(ctx) {
    const [counts, setCounts] = createSignal({ short: 0, long: 0, habits: 0, expired: 0, size: 0 })
    const [projectID, setProjectID] = createSignal<string | undefined>(undefined)

    const refresh = () => {
      const project = projectID()
      if (!project) return
      try {
        const store = openStore(memoryPath(), { readonly: true })
        try {
          const now = Math.floor(Date.now() / 1000)
          const counted = countByTier(store, project, now)
          let size = 0
          try {
            size = statSync(memoryPath()).size
          } catch {
            size = 0
          }
          setCounts({ ...counted, size })
        } finally {
          store.close()
        }
      } catch {
        // The memory file may not exist yet. The panel then shows nothing.
      }
    }

    // The project is the one whose canonical directory is the location the
    // TUI is showing. opencode already hashes the workspace path into the
    // project id, so the counter reads the same scope the server half wrote.
    const resolveProject = () => {
      const directory = ctx.location?.directory
      if (!directory) return undefined
      for (const project of ctx.data.project.list()) {
        if (project.canonical === directory) return project.id
      }
      return undefined
    }

    const sync = () => {
      const project = resolveProject()
      setProjectID(project)
      if (project) refresh()
    }

    const off = ctx.data.on("session.created", sync)
    onCleanup(off)
    const timer = setInterval(sync, TICK_MS)
    onCleanup(() => clearInterval(timer))
    createEffect(() => {
      ctx.location?.directory
      sync()
    })

    ctx.ui.slot({
      append: "sidebar.footer",
      render: () => {
        const project = projectID()
        if (!project) return null
        const value = counts()
        if (value.short === 0 && value.long === 0 && value.habits === 0) return null
        const size = value.size > 1024 * 1024 ? `${(value.size / 1024 / 1024).toFixed(1)}M` : `${Math.round(value.size / 1024)}K`
        // The habits are counted apart from the memories: a habit is a way
        // of working, and a fact is a thing that was learned. Mixing them
        // would make the counter lie about what is remembered.
        const parts = [`${value.long} mem`, `${value.short} note`]
        if (value.habits > 0) parts.push(`${value.habits} habit`)
        return (
          <box flexDirection="column" gap={0}>
            <text fg="gray">{`🧠 ${parts.join(" · ")}${value.size ? ` · ${size}` : ""}`}</text>
          </box>
        )
      },
    })
  },
}

export default memoryTui
