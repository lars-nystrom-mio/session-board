import type { EngineInterface, ModelUsage, Register, Timer } from 'claude-code'
import {
  type AgentRec,
  type Board,
  type BoardEvent,
  type PrLookup,
  type PrRec,
  type ToolRec,
  type Waiting,
  BOARD_PLAN_TOOL,
  BOARD_QUEUE_TOOL,
  BOARD_STATUS_TOOL,
  QUIET_TOOLS,
  addMessage,
  addPrs,
  markPrs,
  prStatusesOf,
  type PrStatus,
  stepSeen,
  streamed,
  toolEndSeen,
  adoPrLink,
  adoPrShowArgv,
  cacheTtlOf,
  costDayOf,
  localDay,
  agentStatusOf,
  boardPlan,
  boardStatus,
  progressText,
  isBoardFileName,
  removeScript,
  staleBoards,
  clip,
  clipLines,
  promptLine,
  cronFired,
  cronToolDone,
  crossSessionMessage,
  deriveState,
  freshBoard,
  memoryOf,
  parseMachine,
  parseProbe,
  prLinksOf,
  prsOfTool,
  projectDirName,
  pruneCrons,
  pruneShells,
  plannedWork,
  planWaiting,
  peerNotice,
  pushEvent,
  scansForPrs,
  sendTarget,
  sessionTitleOf,
  shellReported,
  shellToolDone,
  skillWorkItem,
  skillRulesOf,
  DEFAULT_SKILL_RULES,
  type SkillRules,
  slashCommand,
  housekeepingCommand,
  summarize,
  toolLabel,
  trimAgents,
  workItemOf,
  ORCHESTRATOR_WAIT,
  waitsForOrchestrator,
  wmuxPill,
  wmuxPillArgv,
  wtAttentionArgv,
  wtAttentionInput,
} from './lib'

const HEARTBEAT_MS = 5_000
const SLOW_EVERY = 6 // heartbeats between usage/branch refreshes (30 s)
const WRITE_DELAY_MS = 250
const MEMORY_EVERY = 12 // heartbeats between memory samples (60 s)
const PILL_TIMEOUT_MS = 20_000 // wmux can take over 5 s to answer while a terminal starts
const PILL_RETRY_MS = 10_000
const MEMORY_MAX_FAILURES = 3 // then the session stops sampling (no PowerShell, not Windows)

// Lists the session's claude.exe and every process under it, with their memory,
// as JSON. ROOT is the claude.exe PID, or 0 to find it: the nearest claude.exe
// above this PowerShell. The probe leaves itself out. A child must be younger
// than its parent, so a reused PID never adopts an unrelated process. It also
// reports the machine's RAM and commit charge, even when it finds no claude.exe.
// One line with single quotes only, since it goes through -Command.
const PROBE = [
  "$ErrorActionPreference = 'Stop'",
  '$os = Get-CimInstance Win32_OperatingSystem -Property TotalVisibleMemorySize,FreePhysicalMemory,TotalVirtualMemorySize,FreeVirtualMemory',
  '$machine = [pscustomobject]@{ ramTotalMb = [Math]::Round($os.TotalVisibleMemorySize / 1KB); ramFreeMb = [Math]::Round($os.FreePhysicalMemory / 1KB); commitLimitMb = [Math]::Round($os.TotalVirtualMemorySize / 1KB); commitFreeMb = [Math]::Round($os.FreeVirtualMemory / 1KB) }',
  '$all = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate)',
  '$by = @{}',
  '$kids = @{}',
  'foreach ($p in $all) { $id = [int]$p.ProcessId; $by[$id] = $p; $pp = [int]$p.ParentProcessId; if (-not $kids.ContainsKey($pp)) { $kids[$pp] = New-Object System.Collections.ArrayList }; [void]$kids[$pp].Add($id) }',
  '$root = ROOT',
  "if ($root -eq 0 -and $by.ContainsKey($PID)) { $id = [int]$by[$PID].ParentProcessId; for ($i = 0; $i -lt 10 -and $by.ContainsKey($id); $i++) { if ($by[$id].Name -eq 'claude.exe') { $root = $id; break }; $id = [int]$by[$id].ParentProcessId } }",
  "if ($root -eq 0 -or -not $by.ContainsKey($root)) { [pscustomobject]@{ machine = $machine } | ConvertTo-Json -Compress -Depth 3; exit 0 }",
  '$ids = New-Object System.Collections.ArrayList',
  '$queue = New-Object System.Collections.Queue',
  '$queue.Enqueue($root)',
  'while ($queue.Count) { $id = $queue.Dequeue(); if ($id -eq $PID -or $ids.Contains($id)) { continue }; [void]$ids.Add($id); if ($kids.ContainsKey($id)) { foreach ($k in $kids[$id]) { if ($by[$k].CreationDate -ge $by[$id].CreationDate) { $queue.Enqueue($k) } } } }',
  '$mem = @{}',
  'foreach ($g in @(Get-Process -Id $ids -ErrorAction SilentlyContinue)) { $mem[$g.Id] = $g }',
  '$out = foreach ($id in $ids) { $p = $by[$id]; $g = $mem[$id]; if ($g) { $c = [string]$p.CommandLine; [pscustomobject]@{ pid = $id; ppid = [int]$p.ParentProcessId; name = [string]$p.Name; cmd = $c.Substring(0, [Math]::Min(300, $c.Length)); mb = [Math]::Round($g.PrivateMemorySize64 / 1MB); wsMb = [Math]::Round($g.WorkingSet64 / 1MB) } } }',
  '[pscustomobject]@{ root = $root; procs = @($out); machine = $machine } | ConvertTo-Json -Compress -Depth 3',
].join('; ')

