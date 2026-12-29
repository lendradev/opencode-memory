/**
 * The habits: short instructions that ride along with a task.
 *
 * A habit is not a memory. A memory holds a fact about the world; a habit
 * holds a way of working. The memory is asked for, the habit shows up.
 *
 * Two rules keep it cheap:
 *
 * - **Short.** A habit is one or two lines. It goes into the prompt of every
 *   request, so a habit that takes a paragraph to say costs a paragraph on
 *   every turn.
 * - **Few.** At most three habits ride along. The list is the whole feature.
 *
 * A habit can be built in (this file) or written by the agent as a memory of
 * kind "habit" - a project that always commits a certain way, a repo that
 * always needs a specific check first.
 */

/**
 * The most characters a habit body may have.
 *
 * A habit rides along with every request it applies to, so its cost is paid
 * over and over. The limit keeps the instruction short enough to be read in
 * one breath - and keeps an agent from writing a habit that is really a
 * document.
 */
export const HABIT_BODY_LIMIT = 240

/**
 * The most characters all the habits of one request may take.
 *
 * The habits are the part of the prompt that is always paid for, so they
 * get a budget of their own. Past it, the least fitting habit is dropped.
 */
export const HABIT_TOTAL_LIMIT = 600

/**
 * Cuts a text to a limit, on a word boundary.
 *
 * A habit that is cut mid-word reads as broken, and a broken instruction gets
 * ignored.
 */
export function cut(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean.length <= limit) return clean
  const cut = clean.slice(0, limit)
  const space = cut.lastIndexOf(" ")
  return `${(space > limit * 0.5 ? cut.slice(0, space) : cut).trimEnd()}…`
}

/** One habit. */
export interface Habit {
  /** The name the agent sees. */
  id: string
  /** One line naming the habit. */
  title: string
  /** The instruction itself. One or two lines, never a paragraph. */
  body: string
  /** Always shown, whatever the task is. */
  always?: boolean
  /** Shown when the task is light: short, no file changes, no expensive work. */
  light?: boolean
  /** Shown when the task names one of these words. */
  keywords?: string[]
}

/**
 * The built-in habits.
 *
 * The order is the order they are shown in, so the ones that matter most for
 * any task come first.
 */
export const BUILTIN_HABITS: readonly Habit[] = [
  {
    id: "memory-loop",
    title: "Memory loop",
    body: "Recall before work that was done before and cost something. Write only what was expensive to learn. Close the loop with feedback.",
    always: true,
  },
  {
    id: "light-task",
    title: "Light task",
    body: "Light task: answer and stop. Nothing here is worth a memory - no write, no feedback, no cleanup.",
    light: true,
  },
  {
    id: "git-workflow",
    title: "Git workflow",
    body: "Git: work on a branch, commit with a semantic message, and never push without being asked.",
    keywords: ["git", "commit", "branch", "merge", "push", "pull request"],
  },
  {
    id: "verify-before-done",
    title: "Verify before done",
    body: "Do not report done without a tool result from after the last edit. If it could not be checked, say that it was not checked.",
    keywords: ["fix", "bug", "error", "test", "build", "implement", "refactor", "change"],
  },
]

/**
 * The habits that apply to a task.
 *
 * A habit with keywords applies when the task names one of them, a light
 * habit applies to a light task, and an always habit applies to everything.
 */
export function pickHabits(query: string, options: { light?: boolean; limit?: number } = {}): Habit[] {
  const limit = options.limit ?? 3
  const text = query.toLowerCase()
  const picked: Habit[] = []
  for (const habit of BUILTIN_HABITS) {
    const matches =
      habit.always === true ||
      (habit.light === true && options.light === true) ||
      (habit.keywords ?? []).some((keyword) => text.includes(keyword))
    if (matches) picked.push(habit)
    if (picked.length >= limit) break
  }
  return picked
}

/**
 * Whether a task is light.
 *
 * Light means: short, and asking for an answer rather than a change. A task
 * that names a file, a command or a bug is not light, however short it is.
 */
export function isLightTask(query: string): boolean {
  const text = query.trim()
  if (text.length === 0) return true
  if (text.length > 240) return false
  if (/\b(fix|bug|error|refactor|migrate|implement|install|deploy|delete|remove|rename|commit|build|test)\b/i.test(text)) {
    return false
  }
  return text.split(/\s+/).length <= 14
}

/**
 * Every built-in habit, in the order they are shown.
 */
export function allHabits(): readonly Habit[] {
  return BUILTIN_HABITS
}

/**
 * The habit lines as they go into the prompt.
 *
 * The built-in habits and the written ones are the same shape here: one line
 * each, title and instruction.
 */
export function formatHabits(habits: readonly { title: string; body: string }[]): string {
  if (habits.length === 0) return ""
  const lines: string[] = []
  let used = 0
  for (const habit of habits) {
    const body = cut(habit.body, HABIT_BODY_LIMIT).replace(/\s+/g, " ").trim()
    const line = `- ${habit.title}: ${body}`
    if (used + line.length > HABIT_TOTAL_LIMIT) break
    lines.push(line)
    used += line.length
  }
  return lines.join("\n")
}
