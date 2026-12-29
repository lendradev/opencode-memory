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
 * The most habits one request may carry.
 *
 * There is no count for its own sake. The budget of characters is what
 * decides how many fit, and a habit that says the same thing as another
 * one is dropped whatever the count is. The number is only a backstop for
 * the case of a store full of very short habits.
 */
export const HABIT_COUNT_LIMIT = 8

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

/**
 * The tag that makes a written habit apply to every task.
 *
 * A written habit applies when the task names one of its tags. This tag is
 * the exception: it applies always, which is what a project wants for a
 * rule that holds in every task - "never commit the lock file", say.
 */
export const ALWAYS_TAG = "always"

/** One habit. */
export interface Habit {
  /** The name the agent sees. */
  id: string
  /** One line naming the habit. */
  title: string
  /** The instruction itself. One or two lines, never a paragraph. */
  body: string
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
    id: "light-task",
    title: "Light task",
    body: "Answer and stop. Nothing here is worth a memory - no write, no feedback, no cleanup.",
    light: true,
  },
  {
    id: "git-workflow",
    title: "Git workflow",
    body: "Work on a branch, commit with a semantic message, and never push without being asked.",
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
 * habit applies to a light task.
 */
export function pickHabits(query: string, options: { light?: boolean; limit?: number } = {}): Habit[] {
  const limit = options.limit ?? 3
  const text = query.toLowerCase()
  const picked: Habit[] = []
  for (const habit of BUILTIN_HABITS) {
    const matches =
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
 * The words that carry no meaning of their own.
 *
 * They are the same in every habit, so they make two habits look alike when
 * they are not. "rule number 0 about something else entirely" and "rule
 * number 1 about something else entirely" share five words and mean two
 * different things.
 */
/**
 * The words that carry no meaning of their own.
 *
 * They are grammatical glue, and they are in every habit, so they make two
 * different habits look alike when they are not. A word that carries
 * meaning is not here: "never" is what a habit says, and dropping it would
 * make "never commit the lock file" look like "commit the lock file".
 */
const FILLER_WORDS = new Set([
  "and",
  "the",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "when",
  "then",
  "than",
  "not",
  "but",
  "you",
  "your",
  "its",
  "are",
  "was",
  "were",
  "has",
  "have",
  "had",
  "been",
  "being",
  "does",
  "did",
  "can",
  "could",
  "should",
  "would",
  "will",
  "may",
  "might",
  "must",
  "shall",
  "before",
  "after",
  "without",
  "instead",
])

/**
 * The meaningful words of a habit.
 *
 * The filler words are dropped, because they are in every habit and would
 * make two different habits look like the same one.
 */
function meaningfulTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3) continue
    if (FILLER_WORDS.has(raw)) continue
    tokens.add(raw)
  }
  return tokens
}

/**
 * The habit lines as they go into the prompt.
 *
 * The built-in habits and the written ones are the same shape here: one line
 * each, title and instruction.
 *
 * A habit that says the same thing as one that is already there is left
 * out. Two habits that mean the same thing cost twice and teach once.
 */
export function formatHabits(habits: readonly { title: string; body: string }[]): string {
  if (habits.length === 0) return ""
  const lines: string[] = []
  const seen: Set<string>[] = []
  let used = 0
  for (const habit of habits) {
    const body = cut(habit.body, HABIT_BODY_LIMIT).replace(/\s+/g, " ").trim()
    if (body.length === 0) continue
    const tokens = meaningfulTokens(body)
    if (tokens.size === 0) continue
    // Two habits that share most of their meaningful words are the same
    // habit said twice.
    const duplicate = seen.some((other) => {
      let shared = 0
      for (const token of tokens) if (other.has(token)) shared++
      const union = tokens.size + other.size - shared
      return union > 0 && shared / union >= 0.7
    })
    if (duplicate) continue
    const line = `- ${habit.title}: ${body}`
    if (used + line.length > HABIT_TOTAL_LIMIT) break
    if (lines.length >= HABIT_COUNT_LIMIT) break
    lines.push(line)
    seen.push(tokens)
    used += line.length
  }
  return lines.join("\n")
}