// Module state. A reload runs the module afresh, and init() picks the
// session's file back up.
let board: Board | null = null
let file = ''
let mainRunning = false
let mainTurnId: string | null = null
let skillSetThisTurn = false
let writeTimer: Timer | null = null
let heartbeat: Timer | null = null
let ticks = 0
let hasWarned = false
let transcriptPath = ''
let memoryPid = 0
let memoryFailures = 0
const tools = new Map<string, ToolRec>()
// What the model calls board_status as: mcp__<plugin>__board_status.
let boardTool = 'mcp__session-board__board_status'
let queueTool = 'mcp__session-board__board_queue'
let planTool = 'mcp__session-board__board_plan'

const now = () => Date.now()

function event(kind: BoardEvent['kind'], text: string, agent?: string) {
  if (board) pushEvent(board, { t: now(), kind, text: clip(text, 200), agent })
}

function notePrs(prs: Omit<PrRec, 'at'>[], agent?: string) {
  if (!board) return
  for (const pr of addPrs(board, prs, now())) event('tool', `PR ${pr.repo} ${pr.host === 'github' ? '#' : '!'}${pr.number}`, agent)
}

// PR ids being looked up or found this load, by org and id. A lookup that
// fails or finds nothing is dropped, so the next command can try again.
const lookedUp = new Set<string>()

// A PR that a command names only by number: which repo it is in comes from
// Azure DevOps, not from the session's remote (the command may have run in
// another repo). Nothing is recorded when the lookup fails.
async function resolvePr($: EngineInterface, lookup: PrLookup, agent?: string) {
  const key = `${lookup.org}#${lookup.id}`
  const argv = adoPrShowArgv(lookup)
  if (!argv || lookedUp.has(key)) return
  lookedUp.add(key)
  let pr: Omit<PrRec, 'at'> | null = null
  try {
    const run = await $.process.run(argv, { timeoutMs: 15_000 })
    pr = run.exitCode === 0 ? adoPrLink(run.stdout, lookup.id) : null
  } finally {
    if (!pr) lookedUp.delete(key)
  }
  if (!pr) return
  notePrs([pr], agent)
  schedule($)
}

function agentName(agentId?: string): string | undefined {
  if (!agentId || !board) return undefined
  return board.agents.find((a) => a.agentId === agentId)?.type ?? 'subagent'
}

async function claudeDir($: EngineInterface): Promise<string> {
  const config = await $.env.get('CLAUDE_CONFIG_DIR')
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || '~'
  return (config || `${home}/.claude`).replace(/\\/g, '/')
}

async function boardDir($: EngineInterface): Promise<string> {
  const explicit = await $.env.get('SESSION_BOARD_DIR')
  if (explicit) return explicit.replace(/\\/g, '/')
  return `${await claudeDir($)}/board`
}

async function flush($: EngineInterface) {
  if (!board || !file) return
  const state = deriveState(board, mainRunning)
  if (state !== board.state) {
    board.state = state
    board.stateSince = now()
  }
  board.tools = [...tools.values()]
  board.agents = trimAgents(board.agents)
  board.updatedAt = now()
  try {
    await $.fs.write(file, JSON.stringify(board, null, 1))
  } catch (err) {
    if (!hasWarned) {
      hasWarned = true
      $.ui.toast(`session-board: cannot write ${file}: ${String(err)}`)
    }
  }
  void showPill($)
}

// wmux's CLI, when the session runs in one of its terminals.
let wmuxCli: { node: string; cli: string; env: Record<string, string> } | null = null
let pillShown: string | null = null
let isPillBusy = false

