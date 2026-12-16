// Pure helpers and the shape of a session's status file. No `$` here, so the
// tests can run them directly.

export type SessionState = 'running' | 'waiting' | 'background' | 'idle' | 'ended'

export type ToolRec = {
  id: string
  tool: string
  summary: string
  agentId?: string
  since: number
}

export type AgentRec = {
  key: string
  agentId?: string
  type: string
  description: string
  status: 'running' | 'idle' | 'done' | 'failed'
  since: number
  endedAt?: number
  lastTool?: string
}

export type BoardEvent = {
  t: number
  kind: 'session' | 'prompt' | 'skill' | 'agent' | 'tool' | 'error' | 'turn' | 'waiting' | 'message'
  text: string
  agent?: string
}

// A message between this session and another Claude session. `peer` is the
// other session's name as ListAgents shows it: the sender's `from-name` for one
// received, the SendMessage recipient for one sent. A session never learns its
// own name, so the page pairs a sent message with its receipt in the other
// session's file to learn which session a name belongs to.
export type MessageRec = {
  t: number
  dir: 'in' | 'out'
  peer: string
  // The other session's address (`uds:…`, `bridge:…`): the sender's `from` on
  // one received, the recipient on a reply sent to such an address.
  address?: string
  text: string
  // The subagent that sent it; the message still goes out under the session's address.
  agent?: string
}

export type PrRec = {
  url: string
  repo: string
  number: number
  host: 'github' | 'ado'
  at: number
  // When the session's own `az repos pr` or `gh pr` call first showed it
  // approved or merged (`prStatusesOf`); gone once a later call shows it isn't.
  approved?: number
  merged?: number
}

export type Waiting = {
  kind: 'question' | 'plan'
  detail: string
  tool?: string
  since: number
}

// The file each session writes to <board>/sessions/<sessionId>.json.
export type Board = {
  v: 1
  sessionId: string
  interactive: boolean
  cwd: string
  project: string
  repo: { name: string | null; root: string; remote: string | null } | null
  branch: string | null
  // The session's title, which Claude Code also puts on the terminal tab.
  tabTitle?: string | null
  model: string | null
  startedAt: number
  updatedAt: number
  state: SessionState
  stateSince: number
  endReason?: string
  waiting: Waiting | null
  prompt: string | null
  promptAt: number | null
  skill: { name: string; args: string; at: number } | null
  activeSkill: string | null
  workItem: string | null
  prs: PrRec[]
  turns: number
  tools: ToolRec[]
  agents: AgentRec[]
  events: BoardEvent[]
  context: { percent: number | null; tokens: number | null; window: number } | null
  costUsd: number | null
  // costUsd as it stood when this local day began for the session, so the page
  // can count what the session spent today. Set by costDayOf.
  costDay?: CostDay | null
  // When the main thread last sent a request that used the prompt cache, and
  // the cache's TTL as the transcript's last cache write shows it (null: not known yet).
  cache?: { at: number; ttl: CacheTtl | null } | null
  // The session's claude.exe and what it started, sampled once a minute (Windows only).
  memory?: SessionMemory | null
  // The whole PC's RAM and commit charge, sampled with `memory`. Every session
  // reports it; the page and the queue use the newest.
  machine?: MachineMemory | null
  // Jobs that will wake this session: CronCreate, /loop and ScheduleWakeup.
  crons?: CronRec[]
  // Background shells and monitors that haven't reported back yet.
  shells?: ShellRec[]
  // Messages to and from other Claude sessions, oldest first.
  messages?: MessageRec[]
  // Set through the board_status tool: the task the session was started with is
  // finished. A queue in server/serve.py frees the session's slot on it.
  done?: { at: number; note: string } | null
  // A plan of work items this session shows on the board, set through board_plan.
  plan?: Plan | null
  // Where a skill says it is, set through board_status. The tile shows it in
  // place of the phase inferred from subagents. Cleared by done, a new slash
  // command and /clear.
  progress?: Progress | null
  // When the main thread's model last streamed: each chunk of a model request
  // (turn.step) moves it on, and the heartbeat writes it. The page counts it as
  // activity, so a long streamed answer doesn't look like a hung session.
  lastStepAt?: number | null
  // When a main-thread tool last ended, Read and Grep included. Kept so a page
  // that loads later can tell how long the session has been quiet. A fresh
  // board has it as null, which tells the page its hooks write it.
  lastToolEnd?: number | null
}

// A session's cost at the start of a local day: `day` is YYYY-MM-DD in this
// PC's time zone, `usd` the running total costUsd then.
export type CostDay = { day: string; usd: number }

export function localDay(t: number): string {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// The day baseline after a cost refresh. `before` is costUsd as the last refresh
// left it, `usd` the new value. On a new day the baseline is where the session
// stood at its last refresh, at most 30 s before midnight. A session with no
// baseline yet starts from 0 if it started today (a fresh session), otherwise
// (a file from before costDay existed) from now. A total that went down was
// reset: on the same day the baseline goes below 0 by what was already spent
// today, so that spend still counts; on a new day it counts from 0.
export function costDayOf(prev: CostDay | null | undefined, before: number | null, usd: number | null, startedAt: number, now: number): CostDay | null {
  if (usd === null) return prev ?? null
  const day = localDay(now)
  const reset = before !== null && usd < before
  if (prev && prev.day === day) {
    if (reset) return { day, usd: prev.usd - before }
    return usd < prev.usd ? { day, usd: 0 } : prev
  }
  if (!prev) return { day, usd: localDay(startedAt) === day ? 0 : usd }
  return { day, usd: reset ? 0 : Math.min(before ?? usd, usd) }
}

// Notes that the model streamed at `t`. A subagent's steps don't count: a
// background agent streaming says nothing about whether the main loop hangs.
export function stepSeen(b: Board, agentId: string | undefined, t: number): void {
  if (agentId || t <= (b.lastStepAt ?? 0)) return
  b.lastStepAt = t
}

// Notes that a tool ended at `t`. Like stepSeen, only the main thread's count:
// a background agent's tools ending say nothing about whether the main loop hangs.
export function toolEndSeen(b: Board, agentId: string | undefined, t: number): void {
  if (agentId || t <= (b.lastToolEnd ?? 0)) return
  b.lastToolEnd = t
}

// Forwards a model stream, calling `seen` as each chunk arrives. Values sent
// in and errors thrown in reach the source, and closing early closes it, but
// unlike yield* the source's return value on an early close is dropped, and a
// thenable chunk would be awaited (model chunks are plain objects). A failing
// `seen` never stops the stream.
export async function* streamed<T, R>(source: AsyncGenerator<T, R, unknown>, seen: () => void): AsyncGenerator<T, R, unknown> {
  let finished = false
  try {
    let r = await source.next()
    while (!r.done) {
      try {
        seen()
      } catch {}
      let sent: unknown
      try {
        sent = yield r.value
      } catch (err) {
        r = await source.throw(err)
        continue
      }
      r = await source.next(sent)
    }
    finished = true
    return r.value
  } finally {
    if (!finished) await source.return(undefined as R)
  }
}

// What a board_status call reported, cleaned by progressOf. Each report
// replaces the last one whole.
export type Progress = { at: number; phase: string; step: number | null; of: number | null; workItem: string | null }

// A background task the session will hear from: a Bash or PowerShell call run
// in the background, or a Monitor. `until` is when the board stops waiting for
// its notification, which can arrive inside a running turn, where no hook sees it.
// `agentId` is the subagent that started it: its notification goes to that
// subagent and never reaches a hook, so the shell goes when the subagent ends.
export type ShellRec = { id: string; toolUseId: string; summary: string; since: number; until: number; agentId?: string }

// A scheduled job. `cron` is '' for a ScheduleWakeup, which fires once at `nextAt`.
export type CronRec = {
  id: string
  cron: string
  human: string
  prompt: string
  recurring: boolean
  createdAt: number
  // When it fires next (null: the expression never matches again).
  nextAt: number | null
  // The scheduler's per-job offset from the cron match, kept for later firings.
  offsetMs: number
  firedAt?: number
}

export type CacheTtl = '5m' | '1h'

// A process under the session, as the memory probe reports it. Sizes in MB:
// `mb` is private memory, `wsMb` the working set (what is in physical RAM).
export type ProcRec = { pid: number; ppid: number; name: string; cmd: string; mb: number; wsMb: number }
export type ProbeResult = { root: number; procs: ProcRec[] }

// One direct child of the session's claude.exe with everything under it, such as
// an MCP server's npx wrapper and the node process it runs.
export type ChildMem = { label: string; mb: number; procs: number }

export type SessionMemory = {
  pid: number
  at: number
  mb: number
  wsMb: number
  childMb: number
  children: ChildMem[]
  // [time, mb] of the claude.exe process, oldest first.
  history: [number, number][]
}

// Sizes in MB. Commit charge is what processes have been promised, in RAM or the
// page file; when it reaches the limit, allocations fail.
export type MachineMemory = { at: number; ramMb: number; ramTotalMb: number; commitMb: number; commitLimitMb: number }

export const MEMORY_HISTORY = 120 // two hours at one sample a minute

export const MAX_EVENTS = 80
export const MAX_AGENTS = 30
export const MAX_PRS = 6
export const MAX_MESSAGES = 60

// Tools too frequent to be worth a line in the timeline. They still show as
// the session's current activity while they run. SendMessage gets its own
// `message` line from `session.send`, which knows whether it was delivered.
export const QUIET_TOOLS = new Set(['Read', 'Grep', 'Glob', 'ToolSearch', 'LS', 'SubagentHandback', 'SendMessage'])

export function clip(text: string, max = 240): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}

// A prompt for the status file: cut to max, but with its line breaks, so a
// pasted table or log keeps its rows. clip() flattens everything else.
export function clipLines(text: string, max: number): string {
  const t = text.replace(/\r\n?/g, '\n').trim()
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

// Text pasted into a prompt arrives as <pasted_content id="…">…</pasted_content id="…">,
// which the terminal shows as the paste itself. A prompt clipped by clipLines
// ends in "…", maybe inside a paste or a tag.
// dashboard/index.html keeps a copy of promptParts and promptLine in step by hand.
export type PromptPart = { text: string } | { paste: string; cut: boolean }
const PASTE_OPEN = /<pasted_content id="([^"<>]*)">/
const TAG_STARTS = ['<pasted_content', '</pasted_content']