// A headless claude that a session starts inherits the terminal's variables,
// and must not write over that session's pill.
async function findWmux($: EngineInterface, interactive: boolean): Promise<string | null> {
  wmuxCli = null
  pillShown = null
  const surface = interactive ? await $.env.get('WMUX_SURFACE_ID') : undefined
  const node = await $.env.get('WMUX_NODE')
  const cli = await $.env.get('WMUX_CLI')
  if (!surface) return null
  // WMUX_NODE can be wmux.exe itself, which is Node only with this set.
  const isElectron = await $.env.get('WMUX_NODE_ELECTRON')
  if (node && cli) wmuxCli = { node, cli, env: { WMUX_RPC_TIMEOUT_MS: String(PILL_TIMEOUT_MS), ...(isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) } }
  return surface
}

// Runs the CLI only when the pill changes. A change that comes while it runs,
// is picked up by the next write, at most a heartbeat later; after a failed
// call that waits PILL_RETRY_MS.
async function showPill($: EngineInterface) {
  if (!board || !wmuxCli || isPillBusy) return
  const pill = wmuxPill(board)
  const key = JSON.stringify(pill)
  if (key === pillShown) return
  isPillBusy = true
  let isShown = false
  try {
    const run = await $.process.run(wmuxPillArgv(wmuxCli.node, wmuxCli.cli, pill), { env: wmuxCli.env, timeoutMs: PILL_TIMEOUT_MS + 5_000 })
    isShown = run.exitCode === 0
  } catch {
    // timed out, or wmux's CLI is gone
  }
  if (isShown) {
    pillShown = key
    isPillBusy = false
  } else $.clock.after(PILL_RETRY_MS, () => { isPillBusy = false })
}

// Coalesces bursts of changes into one write.
function schedule($: EngineInterface) {
  if (writeTimer) return
  writeTimer = $.clock.after(WRITE_DELAY_MS, () => {
    writeTimer = null
    void flush($)
  })
}

// The session's transcript. Hooks can't take its path from the classic events,
// as the built-in cc-plugin-sec-default skips a plugin's classic hooks.
// Usually it's under the folder named after the cwd; else it's searched for.
async function findTranscript($: EngineInterface): Promise<string> {
  if (!board) return ''
  const projects = `${await claudeDir($)}/projects`
  const name = `${board.sessionId}.jsonl`
  const guess = `${projects}/${projectDirName(board.cwd)}/${name}`
  if (await $.fs.exists(guess)) return guess
  for (const dir of await $.fs.list(projects)) {
    const path = `${projects}/${dir.name}/${name}`
    if (dir.kind === 'dir' && (await $.fs.exists(path))) return path
  }
  return ''
}

// The title is in the transcript from the first turn on, and changes with
// /rename. Each response's usage there also says which TTL the cache got.
async function readTranscript($: EngineInterface) {
  if (!board) return
  try {
    transcriptPath ||= await findTranscript($)
    if (!transcriptPath) return
    const transcript = await $.fs.read(transcriptPath)
    if (!board) return
    const title = sessionTitleOf(transcript)
    if (title) board.tabTitle = title
    const ttl = cacheTtlOf(transcript)
    if (ttl && board.cache) board.cache.ttl = ttl
  } catch {}
}

// A main-thread request the prompt cache served or was written by. The cache
// entry's lifetime restarts when the request is sent, so `sent` is the start.
function cacheUsed($: EngineInterface, sent: number, usage: ModelUsage) {
  if (!board || usage.cache_read_input_tokens + usage.cache_creation_input_tokens === 0) return
  board.cache = { at: sent, ttl: board.cache?.ttl ?? null }
  schedule($)
}

async function refreshSlow($: EngineInterface) {
  if (!board) return
  try {
    const usage = await $.session.usage()
    board.context = {
      percent: usage.context.percent ?? null,
      tokens: usage.context.tokens ?? null,
      window: usage.context.window,
    }
    // A refresh without a cost keeps the last one, so the next can tell a reset.
    const usd = usage.cost?.usd ?? null
    board.costDay = costDayOf(board.costDay, board.costUsd, usd, board.startedAt, now())
    if (usd !== null) board.costUsd = usd
  } catch {}
  try {
    const git = await $.process.run(['git', 'branch', '--show-current'], { cwd: board.cwd, timeoutMs: 5_000 })
    board.branch = git.exitCode === 0 ? git.stdout.trim() || null : null
  } catch {}
  try {
    board.model = await $.session.model()
  } catch {}
}

// The PID is found on the first sample of each load and passed in after that.
async function sampleMemory($: EngineInterface) {
  if (!board || memoryFailures >= MEMORY_MAX_FAILURES) return
  try {
    const script = PROBE.replace('$root = ROOT', `$root = ${memoryPid}`)
    const run = await $.process.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 20_000 })
    const probe = run.exitCode === 0 ? parseProbe(run.stdout) : null
    const machine = run.exitCode === 0 ? parseMachine(run.stdout, now()) : null
    if (machine && board) board.machine = machine
    const memory = probe && board ? memoryOf(probe, now(), board.memory ?? null) : null
    if (!memory || !board) {
      memoryFailures++
      memoryPid = 0
      return
    }
    memoryFailures = 0
    memoryPid = memory.pid
    board.memory = memory
  } catch {
    memoryFailures++
  }
}

// The engine's own agent list catches completions no event reported.
async function syncAgents($: EngineInterface) {
  if (!board) return
  let infos
  try {
    infos = await $.agent.list()
  } catch {
    return
  }
  for (const info of infos) {
    const status = agentStatusOf(info.status)
    const known = board.agents.find((a) => a.agentId === info.id)
    if (known) {
      if (known.status !== status) {
        known.status = status
        if (status === 'done' || status === 'failed') known.endedAt ??= now()
      }
    } else if (status === 'running' || status === 'idle') {
      board.agents.push({
        key: info.id,
        agentId: info.id,
        type: info.type,
        description: clip(info.description, 120),
        status,
        since: now(),
      })
    }
  }
}

async function tick($: EngineInterface) {
  ticks++
  if (ticks % SLOW_EVERY === 0) await refreshSlow($)
  if (ticks % MEMORY_EVERY === 0) await sampleMemory($)
  if (board?.agents.some((a) => a.status === 'running' || a.status === 'idle')) await syncAgents($)
  if (board) {
    pruneCrons(board, now())
    pruneShells(board, now())
  }
  await flush($)
}

const REMOVE_BATCH = 100 // paths per delete command, well inside Windows' command-line limit

// Deletes status files no session has written for a week. sandboxed/ is left
// alone: the mod doesn't own it, and a session inside a (Linux) sandbox has no
// powershell.exe to delete its mount of it with.
async function pruneOldBoards($: EngineInterface, dir: string, self: string) {
  try {
    const files: { name: string; text: string | null }[] = []
    for (const f of await $.fs.list(`${dir}/sessions`)) {
      if (f.kind === 'dir' || !isBoardFileName(f.name)) continue
      let text: string | null = null
      try {
        text = await $.fs.read(`${dir}/sessions/${f.name}`)
      } catch {}
      files.push({ name: f.name, text })
    }
    const paths = staleBoards(files, self, now()).map((name) => `${dir}/sessions/${name}`)
    for (let i = 0; i < paths.length; i += REMOVE_BATCH) await removeFiles($, paths.slice(i, i + REMOVE_BATCH))
  } catch {}
}

// $.fs has no delete. Only PowerShell: its command checks each file's age
// again right before deleting it, and where it can't run nothing is deleted.
async function removeFiles($: EngineInterface, paths: string[]) {
  try {
    await $.process.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', removeScript(paths)], { timeoutMs: 20_000 })
  } catch {}
}

// skills.json in the board folder, read at each load before the board is
// ready, so a session's first prompt already gets its rules. A missing file
// leaves the default skill rules, and so does a broken one. The answer is the
// lines for the board's events: why a file is unreadable, or one line for
// each part skillRulesOf can't use, so a long list isn't cut short.
let skillRules: SkillRules = DEFAULT_SKILL_RULES

async function loadSkillRules($: EngineInterface, dir: string): Promise<string[]> {
  const path = `${dir}/skills.json`
  try {
    if (!(await $.fs.exists(path))) {
      skillRules = DEFAULT_SKILL_RULES
      return []
    }
    // Windows PowerShell and Notepad can save it with a byte-order mark.
    const ignored: string[] = []
    skillRules = skillRulesOf(JSON.parse((await $.fs.read(path)).replace(/^\u{FEFF}/u, '')), ignored)
    // A file wrong all over still leaves room for the session's own events.
    const shown = ignored.length > 5 ? [...ignored.slice(0, 4), `and ${ignored.length - 4} more`] : ignored
    return shown.map((reason) => `skills.json: ${reason}`)
  } catch (e) {
    skillRules = DEFAULT_SKILL_RULES
    return [`skills.json unreadable, default skill rules apply: ${clip(String(e), 120)}`]
  }
}

// The served dashboard always matches the one this plugin ships.
async function copyDashboard($: EngineInterface, dir: string) {
  try {
    const source = await $.fs.read(`${$.plugin.root}/dashboard/index.html`)
    const target = `${dir}/index.html`
    const current = (await $.fs.exists(target)) ? await $.fs.read(target) : null
    if (current !== source) await $.fs.write(target, source)
  } catch {}
}