export function promptParts(text: string): PromptPart[] {
  let rest = text
  const clipped = rest.endsWith('…')
  if (clipped) {
    rest = rest.slice(0, -1)
    // A tag the clip cut in two: from "<pasted" or "</pasted" on.
    const i = rest.lastIndexOf('<')
    const head = i < 0 || rest.includes('>', i) ? '' : (rest.slice(i).match(/^<\/?\w*/)?.[0] ?? '')
    if (head.replace('/', '').length >= 7 && TAG_STARTS.some((t) => t.startsWith(head))) rest = rest.slice(0, i)
  }
  const parts: PromptPart[] = []
  let typed = ''
  for (let o = PASTE_OPEN.exec(rest); o; o = PASTE_OPEN.exec(rest)) {
    const after = rest.slice(o.index + o[0].length)
    const id = (o[1] ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // Its own id closes a paste; a bare closing tag only when none with the id follows.
    const c = new RegExp(`</pasted_content id="${id}">`).exec(after) ?? /<\/pasted_content>/.exec(after)
    // Unclosed: cut by the clip if the paste starts on a new line and is the
    // prompt's last; otherwise someone typed the markup, which stays text.
    if (!c && !(clipped && (after === '' || /^[ \t]*\n/.test(after)) && !PASTE_OPEN.test(after))) {
      typed += rest.slice(0, o.index + o[0].length)
      rest = after
      continue
    }
    parts.push({ text: typed + rest.slice(0, o.index) })
    typed = ''
    // Blank lines around a paste go; a first line's indent stays.
    parts.push({ paste: (c ? after.slice(0, c.index) : after).replace(/^\s*\n|\n\s*$/g, ''), cut: !c })
    rest = c ? after.slice(c.index + c[0].length) : ''
  }
  parts.push({ text: typed + rest })
  const out = parts
    .map((p): PromptPart => ('paste' in p ? p : { text: p.text.trim() }))
    .filter((p) => 'paste' in p || p.text)
  const last = out[out.length - 1]
  if (clipped && last && 'text' in last) last.text += '…'
  return out
}

export function pasteLabel(p: { paste: string; cut: boolean }): string {
  const n = p.paste.trim() ? p.paste.split('\n').length : 0
  return `pasted${n ? ` · ${n} line${n === 1 ? '' : 's'}` : ''}${p.cut ? ', cut short' : ''}`
}

// A prompt on one line: each paste becomes a short mark.
export function promptLine(text: string): string {
  return promptParts(text).map((p) => ('paste' in p ? `[${pasteLabel(p)}]` : p.text.replace(/\s+/g, ' '))).join(' ')
}

export function basename(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || path
}

export function toolLabel(tool: string): string {
  const mcp = tool.match(/^mcp__(.+?)__(.+)$/)
  return mcp ? `${(mcp[1] ?? '').replace(/^claude_ai_/, '')} · ${mcp[2]}` : tool
}

// Credentials in a command or URL, masked before the board stores any of it:
// the status file sits on disk and the page shows it. Masking comes before
// clipping, so a token cut off at the edge is masked too.
const SECRETS: [RegExp, string][] = [
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, '$1 •••'],
  [/(Authorization:\s*)(?!(?:Bearer|Basic)\b)((?:token|Token|PAT)\s+)?[^\s'"]{8,}/gi, '$1$2•••'],
  [/((?:^|\s)(?:-u|--user)[=\s]+["']?[^\s:'"]*:)[^\s'"@]+/g, '$1•••'],
  [/(\b[a-z][\w+.-]*:\/\/[^\s:/@'"]*:)[^\s@/'"]+@/gi, '$1•••@'],
  [/([?&](?:access_token|token|api[-_]?key|key|sig|password|pat|secret)=)[^&\s'"#]+/gi, '$1•••'],
  [/\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PAT|API_KEY|APIKEY)[A-Z0-9_]*\s*=\s*["']?)[^\s'"]{6,}/g, '$1•••'],
]

export function maskSecrets(text: string): string {
  return SECRETS.reduce((t, [re, to]) => t.replace(re, to), text)
}

// One short line saying what a tool call is doing.
export function summarize(tool: string, input: Record<string, unknown>): string {
  const s = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '')
  switch (tool) {
    case 'Bash':
    case 'PowerShell':
      return clip(maskSecrets(s('command')), 120)
    case 'Read':
    case 'Write':
    case 'Edit':
      return basename(s('file_path'))
    case 'NotebookEdit':
      return basename(s('notebook_path'))
    case 'Grep':
    case 'Glob':
      return clip(s('pattern'), 80)
    case 'Agent':
      return clip(`${s('subagent_type') || 'general-purpose'}: ${s('description')}`, 120)
    case 'Skill':
      return clip(`${s('skill')} ${s('args')}`, 120)
    case 'WebFetch':
      return clip(maskSecrets(s('url')), 120)
    case 'WebSearch':
      return clip(s('query'), 120)
    case 'SendMessage':
      return clip(`→ ${s('to')}: ${s('summary') || s('message')}`, 120)
    case 'AskUserQuestion': {
      const questions = input.questions as { question?: string }[] | undefined
      return clip(questions?.[0]?.question ?? '', 160)
    }
    default:
      return clip(maskSecrets(s('description') || s('command') || s('query') || s('url')), 120)
  }
}

// "/deliver-story 1234" -> { name, args }. A slash command reaches the
// turn as markup: <command-name>/x</command-name> ... <command-args>y</command-args>.
// The args come back whole, so a work item at the end of a long prompt is still
// read; whoever stores or shows them clips them.
export function slashCommand(text: string): { name: string; args: string } | null {
  const tagged = text.match(/<command-name>\/?([^<]+)<\/command-name>/)
  if (tagged?.[1]) {
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1] ?? ''
    return { name: tagged[1].trim(), args }
  }
  const tag = text.match(/^\s*<command-message>([^<]+)<\/command-message>/)
  if (tag?.[1]) return { name: tag[1].trim(), args: '' }
  const m = text.trim().match(/^\/([\w:.-]+)(?:\s+([\s\S]*))?$/)
  return m?.[1] ? { name: m[1], args: m[2] ?? '' } : null
}

// Built-in commands that tend to the session rather than start a task. They
// neither replace the recorded skill nor clear its progress report. /clear is
// not one: it ends the task, and the board is made fresh after it, nor is
// /rewind, which changes it. Names a user skill could well have (status,
// export, usage, …) are left out, so such a skill still counts as a new task.
const HOUSEKEEPING_COMMANDS = new Set([
  'reload-plugins', 'rename', 'model', 'fast', 'effort', 'config', 'compact', 'memory', 'permissions',
  'allowed-tools', 'hooks', 'mcp', 'plugin', 'plugins', 'agents', 'skills', 'theme', 'output-style',
  'statusline', 'keybindings', 'vim', 'ide', 'doctor', 'login', 'logout', 'add-dir', 'release-notes',
  'privacy-settings', 'terminal-setup', 'btw', 'exit',
])

export function housekeepingCommand(name: string): boolean {
  return HOUSEKEEPING_COMMANDS.has(name.trim().replace(/^\//, '').toLowerCase())
}

// ---- Messages between sessions ---------------------------------------------

const MESSAGE_TEXT = 240
const MESSAGE_DEDUPE_MS = 10 * 60_000

// What another session's message arrives as, in a turn's text or a
// `session.receive` delivery:
// <cross-session-message from="uds:…" from-name="x-57" from-mode="…">body</cross-session-message>
// Attributes in any order; the body runs to the closing tag, or to the end.
export function crossSessionMessage(text: string): { fromName: string; address: string; body: string } | null {
  const open = text.match(/^\s*<cross-session-message\b([^>]*)>/)
  if (!open) return null
  const attrs = new Map([...(open[1] ?? '').matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1] ?? '', m[2] ?? '']))
  const rest = text.slice(open[0].length)
  const end = rest.indexOf('</cross-session-message>')
  const body = (end >= 0 ? rest.slice(0, end) : rest).trim()
  const address = attrs.get('from') ?? ''
  const fromName = attrs.get('from-name') || address
  return fromName ? { fromName, address, body } : null
}

// The harness's own notices about another session: "[Cross-session idle
// notice] "x-57", which you asked …" and delivery notices. Not a person's prompt.
export function peerNotice(text: string): { kind: string; peer: string } | null {
  const m = text.match(/^\s*\[Cross-session (\w+) notice\]\s*(?:"([^"]+)")?/)
  return m ? { kind: m[1] ?? 'notice', peer: m[2] ?? '' } : null
}

export const isSessionAddress = (to: string) => /^(uds|bridge):/i.test(to.trim())

// Whom a `session.send` went to, as a cross-session recipient, or null for a
// message inside this session: "main" from a background subagent, a subagent by
// its id, a teammate by its `name@team` address.
export function sendTarget(board: Board, to: string): { peer: string; address?: string } | null {
  const target = to.trim()
  if (!target || target === 'main' || target.includes('@')) return null
  if (board.agents.some((a) => a.agentId === target || a.key === target)) return null
  if (!isSessionAddress(target)) return { peer: target }
  // A reply to a `from` address: name it after the session that wrote from there.
  const known = [...(board.messages ?? [])].reverse().find((m) => m.address === target && m.dir === 'in')
  return { peer: known?.peer ?? target, address: target }
}

// Adds a message unless the same one is already there: a delivery can reach
// both `session.receive` and, when it starts a turn, `turn.start`. Returns
// whether it was added.
export function addMessage(board: Board, rec: MessageRec): boolean {
  const text = clip(rec.text, MESSAGE_TEXT)
  const list = (board.messages ??= [])
  const same = list.some((m) => m.dir === rec.dir && m.peer === rec.peer && m.text === text && Math.abs(m.t - rec.t) < MESSAGE_DEDUPE_MS)
  if (same) return false
  list.push({ ...rec, text })
  if (list.length > MAX_MESSAGES) list.splice(0, list.length - MAX_MESSAGES)
  return true
}

// The work item a skill's args name. Only a skill that takes a work item
// reads a bare number or an issue URL as one: a delivery or an orchestration,
// by name ("deliver", "deliver-story", "gh-issue-delivery",
// "work-item-delivery", "orchestrate-delivery", with or without a plugin
// prefix). "#1234" names a work item for any skill but one that takes a PR,
// so neither "/code-review high 1234" nor "/code-review #1234" gives one.
// /loop and /schedule give the work item of the command they run when one
// opens their args ("5m /work-item-delivery 25229"), else a "#1234" in them.
// Those three lists of names are the defaults; skills.json in the board
// folder can replace any of them (skillRulesOf).
export type SkillRules = { workItem: RegExp[]; pr: RegExp[]; wrapper: RegExp[] }

export const DEFAULT_SKILL_RULES: SkillRules = {
  workItem: [/(?:^|[-:])(?:deliver(?:y|-story)?|orchestrate(?:-delivery)?)$/i],
  pr: [/(?:^|[-:])(?:review|ultrareview|pr|simplify)$/i],
  wrapper: [/(?:^|:)(?:loop|schedule)$/i],
}

// skills.json: { "workItem": [...], "pr": [...], "wrapper": [...] }, each an
// optional list of case-insensitive regular expressions tried on the skill's
// name (plugin prefix included). A list given replaces that list's default,
// so it can drop a name the default matches; [] matches nothing. A key left
// out, or not a list of strings, keeps its default. A bad regex skips that
// entry only, so a list where none compile matches nothing, as [] does: a
// typo never brings back a name the list was written to drop.
// Each thing it can't use (a file that isn't an object, an unknown key, a
// value that isn't a list of strings, a pattern that doesn't compile) goes
// into ignored, worded to say what that leaves, so the board can show it.
export function skillRulesOf(json: unknown, ignored: string[] = []): SkillRules {
  const rules = { ...DEFAULT_SKILL_RULES }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    ignored.push('not a JSON object, so every default applies')
    return rules
  }
  const keys = ['workItem', 'pr', 'wrapper'] as const
  for (const key of Object.keys(json))
    if (!(keys as readonly string[]).includes(key)) ignored.push(`unknown key ${clip(JSON.stringify(key), 42)} ignored`)
  for (const key of keys) {
    if (!(key in json)) continue
    const list = (json as Record<string, unknown>)[key]
    if (!Array.isArray(list) || !list.every((p) => typeof p === 'string')) {
      ignored.push(`"${key}" is not a list of strings, so its default applies`)
      continue
    }
    const own: RegExp[] = []
    for (const p of list as string[]) {
      try {
        own.push(new RegExp(p, 'i'))
      } catch {
        ignored.push(`"${key}" pattern ${clip(JSON.stringify(p), 42)} doesn't compile, skipped`)
      }
    }
    rules[key] = own
  }
  return rules
}

const matchesAny = (list: RegExp[], name: string) => list.some((r) => r.test(name))

export function skillTakesWorkItem(name: string, rules: SkillRules = DEFAULT_SKILL_RULES): boolean {
  return matchesAny(rules.workItem, name)
}

export function skillWorkItem(name: string, args: string, rules: SkillRules = DEFAULT_SKILL_RULES, depth = 0): string | null {
  if (skillTakesWorkItem(name, rules)) return workItemOf(args, true)
  if (matchesAny(rules.pr, name)) return null
  const inner = depth < 2 && matchesAny(rules.wrapper, name) ? args.match(/^\s*(?:\S+\s+)?\/([\w:.-]+)(?:\s+([\s\S]*))?$/) : null
  if (inner?.[1]) return skillWorkItem(inner[1], inner[2] ?? '', rules, depth + 1)
  return workItemOf(args, false)
}

// A work item id: "#1234" anywhere, or in skill args a GitHub issue URL (its
// number, without the repo, as plan items name it) or a bare 4–7 digit number.
// /deliver from orchestrate-delivery names its issue by URL, and GitHub issue
// numbers are often too short for the other two forms.
// A number that is part of a date ("2026-10-31", "10/2026", "#2026-10") or of
// a word ("orch-2024") is none of these. A bare number from 1900 to 2099 is
// taken for a year unless it opens the args ("/deliver 2045"). "#2026" on its
// own still counts: it names an item. An Azure DevOps work item URL in skill
// args gives its id, like a GitHub issue URL.
// A "#" in a URL or glued to a word ("page#2345", "WI#2345", "page-#2345")
// is no item, but Azure Boards' "AB#1234", which links commits and PRs to
// work items, and a GitHub "owner/repo#1234" are. A path like "docs/spec#12"
// can't be told from owner/repo, so it counts too.
// What may come right before a "#": nothing, or a character that can't be in
// a word, path or URL, then "AB" or a GitHub owner (no dots) and repo.
const HASH_PREFIX = /^(?:[\s\S]*[^\w/.:-])?(?:[Aa][Bb]|[\w-]+\/[\w.-]+)?$/

// Whether the "#" at index starts a reference: the run of non-space text
// before it, looked at no further back than 200 characters so a long prompt
// stays cheap, is no URL and fits HASH_PREFIX.
function hashRef(text: string, index: number): boolean {
  const token = text.slice(Math.max(0, index - 200), index).split(/\s/).pop() ?? ''
  return !token.includes('://') && HASH_PREFIX.test(token)
}

// A card or phone number gives no item, though a group of it looks like one.
// Looked at are three or more groups in a row of at most four digits, joined
// by up to three of "-" or spaces, where a date ("2026-10-31") ends the row.
// They are a number with a "-" among them ("1234-5678-9012", "08-1234 5678"),
// when they open with a shorter group and end with one of four ("555 123
// 4567", "+46 8 1234 5678"), or as four groups of four ("1234 5678 9012
// 3456"). An item beside one still counts ("1234 5678 9012 3456 25229"), and
// so do pairs and lists of items ("25229-25231", "30395-30396-30397",
// "4512 4513 4514", "4512 2 3"), but four 4-digit items in a row read as a
// card, and three joined by "-" as a phone number.
// Gives where each group of such a number starts.
function phoneGroups(text: string): Set<number> {
  const found = new Set<number>()
  for (const m of text.matchAll(/(?<![\w/.-])\d+(?:[- \t\u00a0]{1,3}\d+)+/g)) {
    const groups: { at: number; len: number; date: boolean }[] = []
    for (const token of m[0].matchAll(/[^ \t\u00a0]+/g)) {
      const date = DATE.test(token[0])
      for (const g of token[0].matchAll(/\d+/g))
        groups.push({ at: m.index + token.index + g.index, len: g[0].length, date })
    }
    let from = 0
    for (let i = 0; i <= groups.length; i++) {
      const group = groups[i]
      if (group && group.len <= 4 && !group.date) continue
      const row = groups.slice(from, i)
      const head = row[0]
      const tail = row[row.length - 1]
      if (head && tail && row.length >= 3) {
        const dashed = text.slice(head.at, tail.at + tail.len).includes('-')
        const phone = head.len < 4 && tail.len === 4
        const card = row.length === 4 && row.every((g) => g.len === 4)
        if (dashed || phone || card) for (const g of row) found.add(g.at)
      }
      from = i + 1
    }
  }
  return found
}

const DATE = /^(?:(?:19|20)\d\d(?:[-/.]\d{1,2}){1,2}|(?:\d{1,2}[-/.]){1,2}(?:19|20)\d\d)$/

export function workItemOf(text: string, allowBare: boolean): string | null {
  const url = allowBare
    ? text.match(/https:\/\/(?:github\.com\/[\w.-]+\/[\w.-]+\/issues|\S+\/_workitems\/edit)\/(\d{1,7})\b/i)
    : null
  if (url?.[1]) return url[1]
  const phone = phoneGroups(text)
  for (const m of text.matchAll(/#(\d{3,7}(?:[-/.]\d+)*)(?!\w)/g)) {
    const run = m[1] ?? ''
    const parts = run.split(/[-/.]/)
    if (!hashRef(text, m.index) || DATE.test(run) || phone.has(m.index + 1) || parts.some((p) => p.length > 7)) continue
    return parts[0] ?? null
  }
  if (!allowBare) return null
  const first = text.search(/\S/)
  for (const m of text.matchAll(/(?<![\w/.#-])(\d+(?:[-/.]\d+)*)(?!\w)/g)) {
    // A list or range of items ("25229/25230") gives its first; a run with a
    // shorter part is a version, decimal or date, never an item.
    const run = m[1] ?? ''
    const parts = run.split(/[-/.]/)
    if (DATE.test(run) || phone.has(m.index) || parts.some((p) => p.length < 4 || p.length > 7)) continue
    for (const [i, part] of parts.entries()) {
      const year = part.length === 4 && Number(part) >= 1900 && Number(part) <= 2099
      if (!year || (m.index === first && i === 0)) return part
    }
  }
  return null
}

// A pull request's web URL on GitHub or Azure DevOps (both host styles).
const PR_URL =
  /https:\/\/(?:github\.com\/[\w.-]+\/([\w.-]+)\/pull|(?:dev\.azure\.com\/[^/\s"'<>]+|[\w-]+\.visualstudio\.com)\/[^/\s"'<>]+\/_git\/([^/\s"'<>]+)\/pullrequest)\/(\d+)/gi

// More PRs than this in one piece of text is a listing, not this session's PR.
const MAX_PRS_PER_TEXT = 3

function decode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

// `az repos pr create/show` prints JSON with the id and the repo's web URL,
// but no link to the PR itself. The JSON can follow other output, so it's
// matched rather than parsed; more than one id is a listing.
function adoJsonPrUrl(text: string): string | null {
  const ids = new Set([...text.matchAll(/"pullRequestId":\s*(\d+)/g)].map((m) => m[1]))
  const web = text.match(/"webUrl":\s*"(https:\/\/[^"]*\/_git\/[^"/]+)"/)?.[1]
  const [id] = ids
  return ids.size === 1 && web ? `${web}/pullrequest/${id}` : null
}

// The organization at the start of an Azure DevOps URL, either host style. The
// name is letters, digits, `_`, `-` and `.` only, so what comes out is safe to
// put in a command line. The one place an org is read from text.
const ADO_ORG_URL = /^https:\/\/(?:[^@/]+@)?(?:dev\.azure\.com\/([\w.-]+)|([\w-]+)\.visualstudio\.com)(?=[/?#]|$)/i

function canonicalOrg(name: string): string {
  return `https://dev.azure.com/${name.toLowerCase()}`
}

// An Azure DevOps repo's web URL from its remote or `repository.webUrl`, the
// repo's name, and its organization as https://dev.azure.com/<org>.
export function adoRepoOf(url: string): { web: string; repo: string; org: string } | null {
  const text = url.trim()
  const o = text.match(ADO_ORG_URL)
  const name = o?.[1] ?? o?.[2]
  const r = o && name ? text.slice(o[0].length).match(/^\/([^/]+)\/_git\/([^/?#\s]+)/) : null
  if (!o || !name || !r?.[1] || !r[2]) return null
  return { web: `${o[0].replace(/^https:\/\/[^@/]+@/i, 'https://')}/${r[1]}/_git/${r[2]}`, repo: decode(r[2]), org: canonicalOrg(name) }
}

// What `--org` takes (a URL of either host style, or a bare name) as
// https://dev.azure.com/<org>; null for anything else.
export function adoOrgOf(text: string): string | null {
  const o = text.match(ADO_ORG_URL)
  const name = o?.[1] ?? o?.[2] ?? text.match(/^([\w.-]+)$/)?.[1]
  return name ? canonicalOrg(name) : null
}

// The command that asks Azure DevOps which repo a PR is in; stdout is the
// repo's web URL. The id is a number and the org is read back through
// `adoOrgOf`, so nothing from the original command reaches the script.
export function adoPrShowArgv(lookup: PrLookup): string[] | null {
  const org = /^https:\/\/dev\.azure\.com\/[\w.-]+$/.test(lookup.org) ? adoOrgOf(lookup.org) : null
  if (!org || !Number.isSafeInteger(lookup.id) || lookup.id <= 0) return null
  const script = `az repos pr show --id ${lookup.id} --org '${org}' --query repository.webUrl -o tsv`
  return ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script]
}

// A PR that an `az repos pr` command names only by number. Its id is unique
// within the organization, but which repo it is in isn't in the command.
export type PrLookup = { id: number; org: string }

// `az repos pr update --id 36067 --query pullRequestId -o tsv` names the PR
// only by number. The organization is the one the command names, else the
// session repo's. Nothing is guessed about the repo: the caller asks Azure
// DevOps (`adoPrLink` builds the link).
export function adoPrLookupOf(command: string, output: string, remote: string | null): PrLookup | null {
  const call = command.match(/\baz\s+repos\s+pr\s+(\w[\w-]*)[^;&|\n]*/i)
  if (!call || call[1]?.toLowerCase() === 'list') return null
  // Quoted text with spaces is a description or a title, not an option.
  const args = call[0].replace(/"[^"]*\s[^"]*"|'[^']*\s[^']*'/g, '""')
  const named = args.match(/\s(?:--organization|--org)[=\s]+(\S+)/)?.[1]?.replace(/^["']|["']$/g, '')
  const org = named !== undefined ? adoOrgOf(named) : remote ? (adoRepoOf(remote)?.org ?? null) : null
  const id = args.match(/\s--id[=\s]+["']?(\d+)/)?.[1] ?? (call[1]?.toLowerCase() === 'create' ? output.trim().match(/(?:^|\n)(\d+)$/)?.[1] : undefined)
  return org && id ? { id: Number(id), org } : null
}

// The PR's link, from its repo's `repository.webUrl` and its number.
export function adoPrLink(webUrl: string, id: number): Omit<PrRec, 'at'> | null {
  const ado = adoRepoOf(webUrl)
  return ado ? { url: `${ado.web}/pullrequest/${id}`, repo: ado.repo, number: id, host: 'ado' } : null
}

// The PR links in a tool's output, a prompt or an agent's report.
export function prLinksOf(text: string): Omit<PrRec, 'at'>[] {
  const found = new Map<string, Omit<PrRec, 'at'>>()
  const json = adoJsonPrUrl(text)
  for (const source of json ? [json, text] : [text]) {
    for (const m of source.matchAll(PR_URL)) {
      const github = m[1] !== undefined
      const repo = decode(m[1] ?? m[2] ?? '')
      const number = Number(m[3])
      const url = m[0]
      const key = `${github ? 'github' : 'ado'}:${repo.toLowerCase()}:${number}`
      if (!found.has(key)) found.set(key, { url, repo, number, host: github ? 'github' : 'ado' })
    }
  }
  return found.size > MAX_PRS_PER_TEXT ? [] : [...found.values()]
}

// Commands that only read files or history: a PR link in what they print is
// in the code or docs being read (a test's made-up URL), not this session's.
const READERS = new Set(['cd', 'pushd', 'set-location', 'rg', 'grep', 'egrep', 'fgrep', 'cat', 'head', 'tail', 'sed', 'awk',
  'less', 'more', 'type', 'wc', 'sort', 'uniq', 'cut', 'tr', 'nl', 'ls', 'find', 'findstr', 'get-content', 'gc',
  'select-string', 'sls', 'get-childitem', 'gci', 'dir'])
const GIT_READERS = new Set(['diff', 'show', 'log', 'grep', 'blame', 'status', 'ls-files', 'cat-file'])

function onlyReads(command: string): boolean {
  const words = command.split(/&&|\|\||[;|\n]/).map((part) => part.trim()).filter(Boolean)
    .map((part) => part.match(/^(?:\w+=\S*\s+)*["']?([\w.:\\/-]+?)(?:\.exe)?["']?(?:\s+(?:-\S+\s+)*([\w-]+))?(?:\s|$)/))
  return words.length > 0 && words.every((m) => {
    const name = m?.[1]?.split(/[\\/]/).at(-1)?.toLowerCase()
    return name !== undefined && (READERS.has(name) || (name === 'git' && GIT_READERS.has(m?.[2]?.toLowerCase() ?? '')))
  })
}

// Tools whose output can name a PR this session made or works on. Listings
// are skipped, matched as the gh or az call itself: a PR body passed in the
// same command can mention "pr list" in prose. So are commands that only
// read files (`onlyReads`).
export function scansForPrs(tool: string, input: Record<string, unknown>): boolean {
  if (tool === 'Bash' || tool === 'PowerShell') {
    const command = typeof input.command === 'string' ? input.command : ''
    return !/\b(?:gh|az\s+repos)\s+pr\s+list\b/i.test(command) && !onlyReads(command)
  }
  return tool === 'Agent' || tool.startsWith('mcp__')
}

// The PRs a finished tool call names: links in its output. For an
// `az repos pr` command that names its PR only by number and whose output
// doesn't, a lookup to resolve (the caller asks Azure DevOps).
export function prsOfTool(tool: string, input: Record<string, unknown>, output: string, remote: string | null): { prs: Omit<PrRec, 'at'>[]; lookup: PrLookup | null } {
  const prs = prLinksOf(output)
  let lookup: PrLookup | null = null
  if (tool === 'Bash' || tool === 'PowerShell') {
    lookup = adoPrLookupOf(typeof input.command === 'string' ? input.command : '', output, remote)
    if (lookup && prs.some((p) => p.host === 'ado' && p.number === lookup?.id)) lookup = null
  }
  return { prs, lookup }
}

// What finished `az repos pr` and `gh pr` calls say about a PR: whether
// it is approved and whether it is merged (also Azure DevOps' REST API). The board never asks itself: it
// reads what the session ran, such as after "PR 36067 approved" in a prompt.
// Each field is set only when the output answers it. Azure DevOps: approved
// is a vote of 10 or 5 and none below 0, merged is `status` `completed`.
// GitHub: `reviewDecision`, `state` (or `mergedAt`), `gh pr review --approve`
// and `gh pr merge`'s "merged pull request". `number` is null when the call
// names none (the branch's PR); `markPrs` then needs the session to have one.
export type PrStatus = { host: 'github' | 'ado'; number: number | null; repo: string | null; approved?: boolean; merged?: boolean }

// The third form is Azure DevOps' REST API for one PR (curl or
// Invoke-RestMethod), which prints the same JSON as `az repos pr show`; a
// path past the id (`/threads`, whose comments have a status too) isn't it.
const PR_CALL = /\b(?:az\s+repos\s+pr\s+([\w-]+)|gh\s+pr\s+([\w-]+)|(?:curl|invoke-restmethod|irm|invoke-webrequest|iwr)\b[^;&|\n]*?\/_apis\/git\/(?:repositories\/[^/\s"'?]+\/)?pullrequests\/(\d+)(?![\w/]))[^;&|\n]*/gi

// The top-level JSON objects in a piece of output, in order.
function jsonChunks(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = -1
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '\\') i++
      else if (c === '"') quoted = false
    } else if (c === '"' && depth > 0) quoted = true
    else if (c === '{') {
      if (depth++ === 0) start = i
    } else if (c === '}' && depth > 0 && --depth === 0) out.push(text.slice(start, i + 1))
  }
  return out
}

// One call with its own output.
function prStatusOfCall(call: RegExpMatchArray, output: string): PrStatus | null {
  // Quoted text with spaces is a description or a title, not an option.
  const args = call[0].replace(/"[^"]*\s[^"]*"|'[^']*\s[^']*'/g, '""')
  const verb = (call[1] ?? call[2] ?? (call[3] !== undefined ? 'rest' : '')).toLowerCase()
  const bare = output.trim()
  if (call[1] !== undefined || call[3] !== undefined) {
    if (!['show', 'update', 'set-vote', 'rest'].includes(verb)) return null
    const ids = new Set([...output.matchAll(/"pullRequestId":\s*(\d+)/g)].map((m) => Number(m[1])))
    const named = call[3] ?? args.match(/\s--id[=\s]+["']?(\d+)/)?.[1]
    const number = named !== undefined ? Number(named) : ids.size === 1 ? [...ids][0]! : null
    if (number === null || ids.size > 1 || (ids.size === 1 && !ids.has(number))) return null
    const status: PrStatus = { host: 'ado', number, repo: null }
    let votes = [...output.matchAll(/"vote":\s*(-?\d+)/g)].map((m) => Number(m[1]))
    // `--query "reviewers[].vote" -o tsv` prints the bare numbers.
    if (!votes.length && /--query[=\s]+\S*vote/i.test(args) && /^\[?[\s,\d-]*\]?$/.test(bare)) votes = [...bare.matchAll(/-?\d+/g)].map(Number)
    if (votes.length) status.approved = votes.some((v) => v >= 5) && !votes.some((v) => v < 0)
    const state = output.match(/"status":\s*"(\w+)"/)?.[1] ??
      (/--query[=\s]+["']?status\b/i.test(args) ? bare.match(/^(active|completed|abandoned)$/i)?.[1] : undefined)
    // `az repos pr update --status completed -o none` prints nothing; one that
    // can't complete the PR fails, and a failed call is never read.
    const set = verb === 'update' ? args.match(/\s--status[=\s]+["']?(completed|abandoned)\b/i)?.[1] : undefined
    if (state) status.merged = state.toLowerCase() === 'completed'
    else if (set) status.merged = set.toLowerCase() === 'completed'
    return status.approved === undefined && status.merged === undefined ? null : status
  }
  if (!['view', 'review', 'merge'].includes(verb)) return null
  const url = args.match(/https:\/\/github\.com\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)/i)
  const positional = args.slice(call[0].indexOf(verb) + verb.length).match(/^(?:\s+-[-\w]+(?:[=\s]+(?!-)\S+)?)*?\s+["']?#?(\d+)["']?(?=\s|$)/)?.[1]
  const repoFlag = args.match(/\s(?:-R|--repo)[=\s]+["']?[\w.-]+\/([\w.-]+)/)?.[1]
  const status: PrStatus = { host: 'github', number: url ? Number(url[2]) : positional !== undefined ? Number(positional) : null, repo: url?.[1] ?? repoFlag ?? null }
  const named = output.match(/(?:Approved|merged) pull request [\w.-]+\/([\w.-]+)#(\d+)/i)
  if (named) [status.number, status.repo] = [Number(named[2]), named[1]!]
  if (verb === 'review') {
    if (!/\s(?:--approve|-a)(?=\s|$)/.test(args)) return null
    return { ...status, approved: true }
  }
  // Without a terminal gh prints nothing on success, and a merge that can't
  // happen now fails, so a finished `gh pr merge` is merged unless it was
  // only set to merge later (`--auto`) or undone (`--disable-auto`).
  if (verb === 'merge') return /\s--(?:auto|disable-auto)(?=[\s=]|$)/.test(args) && !/\bmerged pull request\b/i.test(output) ? null : { ...status, merged: true }
  const numbers = new Set([...output.matchAll(/"number":\s*(\d+)/g)].map((m) => Number(m[1])))
  if (numbers.size > 1) return null
  if (status.number === null && numbers.size === 1) status.number = [...numbers][0]!
  const decision = output.match(/"reviewDecision":\s*"(\w*)"/)?.[1] ??
    (/reviewDecision/.test(args) ? bare.match(/^(APPROVED|CHANGES_REQUESTED|REVIEW_REQUIRED)$/)?.[1] : undefined)
  if (decision) status.approved = decision === 'APPROVED'
  const state = output.match(/"state":\s*"(OPEN|CLOSED|MERGED)"/)?.[1] ??
    (/--jq[=\s]+["']?\.state\b|-q[=\s]+["']?\.state\b/.test(args) ? bare.match(/^(OPEN|CLOSED|MERGED)$/)?.[1] : undefined)
  const mergedAt = output.match(/"mergedAt":\s*("[^"]+"|null)/)?.[1]
  if (state) status.merged = state === 'MERGED'
  else if (mergedAt) status.merged = mergedAt !== 'null'
  return status.approved === undefined && status.merged === undefined ? null : status
}

// The PRs a finished shell call answers for. Several calls in one command
// (`gh pr view 32 --json state; gh pr view 33 --json state`) are paired with
// the JSON objects in the output, in order, only when there is one for each.
export function prStatusesOf(tool: string, input: Record<string, unknown>, output: string): PrStatus[] {
  if (tool !== 'Bash' && tool !== 'PowerShell') return []
  const command = typeof input.command === 'string' ? input.command : ''
  const calls = [...command.matchAll(PR_CALL)]
  if (calls.length === 1) {
    const one = prStatusOfCall(calls[0]!, output)
    return one ? [one] : []
  }
  const chunks = jsonChunks(output)
  if (calls.length < 2 || chunks.length !== calls.length) return []
  return calls.flatMap((call, i) => prStatusOfCall(call, chunks[i]!) ?? [])
}

// Marks or unmarks the PRs a status names, and returns what changed. Only
// PRs the session already has; with no number, its only one of that host.
export function markPrs(board: Board, s: PrStatus, now: number): { pr: PrRec; word: string }[] {
  let hits = board.prs.filter((p) => p.host === s.host && (s.number === null || p.number === s.number) &&
    (s.repo === null || p.repo.toLowerCase() === s.repo.toLowerCase()))
  if (s.number === null && hits.length !== 1) hits = []
  const changed: { pr: PrRec; word: string }[] = []
  for (const p of hits) {
    for (const key of ['approved', 'merged'] as const) {
      const to = s[key]
      if (to === undefined || to === (p[key] !== undefined)) continue
      if (to) p[key] = now
      else delete p[key]
      changed.push({ pr: p, word: to ? key : `no longer ${key}` })
    }
  }
  return changed
}

// Adds PRs not seen yet and returns those.
export function addPrs(board: Board, prs: Omit<PrRec, 'at'>[], now: number): PrRec[] {
  const added: PrRec[] = []
  for (const pr of prs) {
    const same = (p: PrRec) => p.host === pr.host && p.number === pr.number && p.repo.toLowerCase() === pr.repo.toLowerCase()
    if (board.prs.some(same)) continue
    const rec = { ...pr, at: now }
    board.prs.push(rec)
    added.push(rec)
  }
  if (board.prs.length > MAX_PRS) board.prs.splice(0, board.prs.length - MAX_PRS)
  return added
}

// The folder under ~/.claude/projects that holds a session's transcript:
// its cwd with every character but letters and digits made a dash.
export function projectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

// The session's title from its transcript: the last /rename, else the last
// title Claude Code generated. The terminal tab shows the same one.
export function sessionTitleOf(transcript: string): string | null {
  let custom: string | null = null
  let ai: string | null = null
  for (const line of transcript.split('\n')) {
    if (!line.includes('-title"')) continue
    try {
      const rec = JSON.parse(line) as { type?: string; customTitle?: unknown; aiTitle?: unknown }
      if (rec.type === 'custom-title' && typeof rec.customTitle === 'string') custom = rec.customTitle
      if (rec.type === 'ai-title' && typeof rec.aiTitle === 'string') ai = rec.aiTitle
    } catch {}
  }
  const title = (custom ?? ai)?.trim()
  return title ? clip(title, 120) : null
}

type UsageRec = {
  isSidechain?: boolean
  message?: { usage?: { cache_creation?: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number } } }
}

// The TTL of the main thread's newest cache write, from the usage the API
// reported on each response. Null when the transcript has none yet.
export function cacheTtlOf(transcript: string): CacheTtl | null {
  let ttl: CacheTtl | null = null
  for (const line of transcript.split('\n')) {
    if (!line.includes('"ephemeral_')) continue
    try {
      const rec = JSON.parse(line) as UsageRec
      const written = rec.message?.usage?.cache_creation
      if (rec.isSidechain || !written) continue
      if ((written.ephemeral_1h_input_tokens ?? 0) > 0) ttl = '1h'
      else if ((written.ephemeral_5m_input_tokens ?? 0) > 0) ttl = '5m'
    } catch {}
  }
  return ttl
}

const SHELLS = new Set(['cmd.exe', 'conhost.exe', 'powershell.exe', 'pwsh.exe', 'bash.exe', 'sh.exe'])
const TOOL_SHELLS = new Set(['powershell.exe', 'pwsh.exe', 'bash.exe', 'sh.exe'])

// A name for a child process tree, its top process first: the npx package it
// runs (with the host for mcp-remote), "shell commands" for a Bash or
// PowerShell tool call, else its first process that isn't a shell.
export function childLabel(procs: ProcRec[]): string {
  const cmds = procs.map((p) => p.cmd).join('\n')
  const npx = cmds.match(/npx-cli\.js"?\s+(?:"?-[-\w]*"?\s+)*"?([^"\s]+)/)?.[1]
  if (npx) {
    const pkg = npx.replace(/(.)@[^/]*$/, '$1')
    const host = pkg === 'mcp-remote' ? cmds.match(/https?:\/\/([^/\s"]+)/)?.[1] : undefined
    return host ? `${pkg} ${host}` : pkg
  }
  if (procs[0] && TOOL_SHELLS.has(procs[0].name.toLowerCase())) return 'shell commands'
  const named = procs.find((p) => !SHELLS.has(p.name.toLowerCase())) ?? procs[0]
  return named ? named.name.replace(/\.exe$/i, '') : '?'
}

// The probe's JSON output; null when it found no claude.exe or printed something else.
export function parseProbe(stdout: string): ProbeResult | null {
  try {
    const raw = JSON.parse(stdout.trim()) as { root?: number; procs?: ProcRec | ProcRec[] }
    if (!raw.root || !raw.procs) return null
    return { root: raw.root, procs: Array.isArray(raw.procs) ? raw.procs : [raw.procs] }
  } catch {
    return null
  }
}

// The machine totals in the probe's output; null when missing or not sensible.
export function parseMachine(stdout: string, at: number): MachineMemory | null {
  try {
    const m = (JSON.parse(stdout.trim()) as { machine?: Record<string, unknown> }).machine
    if (!m) return null
    const [ramTotalMb, ramFreeMb, commitLimitMb, commitFreeMb] = ['ramTotalMb', 'ramFreeMb', 'commitLimitMb', 'commitFreeMb'].map((k) => m[k])
    const sizes = [ramTotalMb, ramFreeMb, commitLimitMb, commitFreeMb]
    if (!sizes.every((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0)) return null
    const [total, free, limit, commitFree] = sizes as [number, number, number, number]
    if (!total || !limit || free > total || commitFree > limit) return null
    return { at, ramMb: total - free, ramTotalMb: total, commitMb: limit - commitFree, commitLimitMb: limit }
  } catch {
    return null
  }
}

// Groups the processes under the session's claude.exe by its direct children
// and appends the sample to the history, which starts over if the PID changed.
export function memoryOf(probe: ProbeResult, at: number, previous: SessionMemory | null): SessionMemory | null {
  const root = probe.procs.find((p) => p.pid === probe.root)
  if (!root) return null
  const byPid = new Map(probe.procs.map((p) => [p.pid, p]))
  const groups = new Map<number, ProcRec[]>()
  for (const p of probe.procs) {
    if (p === root) continue
    let top = p
    for (let i = 0; i < 20 && top.ppid !== root.pid; i++) {
      const parent = byPid.get(top.ppid)
      if (!parent) break
      top = parent
    }
    if (top.ppid !== root.pid) continue
    groups.set(top.pid, [...(groups.get(top.pid) ?? []), p])
  }
  const children = [...groups.entries()]
    .map(([top, procs]) => [...procs.filter((p) => p.pid === top), ...procs.filter((p) => p.pid !== top)])
    .map((procs) => ({ label: childLabel(procs), mb: procs.reduce((sum, p) => sum + p.mb, 0), procs: procs.length }))
    .sort((a, b) => b.mb - a.mb)
  const history: [number, number][] = previous?.pid === root.pid ? [...previous.history, [at, root.mb]] : [[at, root.mb]]
  return {
    pid: root.pid,
    at,
    mb: root.mb,
    wsMb: root.wsMb,
    childMb: children.reduce((sum, c) => sum + c.mb, 0),
    children,
    history: history.slice(-MEMORY_HISTORY),
  }
}

export const WAKEUP_ID = 'wakeup'
export const CRON_EXPIRY_MS = 7 * 24 * 3600_000 // the scheduler expires a recurring job after 7 days
const CRON_LATE_MS = 3600_000 // a one-shot this far past due without a firing seen is dropped
const FIRE_SLACK_MS = 90_000 // a turn this soon before a job's time can still be its firing

// The values one cron field allows, or null when it doesn't parse.
function cronField(field: string, min: number, max: number): Set<number> | null {
  const values = new Set<number>()
  for (const part of field.split(',')) {
    const m = part.match(/^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/)
    if (!m) return null
    const step = m[4] ? Number(m[4]) : 1
    let lo = m[1] === '*' ? min : Number(m[2])
    let hi = m[1] === '*' ? max : m[3] !== undefined ? Number(m[3]) : m[4] ? max : lo
    if (step < 1 || lo < min || hi > max || lo > hi) return null
    for (; lo <= hi; lo += step) values.add(lo)
  }
  return values
}

// The first minute after `after` that a 5-field cron expression matches, in
// local time; null when it doesn't parse or matches nothing within a year.
// Day of month and day of week both restricted means either may match.
export function nextCronMatch(cron: string, after: number): number | null {
  const f = cron.trim().split(/\s+/)
  if (f.length !== 5) return null
  const minute = cronField(f[0] ?? '', 0, 59)
  const hour = cronField(f[1] ?? '', 0, 23)
  const dom = cronField(f[2] ?? '', 1, 31)
  const month = cronField(f[3] ?? '', 1, 12)
  const dow = cronField(f[4] ?? '', 0, 7)
  if (!minute || !hour || !dom || !month || !dow) return null
  if (dow.has(7)) dow.add(0)
  const anyDom = f[2] === '*'
  const anyDow = f[4] === '*'
  const t = new Date(after)
  t.setSeconds(0, 0)
  t.setMinutes(t.getMinutes() + 1)
  const end = after + 366 * 24 * 3600_000
  while (t.getTime() <= end) {
    const dayOk = anyDom || anyDow ? dom.has(t.getDate()) && dow.has(t.getDay()) : dom.has(t.getDate()) || dow.has(t.getDay())
    if (!month.has(t.getMonth() + 1) || !dayOk) {
      t.setHours(24, 0, 0, 0)
    } else if (!hour.has(t.getHours())) {
      t.setHours(t.getHours() + 1, 0, 0, 0)
    } else if (!minute.has(t.getMinutes())) {
      t.setMinutes(t.getMinutes() + 1)
    } else {
      return t.getTime()
    }
  }
  return null
}

// The last match at or before `t`, looking back a day from `from`: the match
// the scheduler offset to get `t`, which can be later than the next match after `from`.
function matchBefore(cron: string, t: number, from: number): number | null {
  let last: number | null = null
  let m = nextCronMatch(cron, Math.min(from, t) - 24 * 3600_000)
  for (let i = 0; m !== null && m <= t && i < 3000; i++) {
    last = m
    m = nextCronMatch(cron, m)
  }
  return last
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function putCron(board: Board, rec: CronRec) {
  board.crons = [...(board.crons ?? []).filter((c) => c.id !== rec.id), rec]
}

// A job as the board keeps it, from CronCreate's input and result or a CronList entry.
function cronRec(id: string, cron: string, human: string, prompt: string, recurring: boolean, nextFireAt: number | null, now: number, previous?: CronRec): CronRec {
  const match = nextFireAt !== null ? matchBefore(cron, nextFireAt, now) : nextCronMatch(cron, now - (previous?.offsetMs ?? 0))
  const nextAt = nextFireAt ?? (match !== null ? match + (previous?.offsetMs ?? 0) : null)
  return {
    id,
    cron,
    human: clip(human || cron, 80),
    prompt: clip(prompt, 300),
    recurring,
    createdAt: previous?.createdAt ?? now,
    nextAt,
    offsetMs: nextFireAt !== null && match !== null ? nextFireAt - match : (previous?.offsetMs ?? 0),
    firedAt: previous?.firedAt,
  }
}

// Updates the board's jobs from a finished CronCreate, CronDelete, CronList or
// ScheduleWakeup call. Returns a line for the timeline, or null when the call
// wasn't one of these or its result had nothing to go on.
export function cronToolDone(board: Board, tool: string, input: Record<string, unknown>, result: unknown, now: number): string | null {
  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>
  switch (tool) {
    case 'CronCreate': {
      const id = str(r.id)
      if (!id) return null
      const recurring = typeof r.recurring === 'boolean' ? r.recurring : input.recurring !== false
      const rec = cronRec(id, str(input.cron), str(r.humanSchedule), str(input.prompt), recurring, num(r.nextFireAt), now)
      putCron(board, rec)
      return `scheduled ${rec.human}`
    }
    case 'CronDelete': {
      const id = str(r.id) || str(input.id)
      const before = board.crons?.length ?? 0
      board.crons = (board.crons ?? []).filter((c) => c.id !== id)
      return board.crons.length < before ? `unscheduled ${id}` : null
    }
    case 'CronList': {
      if (!Array.isArray(r.jobs)) return null
      const old = new Map((board.crons ?? []).map((c) => [c.id, c]))
      const listed = (r.jobs as Record<string, unknown>[]).filter((j) => str(j.id)).map((j) =>
        cronRec(str(j.id), str(j.cron), str(j.humanSchedule), str(j.prompt), j.recurring !== false, num(j.nextFireAt), now, old.get(str(j.id))))
      board.crons = [...(board.crons ?? []).filter((c) => c.id === WAKEUP_ID && !listed.some((j) => j.id === WAKEUP_ID)), ...listed]
      return null
    }
    case 'ScheduleWakeup': {
      const at = num(r.scheduledFor)
      board.crons = (board.crons ?? []).filter((c) => c.id !== WAKEUP_ID)
      if (r.stopped === true || at === null) return null
      const prompt = str(input.prompt)
      putCron(board, {
        id: WAKEUP_ID,
        cron: '',
        human: 'wakeup',
        prompt: clip(/^<<autonomous-loop/.test(prompt) ? '/loop (autonomous)' : prompt, 300),
        recurring: false,
        createdAt: now,
        nextAt: at,
        offsetMs: 0,
      })
      return null
    }
    default:
      return null
  }
}

// A main turn started: if it's a job firing, a one-shot is done and a
// recurring one moves on to its next match. A job is recognised by its prompt,
// a wakeup by its time having come, since its prompt may be a sentinel.
export function cronFired(board: Board, text: string, now: number): CronRec | null {
  const prompt = clip(text, 300)
  const fired = (board.crons ?? []).find((c) =>
    c.nextAt !== null && (c.id === WAKEUP_ID ? c.nextAt <= now + 5_000 : c.nextAt <= now + FIRE_SLACK_MS && prompt !== '' && c.prompt === prompt))
  if (!fired) return null
  if (fired.recurring) {
    const match = nextCronMatch(fired.cron, Math.max(now, fired.nextAt ?? now) - fired.offsetMs)
    fired.nextAt = match !== null ? match + fired.offsetMs : null
    fired.firedAt = now
  } else {
    board.crons = (board.crons ?? []).filter((c) => c !== fired)
  }
  return fired
}

// Drops jobs the scheduler has dropped by now, and moves a recurring job past
// a firing that went unseen (it may have fired into a busy turn).
export function pruneCrons(board: Board, now: number): void {
  if (!board.crons?.length) return
  board.crons = board.crons.filter((c) => {
    if (c.recurring) return c.createdAt + CRON_EXPIRY_MS > now
    return c.nextAt === null || c.nextAt + CRON_LATE_MS > now
  })
  for (const c of board.crons) {
    if (c.recurring && c.nextAt !== null && c.nextAt + FIRE_SLACK_MS < now) {
      const match = nextCronMatch(c.cron, now - c.offsetMs)
      c.nextAt = match !== null ? match + c.offsetMs : null
    }
  }
}

export const SHELL_MAX_MS = 2 * 3600_000 // a background shell not heard from in this long is forgotten

// Updates the board's background tasks from a finished tool call: a shell or a
// Monitor started, or TaskStop stopping one. Returns a line for the timeline.
export function shellToolDone(board: Board, tool: string, input: Record<string, unknown>, result: unknown, toolUseId: string, now: number, agentId?: string): string | null {
  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>
  if (tool === 'TaskStop') {
    const id = str(input.task_id) || str(input.shell_id) || str(r.task_id)
    const before = board.shells?.length ?? 0
    board.shells = (board.shells ?? []).filter((s) => s.id !== id)
    return board.shells.length < before ? `stopped ${id}` : null
  }
  const id = tool === 'Monitor' ? str(r.taskId) : tool === 'Bash' || tool === 'PowerShell' ? str(r.backgroundTaskId) : ''
  if (!id) return null
  const timeout = tool === 'Monitor' && r.persistent !== true ? num(r.timeoutMs) : null
  const summary = summarize(tool, input)
  board.shells = [...(board.shells ?? []).filter((s) => s.id !== id),
    { id, toolUseId, summary, since: now, until: now + Math.min(timeout ?? SHELL_MAX_MS, SHELL_MAX_MS), ...(agentId ? { agentId } : {}) }]
  return `in background: ${summary || tool}`
}

// A `<task-notification>` turn: the task it reports on has ended.
export function shellReported(board: Board, text: string): ShellRec | null {
  const id = text.match(/<task-id>([^<]+)<\/task-id>/)?.[1]?.trim()
  const use = text.match(/<tool-use-id>([^<]+)<\/tool-use-id>/)?.[1]?.trim()
  const ended = (board.shells ?? []).find((s) => s.id === id || (use !== undefined && s.toolUseId === use))
  if (ended) board.shells = (board.shells ?? []).filter((s) => s !== ended)
  return ended ?? null
}

export function pruneShells(board: Board, now: number): void {
  if (!board.shells?.length) return
  const ended = new Set(board.agents.filter((a) => a.status === 'done' || a.status === 'failed').map((a) => a.agentId))
  board.shells = board.shells.filter((s) => s.until > now && !(s.agentId && ended.has(s.agentId)))
}

export const BOARD_STATUS_TOOL = {
  name: 'board_status',
  description:
    "Tells the session board (the user's dashboard of Claude Code sessions) where this session stands. " +
    'Two separate uses. (1) Progress: when a skill or the user asks you to report progress, call it without ' +
    '"status" and with phase, step and of, and workItem, at each new step of a longer task. That only updates ' +
    'the tile; it says nothing about being finished. Each call replaces the last report. Report progress from ' +
    'the main conversation only; a subagent\'s report is ignored. ' +
    '(2) Status "done": only once the whole task this session was started with is finished, such as a work item ' +
    'delivered, and nothing more will happen without the user: a queue of work items waits for it to start ' +
    'the next session in this repo. Never "done" for a step, a phase or one item of a list. Done stands through ' +
    'follow-up questions and small fixes afterwards; call it with "working" only if the task itself is reopened, ' +
    'and "done" again when it is finished. Not after every turn.',
  inputSchema: {
    type: 'object',
    properties: {
      status: {
        type: 'string',
        enum: ['done', 'working'],
        description: 'Leave out for a progress report. "done": the whole task is finished. "working": it was reopened.',
      },
      note: { type: 'string', description: 'With a status, one line: what was done, or what is left.' },
      phase: { type: 'string', description: 'Progress: what is happening now, such as "Reviewing" or "Waiting on pipeline".' },
      step: { type: 'integer', minimum: 1, description: 'Progress: which item of a list this is, 1-based, such as story 3.' },
      of: { type: 'integer', minimum: 1, description: 'Progress: how many items the list has, such as 7 stories.' },
      workItem: { type: 'string', description: 'Progress: the work item or issue being worked on right now, such as "25229".' },
    },
  },
}

const PROGRESS_KEYS = ['phase', 'step', 'of', 'workItem'] as const

const count = (v: unknown): number | null => {
  const n = num(typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : v)
  return n !== null && Number.isInteger(n) && n >= 1 && n <= 9999 ? n : null
}

// The progress fields of a board_status call, cleaned; null when none is usable.
export function progressOf(input: Record<string, unknown>, now: number): Progress | null {
  const phase = clip(str(input.phase).replace(/\s+/g, ' ').trim(), 60)
  const step = count(input.step)
  let of = count(input.of)
  if (of !== null && (step === null || of < step)) of = null
  const id = typeof input.workItem === 'number' && Number.isInteger(input.workItem) ? String(input.workItem) : str(input.workItem)
  const workItem = clip(id.trim().replace(/^#/, ''), 40) || null
  if (!phase && step === null && !workItem) return null
  return { at: now, phase, step, of, workItem }
}

// How a tile reads a progress report: "Reviewing · 3/7 · #25229". The page
// formats it the same way (progressText in dashboard/index.html).
export function progressText(p: Progress): string {
  const step = p.step === null ? '' : p.of === null ? `step ${p.step}` : `${p.step}/${p.of}`
  return [p.phase, step, p.workItem ? `#${p.workItem}` : ''].filter(Boolean).join(' · ')
}

// A board_status call; returns what the model reads back.
export function boardStatus(board: Board, input: Record<string, unknown>, now: number): string {
  const status = input.status ?? null
  if (status !== null && status !== 'done' && status !== 'working') {
    return 'status must be "done", "working" or left out; nothing recorded.'
  }
  const reported = PROGRESS_KEYS.some((k) => input[k] !== undefined && input[k] !== null && input[k] !== '')
  // A subagent's report would replace the main loop's whole, losing its step
  // and work item, so progress comes from the main loop only. (`agentId` is on
  // the tool.call event the hook passes in.)
  const fromAgent = typeof input.agentId === 'string' && input.agentId !== ''
  const progress = reported && !fromAgent ? progressOf(input, now) : null
  const note = clip(str(input.note), 200)
  if (status === 'done') {
    board.done = { at: now, note }
    board.progress = null
    return (
      'Recorded: done. The board frees this session for the next queued work item once the turn ends. ' +
      'Follow-ups do not undo it; call "working" only if the task is reopened.' +
      (reported ? ' Progress is not kept with done; the report is cleared.' : '')
    )
  }
  if (status === null && !progress) {
    if (reported && fromAgent) return 'Progress is taken from the main session only, not from a subagent; nothing recorded.'
    return reported
      ? 'Nothing usable in phase, step or workItem; nothing recorded.'
      : 'Give a status, or progress (phase, step and of, workItem); nothing recorded.'
  }
  const said: string[] = []
  if (status === 'working') {
    board.done = null
    said.push('Recorded: working. Call "done" again when the task is finished.')
  }
  if (progress) {
    board.progress = progress
    said.push('Recorded progress. It does not mark the task done.')
  } else if (reported && fromAgent) {
    said.push('Progress is taken from the main session only, not from a subagent; not recorded.')
  } else if (reported) {
    said.push('Nothing usable in phase, step or workItem; no progress recorded.')
  }
  if (status === null && note) said.push('A note is only kept with a status; it was not recorded.')
  return said.join(' ')
}

// ---- Intelligent Terminal ----------------------------------------------------

// A session that stops but still waits for something says so in a closing
// line, `keep open: <what it waits for>` or `close me: …` (the deliver and
// orchestrate skills end each turn that way, and use the same words in the
// `done` note). Intelligent Terminal's own Stop hook shows every stopped
// session as idle, so the tab would read "Inaktiv" either way; this is the
// text the tab shows instead.
export const TAB_TEXT_MAX = 80
const WAIT_LINE = /^(keep open|close me)\s*:?\s*(.*)$/i

// One line as the model wrote it, without the markdown around it.
function waitLineOf(line: string): string | null {
  const plain = line
    .replace(/\*\*|__|`/g, '')
    .replace(/^[\s>*-]+/, '')
    .trim()
  const m = WAIT_LINE.exec(plain)
  if (!m) return null
  const rest = (m[2] ?? '').replace(/^[\s:—–-]+/, '').trim()
  const keep = /^keep/i.test(m[1] ?? '')
  const text = keep ? (rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : 'Keep open') : rest ? `Close me: ${rest}` : 'Close me'
  return clip(text, TAB_TEXT_MAX)
}

// The last reply's closing line wins, since it is newer than any `done` note;
// a reply without one falls back to the note while `done` stands.
export function tabWaitText(board: Pick<Board, 'done'>, lastReply: string | null): string | null {
  const last = (lastReply ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .pop()
  const fromReply = last ? waitLineOf(last) : null
  if (fromReply) return fromReply
  return board.done?.note ? waitLineOf(board.done.note) : null
}

// The text of the main thread's newest reply in a transcript, or null.
export function lastReplyOf(transcript: string): string | null {
  const lines = transcript.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line || !line.includes('"assistant"')) continue
    try {
      const rec = JSON.parse(line) as { type?: string; isSidechain?: boolean; message?: { content?: unknown } }
      if (rec.type !== 'assistant' || rec.isSidechain) continue
      const content = rec.message?.content
      const text = Array.isArray(content)
        ? content
            .filter((c): c is { type: 'text'; text: string } => !!c && typeof c === 'object' && c.type === 'text' && typeof c.text === 'string')
            .map((c) => c.text)
            .join('\n')
        : typeof content === 'string'
          ? content
          : ''
      if (text.trim()) return text
    } catch {}
  }
  return null
}

// Intelligent Terminal reads its sidebar state from `wtcli agent-hook`, fed a
// Claude Code hook's stdin. A Notification shows as Attention with its message.
// `wtcli` must be the path IT puts in WTCLI_PATH: the bare name is an MSIX
// alias that Bun's spawn can't run.
export function wtAttentionArgv(wtcli: string): string[] {
  return [wtcli, 'agent-hook', '--cli-source', 'claude', '--event', 'agent.notification']
}

// No notification_type: IT drops an `idle_prompt` one and leaves the tab idle.
export function wtAttentionInput(sessionId: string, cwd: string, message: string): string {
  return JSON.stringify({
    session_id: sessionId,
    cwd,
    hook_event_name: 'Notification',
    message,
  })
}

// ---- Plans ------------------------------------------------------------------

// A plan of work items that a planning session (an orchestrator) shows on the
// board. The board only draws it; each item's progress comes from the session
// that reports that work item.
export type PlanStart = 'now' | 'later' | 'hold' | 'skip'
export type PlanItem = {
  workItem: string
  title: string
  type: string
  start: PlanStart
  // Work items this one waits for; proposed: an order the user hasn't approved yet.
  after: string[]
  proposed: boolean
  // The question (1-based, in gate.questions) the item is held on.
  question: number | null
  reason: string
}
export type Plan = {
  workItem: string | null
  title: string
  at: number
  // Set while the plan waits for the user's go or answers; the session shows as needing them.
  gate: { since: number; questions: string[] } | null
  items: PlanItem[]
}

export const PLAN_MAX_ITEMS = 40
export const PLAN_MAX_QUESTIONS = 9
const PLAN_STARTS = new Set(['now', 'later', 'hold', 'skip'])

const itemId = (v: unknown): string => {
  const s = typeof v === 'number' && Number.isInteger(v) ? String(v) : str(v).trim().replace(/^#/, '')
  return /^[A-Za-z0-9._-]{1,40}$/.test(s) ? s : ''
}

export const BOARD_PLAN_TOOL = {
  name: 'board_plan',
  description:
    "Shows a delivery plan on the session board (the user's dashboard of Claude Code sessions): the work items " +
    'you plan to run, each as its own session, in what order, and which wait, are on hold or are skipped. ' +
    'Call it when you have such a plan, and again with the whole plan whenever the plan itself changes ' +
    '(an item added, put on hold, released, reordered or skipped). Each call replaces the plan. ' +
    "Don't call it to report progress: the board reads each item's progress from the session working on it. " +
    'Set waitingForGo while the plan waits for the user to approve it or answer questions; the board then ' +
    'shows this session as needing the user until they reply. Call it with clear: true once the plan is over. ' +
    'The board only displays the plan; it starts nothing.',
  inputSchema: {
    type: 'object',
    properties: {
      workItem: { type: 'string', description: 'The Feature or epic the plan delivers, if any.' },
      title: { type: 'string', description: "The plan's title, such as the Feature's title." },
      items: {
        type: 'array',
        description: 'Every work item of the plan, in the order you plan to run them.',
        items: {
          type: 'object',
          properties: {
            workItem: { type: 'string', description: 'The work item or GitHub issue number, digits only (5, not owner/repo#5).' },
            title: { type: 'string' },
            type: { type: 'string', description: 'Bug, User Story, Task, ...' },
            start: {
              type: 'string',
              enum: ['now', 'later', 'hold', 'skip'],
              description: 'now: starts at once, or on the go. later: after the items in "after". hold: waits on a question or the user. skip: gets no session.',
            },
            after: { type: 'array', items: { type: 'string' }, description: 'Work items that must finish first.' },
            proposed: { type: 'boolean', description: 'The order in "after" is your proposal, not yet approved.' },
            question: { type: 'integer', description: 'For hold: the number (1-based) of the question in "questions" it waits on.' },
            reason: { type: 'string', description: 'One line: why it is held or skipped.' },
          },
          required: ['workItem', 'title', 'start'],
        },
      },
      waitingForGo: { type: 'boolean', description: 'True while nothing starts until the user approves or answers.' },
      questions: { type: 'array', items: { type: 'string' }, description: 'The questions the user needs to answer, in order.' },
      clear: { type: 'boolean', description: 'Remove the plan from the board.' },
    },
  },
}

// A board_plan call; returns what the model reads back.
export function boardPlan(board: Board, input: Record<string, unknown>, now: number): string {
  if (input.clear === true) {
    board.plan = null
    return 'Removed the plan from the board.'
  }
  const raw = Array.isArray(input.items) ? input.items : []
  const items: PlanItem[] = []
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue
    const i = r as Record<string, unknown>
    const workItem = itemId(i.workItem)
    if (!workItem || items.some((x) => x.workItem === workItem)) continue
    const start = PLAN_STARTS.has(str(i.start)) ? (str(i.start) as PlanStart) : 'now'
    const after = (Array.isArray(i.after) ? i.after : []).map(itemId).filter((id) => id && id !== workItem)
    items.push({
      workItem,
      title: clip(str(i.title), 200),
      type: clip(str(i.type), 30),
      start,
      after: [...new Set(after)].slice(0, 10),
      proposed: i.proposed === true,
      question: typeof i.question === 'number' && Number.isInteger(i.question) && i.question > 0 ? i.question : null,
      reason: clip(str(i.reason), 200),
    })
    if (items.length >= PLAN_MAX_ITEMS) break
  }
  if (!items.length) return 'items is empty: give at least one work item with workItem, title and start. Nothing recorded.'
  const questions = (Array.isArray(input.questions) ? input.questions : [])
    .map((q) => clip(str(q), 300)).filter(Boolean).slice(0, PLAN_MAX_QUESTIONS)
  for (const it of items) if (it.question && it.question > questions.length) it.question = null
  const gated = input.waitingForGo === true || questions.length > 0
  board.plan = {
    workItem: itemId(input.workItem) || board.workItem,
    title: clip(str(input.title), 200),
    at: now,
    gate: gated ? { since: board.plan?.gate?.since ?? now, questions } : null,
    items,
  }
  const deliver = items.filter((i) => i.start !== 'skip').length
  return (
    `Plan on the board: ${items.length} item${items.length === 1 ? '' : 's'}, ${deliver} to deliver.` +
    (gated ? ' It shows this session as waiting for the user until they reply; once the plan goes ahead, call board_plan again without waitingForGo.' : '') +
    (items.length < raw.length ? ' Some items had no usable workItem or repeated one and were left out.' : '')
  )
}

// What the session waits for while its plan has a gate, or null.
export function planWaiting(board: Board): Waiting | null {
  const g = board.plan?.gate
  if (!g) return null
  const n = g.questions.length
  const what = board.plan?.workItem ? 'the plan for #' + board.plan.workItem : 'the plan'
  const answers = n ? `, and ${n} answer${n === 1 ? '' : 's'}` : ''
  return { kind: 'plan', detail: `Go-ahead for ${what}${answers}`, since: g.since }
}

export const BOARD_QUEUE_TOOL = {
  name: 'board_queue',
  description:
    "Lists the work already planned on the session board (the user's dashboard of Claude Code sessions): " +
    'Azure DevOps work items waiting in its queue or running from it, and work items that other live sessions ' +
    'are on. Each line gives the work item number, the project, and its state. Use it when planning or ' +
    'refining work, to see what is already queued or in progress before proposing or starting more. ' +
    'It gives numbers only: look up titles in Azure DevOps if you need them. Read-only.',
  inputSchema: {
    type: 'object',
    properties: {
      project: {
        type: 'string',
        description: 'Only this project: its folder name or full path. Leave out for all projects.',
      },
    },
  },
}

const LIVE_MS = 60_000 // a status file this old belongs to a session that is gone (GONE_MS in serve.py)

type PlannedLine = { workItem: string; project: string; cwd: string; text: string; order: number }

function ago(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000))
  if (min < 60) return `${min} min ago`
  const h = Math.round(min / 60)
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`
}

const pathKey = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

// What board_queue answers: `queue` is queue.json as read (anything, or null if
// there's none), `boards` the status files, `self` the asking session's id.
export function plannedWork(queue: unknown, boards: unknown[], self: string, now: number, project = ''): string {
  const lines: PlannedLine[] = []
  const fromQueue = new Set<string>()
  const items = queue && typeof queue === 'object' && Array.isArray((queue as { items?: unknown }).items)
    ? ((queue as { items: unknown[] }).items)
    : []
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue
    const i = raw as Record<string, unknown>
    const workItem = str(i.workItem)
    const cwd = str(i.cwd)
    if (!workItem || !cwd) continue
    const name = str(i.name) || basename(cwd)
    if (i.state === 'queued') {
      const at = typeof i.queuedAt === 'number' ? `, added ${ago(now - i.queuedAt)}` : ''
      lines.push({ workItem, project: name, cwd, order: 1, text: `queued${at}` })
    } else if (i.state === 'running') {
      if (str(i.sessionId)) fromQueue.add(str(i.sessionId))
      const at = typeof i.startedAt === 'number' ? `, started ${ago(now - i.startedAt)}` : ''
      lines.push({ workItem, project: name, cwd, order: 0, text: `running from the queue${at}` })
    }
  }
  for (const raw of boards) {
    if (!raw || typeof raw !== 'object') continue
    const b = raw as Partial<Board>
    const workItem = str(b.workItem)
    const cwd = str(b.cwd)
    if (!workItem || !cwd || !b.sessionId || fromQueue.has(b.sessionId)) continue
    if (b.state === 'ended' || typeof b.updatedAt !== 'number' || now - b.updatedAt > LIVE_MS) continue
    const name = b.repo?.name || b.project || basename(cwd)
    const who = b.sessionId === self ? 'this session' : b.tabTitle ? `session "${clip(b.tabTitle, 60)}"` : 'a session'
    const state = b.done ? 'finished, not closed yet' : b.state === 'waiting' ? 'waiting for the user' : 'in progress'
    lines.push({ workItem, project: name, cwd, order: 0, text: `${state} in ${who}` })
  }

  const want = project.trim()
  const shown = want
    ? lines.filter((l) => l.project.toLowerCase() === want.toLowerCase() || basename(l.cwd).toLowerCase() === want.toLowerCase() || pathKey(l.cwd) === pathKey(want))
    : lines
  if (!shown.length) {
    const where = want ? ` for ${want}` : ''
    return queue === null && !want
      ? 'Nothing planned on the board: there is no queue yet and no live session is on a work item.'
      : `Nothing queued or in progress on the board${where}.`
  }
  const byProject = new Map<string, PlannedLine[]>()
  for (const l of shown) byProject.set(l.cwd, [...(byProject.get(l.cwd) ?? []), l])
  const out: string[] = []
  for (const [cwd, group] of byProject) {
    out.push(`${group[0]!.project} (${cwd})`)
    for (const l of group.sort((a, b) => a.order - b.order)) out.push(`  #${l.workItem}  ${l.text}`)
  }
  return out.join('\n')
}

export function pushEvent(board: Board, event: BoardEvent): void {
  board.events.push(event)
  if (board.events.length > MAX_EVENTS) board.events.splice(0, board.events.length - MAX_EVENTS)
}

// Keep running agents, drop the oldest finished ones past the cap.
export function trimAgents(agents: AgentRec[]): AgentRec[] {
  if (agents.length <= MAX_AGENTS) return agents
  const finished = agents.filter((a) => a.status === 'done' || a.status === 'failed')
  const drop = new Set(finished.slice(0, agents.length - MAX_AGENTS))
  return agents.filter((a) => !drop.has(a))
}

export function deriveState(board: Board, mainRunning: boolean): SessionState {
  if (board.state === 'ended') return 'ended'
  if (board.waiting) return 'waiting'
  if (mainRunning) return 'running'
  if (board.agents.some((a) => a.status === 'running')) return 'background'
  return 'idle'
}

export function agentStatusOf(status: string): AgentRec['status'] {
  switch (status) {
    case 'completed':
      return 'done'
    case 'failed':
    case 'killed':
      return 'failed'
    case 'idle':
      return 'idle'
    default:
      return 'running'
  }
}

export function freshBoard(sessionId: string, cwd: string, now: number): Board {
  return {
    v: 1,
    sessionId,
    interactive: true,
    cwd,
    project: basename(cwd),
    repo: null,
    branch: null,
    tabTitle: null,
    model: null,
    startedAt: now,
    updatedAt: now,
    state: 'idle',
    stateSince: now,
    waiting: null,
    prompt: null,
    promptAt: null,
    skill: null,
    activeSkill: null,
    workItem: null,
    prs: [],
    turns: 0,
    tools: [],
    agents: [],
    events: [],
    context: null,
    costUsd: null,
    cache: null,
    memory: null,
    machine: null,
    crons: [],
    shells: [],
    messages: [],
    done: null,
    lastToolEnd: null,
  }
}

// Status files of sessions that ended long ago: the page hides them after a
// day, but the folder and the listing it fetches on every poll keep growing.
export const STALE_BOARD_MS = 7 * 24 * 3600_000
// The names the hooks write: a session id and .json. Anything else in the
// folder isn't the mod's, and such a name can't carry shell syntax either.
export const isBoardFileName = (name: string) => /^[A-Za-z0-9_-]+\.json$/.test(name)

// The status files to delete: last written more than a week ago, never this
// session's own, and never one that can't be read or has no updatedAt (it may
// be caught mid-write, or not be a status file at all). The newest file of
// each project stays too: the server's project list (`known_projects`, the
// queue form and **+**) comes from these files alone, keyed the same way, by
// the repo's root or else the cwd. So does the newest of each work item, which
// a plan strip reads an item's state from.
export function staleBoards(files: { name: string; text: string | null }[], self: string, now: number): string[] {
  const read: { name: string; at: number; project: string | null; workItem: string | null }[] = []
  for (const f of files) {
    if (!isBoardFileName(f.name) || f.name === `${self}.json` || f.text === null) continue
    let b: { updatedAt?: unknown; cwd?: unknown; repo?: { root?: unknown } | null; workItem?: unknown } | null
    try {
      b = JSON.parse(f.text) as typeof b
    } catch {
      continue
    }
    if (!b || typeof b.updatedAt !== 'number') continue
    const path = typeof b.repo?.root === 'string' && b.repo.root ? b.repo.root : b.cwd
    const workItem = typeof b.workItem === 'string' && b.workItem ? b.workItem : null
    read.push({ name: f.name, at: b.updatedAt, project: typeof path === 'string' ? projectKey(path) : null, workItem })
  }
  const newest = new Map<string, string>()
  for (const r of [...read].sort((a, b) => a.at - b.at)) {
    if (r.project) newest.set(`p:${r.project}`, r.name)
    if (r.workItem) newest.set(`w:${r.workItem}`, r.name)
  }
  const kept = new Set(newest.values())
  return read.filter((r) => now - r.at > STALE_BOARD_MS && !kept.has(r.name)).map((r) => r.name)
}

// A folder as `known_projects` in serve.py tells them apart on Windows
// (normcase of normpath): case, slash direction, doubled slashes and . or ..
// steps don't count. A relative path, which it skips, has no key.
function projectKey(path: string): string | null {
  const m = /^([A-Za-z]:)?[\\/]/.exec(path)
  if (!m) return null
  const parts: string[] = []
  for (const part of path.slice(m[0].length).split(/[\\/]+/)) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return `${m[1] ?? ''}/${parts.join('/')}`.toLowerCase()
}

// A PowerShell command that deletes these files. It checks each file's age
// again first, since a session resumed after the files were read writes its
// own file afresh. It is quiet about files that are gone already (another
// session starting at the same time) and exits 0 once it ran. PowerShell reads
// the curly single quotes as quotes too, so each is doubled like '.
export function removeScript(paths: string[]): string {
  const quoted = paths.map((p) => `'${p.replace(/['\u{2018}\u{2019}\u{201A}\u{201B}]/gu, (q) => q + q)}'`).join(',')
  return `Get-Item -LiteralPath ${quoted} -ErrorAction SilentlyContinue | ` +
    `Where-Object { $_.LastWriteTime -lt (Get-Date).AddMilliseconds(-${STALE_BOARD_MS}) } | ` +
    `Remove-Item -Force -ErrorAction SilentlyContinue; exit 0`
}