async function init($: EngineInterface, cwd: string, interactive: boolean, reason: string) {
  const dir = await boardDir($)
  const id = await $.session.id()
  file = `${dir}/sessions/${id}.json`
  const skillsNotes = await loadSkillRules($, dir)

  // A reload of this module mid-session keeps what the file already says.
  let previous: Board | null = null
  try {
    if (await $.fs.exists(file)) previous = JSON.parse(await $.fs.read(file)) as Board
  } catch {}

  board = previous && previous.state !== 'ended' ? previous : freshBoard(id, cwd, now())
  // `claude --resume` keeps the session id and its cost carries on from the
  // ended board (checked in #63), so the day baseline carries on too, or today
  // would count it all. /clear never gets here: it gives the session a new id.
  if (previous && board !== previous) {
    board.costUsd = previous.costUsd ?? null
    // A file from older hooks has no baseline: what it had counts as spent
    // today only if it started today.
    board.costDay = previous.costDay ?? (typeof previous.costUsd === 'number'
      ? { day: localDay(now()), usd: localDay(previous.startedAt) === localDay(now()) ? 0 : previous.costUsd }
      : null)
  }
  board.cwd = cwd
  board.interactive = interactive
  try {
    board.wmux = await findWmux($, interactive)
  } catch {}
  board.tools = []
  board.prs ??= []
  board.tabTitle ??= null
  board.cache ??= null
  board.memory ??= null
  board.machine ??= null
  board.crons ??= []
  board.shells ??= []
  board.messages ??= []
  board.done ??= null
  board.plan ??= null
  transcriptPath = ''
  memoryPid = 0
  memoryFailures = 0
  board.waiting = planWaiting(board)
  if (board.state === 'running') board.state = 'idle'
  mainRunning = false
  tools.clear()
  try {
    const repo = await $.session.repo()
    board.repo = repo ? { name: repo.name, root: repo.root, remote: repo.remote } : null
  } catch {}
  event('session', previous && previous.state !== 'ended' ? 'board reloaded' : reason)
  for (const note of skillsNotes) event('session', note)

  try {
    boardTool = (await $.tool.register({ ...BOARD_STATUS_TOOL, isDeferred: false })).tool
  } catch {}
  try {
    // Deferred: only planning sessions need it, so it costs the rest nothing.
    queueTool = (await $.tool.register({ ...BOARD_QUEUE_TOOL, isDeferred: true })).tool
  } catch {}
  try {
    // Deferred too: only orchestrating sessions publish a plan.
    planTool = (await $.tool.register({ ...BOARD_PLAN_TOOL, isDeferred: true })).tool
  } catch {}
  await copyDashboard($, dir)
  void pruneOldBoards($, dir, id)
  await refreshSlow($)
  await readTranscript($)
  await flush($)
  void sampleMemory($).then(() => schedule($))

  heartbeat?.cancel()
  heartbeat = $.clock.every(HEARTBEAT_MS, () => void tick($))
}

async function ensure($: EngineInterface): Promise<Board | null> {
  if (board) return board
  try {
    // After /clear, session.end has run and no session.start follows.
    await init($, await $.session.cwd(), true, 'session cleared')
  } catch {}
  return board
}

// The board's own tool: the model says the task it was started with is done.
async function boardStatusCalled($: EngineInterface, input: Record<string, unknown>): Promise<string> {
  const b = await ensure($)
  if (!b) return 'The board is not running in this session; nothing recorded.'
  const before = b.progress
  const reply = boardStatus(b, input, now())
  if (input.status === 'done' && b.done) event('turn', `done${b.done.note ? `: ${b.done.note}` : ''}`)
  else if (input.status === 'working') event('turn', 'working again')
  // A skill may repeat the same report; only a change goes on the timeline.
  if (b.progress && (!before || progressText(b.progress) !== progressText(before))) event('turn', `progress: ${progressText(b.progress)}`)
  schedule($)
  return reply
}

// The board's plan tool: a planning session shows its plan of work items.
async function boardPlanCalled($: EngineInterface, input: Record<string, unknown>): Promise<string> {
  const b = await ensure($)
  if (!b) return 'The board is not running in this session; nothing recorded.'
  const reply = boardPlan(b, input, now())
  event('turn', b.plan ? `plan: ${b.plan.items.length} items${b.plan.gate ? ', waiting for the go' : ''}` : 'plan removed')
  schedule($)
  return reply
}

// The board's read-only tool: the work items queued or in progress, for planning sessions.
async function boardQueueCalled($: EngineInterface, input: Record<string, unknown>): Promise<string> {
  let dir: string
  try {
    dir = await boardDir($)
  } catch {
    return 'The board is not available in this session.'
  }
  const readJson = async (path: string): Promise<unknown> => {
    try {
      return JSON.parse(await $.fs.read(path)) as unknown
    } catch {
      return null // missing, or caught mid-write
    }
  }
  const queue = (await $.fs.exists(`${dir}/queue.json`)) ? await readJson(`${dir}/queue.json`) : null
  const boards: unknown[] = []
  try {
    for (const f of await $.fs.list(`${dir}/sessions`)) {
      if (f.kind !== 'dir' && f.name.endsWith('.json')) boards.push(await readJson(`${dir}/sessions/${f.name}`))
    }
  } catch {}
  const project = typeof input.project === 'string' ? input.project : ''
  return plannedWork(queue, boards, board?.sessionId ?? '', now(), project)
}

function setWaiting($: EngineInterface, waiting: Waiting) {
  if (!board) return
  board.waiting = waiting
  event('waiting', `${waiting.kind}: ${waiting.detail}`)
  schedule($)
}

function setSkill(name: string, args: string) {
  if (!board || !name) return
  board.activeSkill = name
  if (!skillSetThisTurn || !board.skill) {
    // The work item comes from the whole args; only the stored copy is clipped.
    board.skill = { name, args: clip(args, 200), at: now() }
    skillSetThisTurn = true
    board.workItem = skillWorkItem(name, args, skillRules) ?? board.workItem
  }
  event('skill', `${name} ${args}`)
}

async function startSession($: EngineInterface, cwd: string, interactive: boolean) {
  try {
    await init($, cwd, interactive, 'session started')
  } catch {}
}

async function endSession($: EngineInterface, reason: string) {
  if (!board) return
  heartbeat?.cancel()
  heartbeat = null
  writeTimer?.cancel()
  writeTimer = null
  mainRunning = false
  board.state = 'ended'
  board.endReason = reason
  board.waiting = null
  for (const a of board.agents) if (a.status === 'running' || a.status === 'idle') a.status = 'done'
  board.crons = [] // session-scoped jobs end with the session
  board.shells = []
  tools.clear()
  event('session', `ended (${reason})`)
  await flush($)
  board = null
}

async function turnStarted($: EngineInterface, text: string) {
  const b = await ensure($)
  if (!b) return
  mainRunning = true
  mainTurnId = null
  skillSetThisTurn = false
  const handback = /^\s*<(agent-message|task-notification)[\s>]/.test(text)
  // A housekeeping command such as /rename tends to the session: it is no new
  // task, no turn of work and no reply, so it leaves the board as it was.
  const slash = handback || crossSessionMessage(text) ? null : slashCommand(text)
  if (slash && housekeepingCommand(slash.name)) {
    event('session', `/${slash.name} ${slash.args}`.trim())
    notePrs(prLinksOf(text))
    schedule($)
    return
  }
  b.turns++
  b.waiting = null
  const fired = cronFired(b, text, now())
  if (fired) event('turn', `${fired.human} fired`)
  // Another session's message or a notice about one: not the person's prompt.
  const fromPeer = crossSessionMessage(text)
  const notice = fromPeer ? null : peerNotice(text)
  if (fromPeer) {
    messageReceived(fromPeer)
  } else if (notice) {
    event('message', `${notice.kind} notice${notice.peer ? ` from ${notice.peer}` : ''}`)
  } else if (handback) {
    // A subagent reporting back, not the person: keep the prompt as it was.
    const from = text.match(/^\s*<[^>]*\sfrom="([^"]*)"/)?.[1]
    const shell = shellReported(b, text)
    event(shell ? 'tool' : 'agent', shell ? `background done: ${shell.summary}` : `report from ${agentName(from) ?? 'a subagent'}`)
    notePrs(prLinksOf(text), agentName(from))
  } else if (text.trim()) {
    const shown = slash ? `/${slash.name} ${slash.args}`.trim() : text
    b.prompt = clipLines(shown, 600)
    b.promptAt = now()
    event('prompt', promptLine(shown))
    if (slash) {
      // Another command is a new task: the last one's progress report no longer
      // holds. A job firing the running skill again (a /loop tick) keeps it.
      if (!fired && slash.name !== b.skill?.name) b.progress = null
      setSkill(slash.name, slash.args)
    }
    // The person replied, which answers a plan waiting for their go.
    if (b.plan?.gate) b.plan.gate = null
    // A prompt after done leaves done standing: the task is the model's to
    // reopen with board_status "working", the activity is ours.
    notePrs(prLinksOf(text))
    // A slash command's work item is the skill's (setSkill above): a "#1234"
    // in /code-review's args is a PR.
    if (!slash) b.workItem = workItemOf(shown, false) ?? b.workItem
  }
  schedule($)
}

// A message from another session, from `session.receive` (it can arrive inside
// a running turn) or from the turn it starts; whichever comes second is a duplicate.
function messageReceived(m: { fromName: string; address: string; body: string }) {
  if (!board) return
  const rec = { t: now(), dir: 'in' as const, peer: m.fromName, text: m.body, ...(m.address ? { address: m.address } : {}) }
  if (addMessage(board, rec)) event('message', `from ${m.fromName}: ${m.body}`)
}

// A message this session sent, once delivered. Messages to its own subagents
// and teammates are left out.
async function messageSent($: EngineInterface, to: string, text: string, agentId?: string) {
  const b = await ensure($)
  const target = b ? sendTarget(b, to) : null
  if (!b || !target) return
  const agent = agentName(agentId)
  const rec = { t: now(), dir: 'out' as const, peer: target.peer, text, ...(target.address ? { address: target.address } : {}), ...(agent ? { agent } : {}) }
  if (addMessage(b, rec)) event('message', `to ${target.peer}: ${text}`, agent)
  schedule($)
}

type TurnEnd = { agentId?: string; turnId: string; isAborted: boolean; reason: string; durationMs: number }

async function turnCompleted($: EngineInterface, e: TurnEnd) {
  if (!board) return
  const secs = Math.round(e.durationMs / 1000)
  if (e.agentId) {
    const agent = board.agents.find((a) => a.agentId === e.agentId)
    if (agent) {
      agent.status = e.isAborted || e.reason === 'error' ? 'failed' : 'done'
      agent.endedAt = now()
      event('agent', `${agent.type} ${agent.status === 'done' ? 'finished' : 'stopped'} (${secs}s)`)
    }
  } else if (!mainTurnId || e.turnId === mainTurnId) {
    mainRunning = false
    // A plan waiting for the go keeps the session waiting on the person.
    board.waiting = planWaiting(board)
    event('turn', e.isAborted ? 'interrupted' : `turn done in ${secs}s`)
    await refreshSlow($)
    await readTranscript($)
  }
  schedule($)
}

function agentSpawned($: EngineInterface, rec: AgentRec) {
  if (!board) return
  board.agents = board.agents.filter((a) => a.key !== rec.key)
  board.agents.push(rec)
  event('agent', `${rec.type} started: ${rec.description}`)
  schedule($)
}

// Records a tool call as it starts; returns its id for toolEnded.
async function toolStarted($: EngineInterface, tool: string, input: Record<string, unknown>, toolUseId: string | undefined, agentId: string | undefined) {
  const b = await ensure($)
  if (!b) return null
  const id = toolUseId || `${tool}:${now()}:${Math.random()}`
  const rec: ToolRec = { id, tool: toolLabel(tool), summary: summarize(tool, input), agentId, since: now() }
  tools.set(id, rec)

  if (agentId) {
    const agent = b.agents.find((a) => a.agentId === agentId)
    if (agent) {
      agent.lastTool = rec.summary ? `${rec.tool} · ${rec.summary}` : rec.tool
      if (agent.status === 'idle') agent.status = 'running'
    }
  }
  if (tool === 'Skill' && !agentId) setSkill(String(input.skill ?? ''), String(input.args ?? ''))
  if (tool === 'AskUserQuestion') setWaiting($, { kind: 'question', detail: rec.summary, tool, since: now() })
  if (tool === 'ExitPlanMode') setWaiting($, { kind: 'plan', detail: 'plan ready for approval', tool, since: now() })
  if (!QUIET_TOOLS.has(tool) && tool !== 'Skill' && tool !== 'Agent') {
    event('tool', rec.summary ? `${rec.tool} · ${rec.summary}` : rec.tool, agentName(agentId))
  }
  schedule($)
  return rec
}

function toolEnded($: EngineInterface, rec: ToolRec, tool: string, outcome: 'ok' | 'denied' | 'failed', prs: Omit<PrRec, 'at'>[], statuses: PrStatus[] = []) {
  tools.delete(rec.id)
  if (board) toolEndSeen(board, rec.agentId, now())
  notePrs(prs, agentName(rec.agentId))
  for (const status of board ? statuses : []) {
    for (const { pr, word } of markPrs(board!, status, now())) {
      event('tool', `PR ${pr.repo} ${pr.host === 'github' ? '#' : '!'}${pr.number} ${word}`, agentName(rec.agentId))
    }
  }
  if (outcome === 'denied') event('error', `${rec.tool} denied`, agentName(rec.agentId))
  if (outcome === 'failed') event('error', `${rec.tool} failed${rec.summary ? `: ${rec.summary}` : ''}`, agentName(rec.agentId))
  if (board?.waiting?.tool === tool) board.waiting = null
  schedule($)
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await startSession($, e.cwd, e.isInteractive)
    return result
  })

  on('session.end', async ($, e, next) => {
    await endSession($, e.reason)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    // A subagent's run, or a message to one: its prompt isn't the person's,
    // and its turn id would hide the main turn's end.
    if (e.agentId !== undefined) return next(e)
    await turnStarted($, e.text)
    const result = await next(e)
    mainTurnId = result.turnId
    return result
  })

  // Another session's message, as it reaches this one: also while a turn runs,
  // where no turn.start shows it. Only the main conversation's.
  on('session.receive', async ($, e, next) => {
    const result = await next(e)
    if (!e.agentId && result.consumed === undefined) {
      const m = crossSessionMessage(result.text) ?? crossSessionMessage(e.text)
      if (m && (await ensure($))) {
        messageReceived(m)
        schedule($)
      }
    }
    return result
  }).catch(($, e, next) => next(e)) // the board only observes: on failure the delivery goes on

  on('session.send', async ($, e, next) => {
    const result = await next(e)
    if (result.isDelivered) await messageSent($, e.to, e.text, e.agentId)
    return result
  }).catch(($, e, next) => next(e)) // the board only observes: on failure the send goes on

  on('turn.complete', async ($, e, next) => {
    await turnCompleted($, e)
    return next(e)
  })

  // Settings hooks run beneath modules, so after next() Intelligent Terminal's
  // own Stop hook has marked the tab idle, and this Attention replaces it.
  // Outside Intelligent Terminal wtcli is missing or refuses; that's ignored.
  on('classic.Stop', async ($, e, next) => {
    const result = await next(e)
    if (board && waitsForOrchestrator(board)) {
      await $.process
        .run(wtAttentionArgv(), { stdin: wtAttentionInput(e.session_id, e.cwd, ORCHESTRATOR_WAIT), timeoutMs: 5_000 })
        .catch(() => {})
    }
    return result
  }).catch(($, e, next) => next(e)) // the board only observes: on failure the stop goes on

  // Claude Code's own idle reminder would put its generic text over the wait.
  on('classic.Notification', async ($, e, next) =>
    next(board && waitsForOrchestrator(board) && e.notification_type === 'idle_prompt' ? { ...e, message: ORCHESTRATOR_WAIT } : e),
  ).catch(($, e, next) => next(e))

  // A model request; it streams, so the hook forwards the chunks as they come.
  // The main thread's chunks also move lastStepAt on, which the heartbeat writes.
  on('turn.step', async function* ($, e, next) {
    const sent = now()
    const seen = () => {
      if (board) stepSeen(board, e.agentId, now())
    }
    seen()
    const result = yield* (e.agentId ? next(e) : streamed(next(e), seen))
    try {
      if (!e.agentId && result.usage) cacheUsed($, sent, result.usage)
    } catch {}
    return result
  }).catch(async function* ($, e, next) {
    // The board only observes: on failure the request goes on. Once next has
    // been called, the failure can be the model stream's own, and there next(e)
    // would send the request again after its first chunks were shown (#73), so
    // the hook steps aside and the failure goes on as it would without the board.
    if (next.called) throw new Error(next.error.message ?? 'turn.step failed')
    return yield* next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const result = await next(e)
    if (result.deny === undefined) {
      agentSpawned($, {
        key: result.agentId ?? e.tool_use_id,
        agentId: result.agentId,
        type: e.subagentType,
        description: clip(e.description, 120),
        status: 'running',
        since: now(),
      })
    }
    return result
  }).catch(($, e, next) => next(e)) // the board only observes: on failure the call goes on

  on('tool.call', async ($, e, next) => {
    if (e.tool === boardTool || e.tool === queueTool || e.tool === planTool) {
      const input = e as unknown as Record<string, unknown>
      const result = e.tool === boardTool ? await boardStatusCalled($, input)
        : e.tool === queueTool ? await boardQueueCalled($, input) : await boardPlanCalled($, input)
      if (board) toolEndSeen(board, e.agentId, now()) // the heartbeat writes it
      return { result }
    }
    const rec = await toolStarted($, e.tool, e as unknown as Record<string, unknown>, e.tool_use_id, e.agentId)
    if (!rec) return next(e)
    let outcome: 'ok' | 'denied' | 'failed' = 'failed'
    let prs: Omit<PrRec, 'at'>[] = []
    let statuses: PrStatus[] = []
    try {
      const result = await next(e)
      outcome = result.deny !== undefined ? 'denied' : result.isError ? 'failed' : 'ok'
      const input = e as unknown as Record<string, unknown>
      if (outcome === 'ok' && board) {
        const line = cronToolDone(board, e.tool, input, result.result, now()) ?? shellToolDone(board, e.tool, input, result.result, e.tool_use_id, now(), e.agentId)
        if (line) event('tool', line, agentName(e.agentId))
      }
      if (outcome === 'ok' && scansForPrs(e.tool, input)) {
        const found = prsOfTool(e.tool, input, result.text ?? '', board?.repo?.remote ?? null)
        prs = found.prs
        // Fire and forget: the lookup never holds up the tool call.
        if (found.lookup) void resolvePr($, found.lookup, agentName(e.agentId)).catch(() => {})
        statuses = prStatusesOf(e.tool, input, result.text ?? '')
      }
      return result
    } finally {
      toolEnded($, rec, e.tool, outcome, prs, statuses)
    }
  }).catch(($, e, next) => next(e)) // the board only observes: on failure the call goes on
}
