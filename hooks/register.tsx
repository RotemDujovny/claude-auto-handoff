import type { EngineInterface, Register, Timer } from 'claude-code'
import { assembleBrief, briefPrompt, extractFacts, isValidBrief, markUnverifiedFigures, sessionBriefPrompt } from './brief.ts'
import { chainOf, parseBrief, renderPage, viewerLink, withHeader } from './viewer.ts'
import type { Entry } from './viewer.ts'
import { LAUNCH_JS, SERVER_JS, parseAddress } from './server.ts'
import { isSpinning, panelTree } from './panel.tsx'
import type { Line, Panel } from './panel.tsx'
import { BRIEF_DIR, DEFAULTS, LAST_RESORT_INSTRUCTIONS, MIN_HEADROOM, SEED_PREFIX, TEMPLATES, expand, k, linkify, parseConfig, short } from './config.ts'
import type { Config, TemplateKey } from './config.ts'

// At the soft threshold (checked at turn end) the mod asks the session itself to write the brief's
// judgment sections to a file; on the next turn end it reads them. Past the hard threshold there is
// no room for that, and Sonnet writes them instead (as it does when the file is missing or
// invalid). Then the mod runs /clear and seeds the fresh session with a pointer to the brief. Interactive terminal sessions only: where a
// wrapper pipes the session and owns the context limit (DISABLE_AUTO_COMPACT), the mod only logs.

let cfg: Config = DEFAULTS
// Origins the engine stamps on a prompt the person sent; the seed arrives as { kind: 'plugin' }.
const USER_ORIGINS = new Set(['composer', 'bridge'])
// Rough chars-per-token for tool output, used to project the next request's size.
const CHARS_PER_TOKEN = 4
// The panel above the prompt (panel.tsx) is the whole UI. No status entry: the host draws one
// as "⚠ auto-handoff:", which reads as an error.
const LOG = `~/${BRIEF_DIR}/auto-handoff.log`

// problem: why the brief is facts only, when no judgment text was usable.
type Pending = { oldSession: string; briefPath: string; tokens: number; chain: string; link: string; problem?: string }



// Module variables survive /clear; $.state does not.
let pending: Pending | undefined
let inFlight = false
let seededSession: string | undefined
let floor: number | undefined
let unattended = 0 // handoffs since the user last typed a prompt
let pausedSession: string | undefined
// The handoff the fresh session came from, until its first request is measured and shown on the panel.
let handedFrom: { session: string; tokens: number; link: string; problem?: string } | undefined
// The seeded session's place in its chain of handoffs, for its own brief's header. Also kept in
// the store as lineage:<session>, because a hot reload resets module variables: a session seeded
// before a reload would otherwise start a new chain when it hands off.
type Lineage = { from: string; chain: string; depth?: number }
let lineage: Lineage | undefined
// Tokens added since the last response measured the context: tool results and the
// response's own output. turn.complete alone missed a turn whose reads jumped from 63k
// straight past the window, because the request that would have measured it failed.
let unmeasured = 0
// The session whose tool call the gate refused. The refusal tells the model a handoff is coming,
// so one must follow even when the next response measures under the threshold: the gate counts
// tool output at CHARS_PER_TOKEN, which ran high in a live test (projected 83.7k, measured 72.5k)
// and left a session that stopped working with no handoff.
let gated: string | undefined
// From the latest SessionStart; /clear starts a new transcript file.
let transcriptPath: string | undefined

// Windows sets USERPROFILE, not HOME. With HOME unset, every path built on it began with
// "undefined/", which $.fs resolves under the session's working directory: briefs, templates
// and pages landed inside the user's project.
async function homeDir($: EngineInterface): Promise<string | undefined> {
  return (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
}

// On Windows the log's `sh -c` append must not run at all. Where `sh` is missing they fail, but on some
// machines the command text reaches cmd instead, whose `mkdir` makes a folder of every word:
// `$1`, `if`, `then`, `nohup` and a file named `$5`, left in the session's working folder (#4).
// Asked once: the platform does not change within a process.
let windows: boolean | undefined
async function isWindows($: EngineInterface): Promise<boolean> {
  if (windows === undefined) {
    try { windows = (await $.session.info()).platform === 'windows' } catch { return false }
  }
  return windows
}

async function log($: EngineInterface, line: string) {
  try {
    const path = `${await homeDir($)}/${BRIEF_DIR}/auto-handoff.log`
    const stamped = `${new Date().toISOString()} ${line}`
    // Where there is a `sh`, append: an append is atomic, so concurrent sessions and the viewer
    // server (which appends its own output here) never drop each other's lines.
    if (!await isWindows($)) try {
      const { exitCode } = await $.process.run(['sh', '-c', 'mkdir -p "$(dirname "$2")" && printf "%s\\n" "$1" >> "$2"', 'sh', stamped, path])
      if (exitCode === 0) return
    } catch {}
    // Windows has no `sh`. $.fs has no append, so the log is read and rewritten: two lines logged
    // at the same instant can lose one. It keeps the last ~500 KB, cut at a line, so a read never
    // hits $.fs's 4 MiB cap.
    const old = await $.fs.read(path).catch(() => '')
    const kept = typeof old !== 'string' ? '' : old.length > 1_000_000 ? old.slice(old.indexOf('\n', old.length - 500_000) + 1) : old
    await $.fs.write(path, `${kept}${stamped}\n`)
  } catch {}
}


const readText = async ($: EngineInterface, path: string) => {
  try {
    const text = await $.fs.read(path)
    if (typeof text === 'string' && text.trim()) return text
  } catch {}
  return undefined
}
const shipped = ($: EngineInterface, key: TemplateKey) => `${$.plugin.root}/templates/${TEMPLATES.find(t => t[0] === key)![1]}`

// The template file at its configured path, else the default the mod ships, else ''.
async function template($: EngineInterface, key: TemplateKey): Promise<string> {
  return await readText($, expand(cfg[key], await homeDir($) ?? '')) ?? await readText($, shipped($, key)) ?? ''
}

// A new session writes each template to its path if nothing is there yet, so the files exist
// to be edited. A file the user wrote is never touched.
async function writeMissingTemplates($: EngineInterface) {
  const home = await homeDir($) ?? ''
  for (const [key] of TEMPLATES) {
    const path = expand(cfg[key], home)
    try { await $.fs.read(path); continue } catch {}
    const text = await readText($, shipped($, key))
    if (!text) { await log($, `template default unreadable ${shipped($, key)}`); continue }
    try { await $.fs.write(path, text) } catch (err) { await log($, `template write failed ${path} ${String(err)}`) }
  }
}

// The viewer server's address: the Tailscale host resolved to this machine's IPv4, or localhost
// when Tailscale is missing, logged out or has no address, so the link still opens on this machine.
async function serveAddress($: EngineInterface): Promise<{ host: string; port: string } | undefined> {
  const addr = cfg.viewer ? parseAddress(cfg.viewer) : undefined
  if (!addr || addr.host !== 'tailscale') return addr
  const local = { host: '127.0.0.1', port: addr.port }
  try {
    const { exitCode, stdout } = await $.process.run(['tailscale', 'ip', '-4'])
    const ip = stdout.trim().split('\n')[0]?.trim()
    return exitCode === 0 && ip ? { host: ip, port: addr.port } : local
  } catch {
    return local
  }
}

let lastServeTry = 0
// Writes `text` to `path` unless it is already there, so a running server's file is left alone.
async function writeIfChanged($: EngineInterface, path: string, text: string) {
  if (await $.fs.read(path).catch(() => undefined) !== text) await $.fs.write(path, text)
}

// Starts the server detached through LAUNCH_JS, so the pages stay served after this session
// exits: a brief's link is opened later, often from a phone, long after the handoff. When a
// server already holds the port, the new child exits at once, so a launch is safe to repeat.
// Its output goes to the mod's log. Both scripts run from files: a script passed as an argument
// could meet cmd on Windows, where `node` can be a .cmd shim. Answers whether the launch ran;
// when `node` is missing it did not, and the link falls back to the local file.
async function launchServer($: EngineInterface, pagesDir: string, addr: { host: string; port: string }): Promise<boolean> {
  try {
    const dir = `${await homeDir($)}/${BRIEF_DIR}`
    await writeIfChanged($, `${dir}/server.js`, SERVER_JS)
    await writeIfChanged($, `${dir}/launch.js`, LAUNCH_JS)
    const { exitCode, stderr } = await $.process.run(['node', `${dir}/launch.js`, `${dir}/server.js`, pagesDir, addr.host, addr.port, `${dir}/auto-handoff.log`])
    if (exitCode === 0) return true
    await log($, `viewer server failed exit=${exitCode} ${stderr.trim().slice(0, 300)}`)
  } catch (err) {
    await log($, `viewer server failed ${String(err)}`)
  }
  return false
}

// Brings the server back if it died (a reboot, a crash). Called on startup and after each turn,
// at most once in five minutes. Sessions with the kill switches set serve too: the switches stop
// handoffs, and serving old briefs is not one.
async function keepServing($: EngineInterface) {
  if (Date.now() - lastServeTry < 300_000) return
  lastServeTry = Date.now()
  const addr = await serveAddress($)
  const home = await homeDir($)
  if (addr && home) await launchServer($, `${home}/${BRIEF_DIR}/pages`, addr)
}

/** Writes the page of every brief in sessionId's chain, so each page lists the whole chain. */
async function writeChainPages($: EngineInterface, briefDir: string, pagesDir: string, sessionId: string): Promise<void> {
  const own = await $.fs.read(`${briefDir}/${sessionId}.md`)
  if (typeof own !== 'string') return
  const all: Entry[] = []
  for (const f of await $.fs.list(briefDir)) {
    if (f.kind !== 'file' || !f.name.endsWith('.md')) continue
    const id = f.name.slice(0, -3)
    try {
      const text = await $.fs.read(`${briefDir}/${f.name}`)
      if (typeof text !== 'string') continue
      const { header, body } = parseBrief(text)
      all.push({ id, header, body })
    } catch {}
  }
  const chain = chainOf(all, sessionId)
  for (const e of chain) await $.fs.write(`${pagesDir}/${e.id}.html`, renderPage(e, chain))
}

// Writes the pages for sessionId's chain and makes sure the server is up. Returns the page's
// link, or '' when the pages could not be written. Never throws: the viewer is not the handoff.
async function viewer($: EngineInterface, briefDir: string, pagesDir: string, sessionId: string): Promise<string> {
  try {
    // $.fs.write creates pagesDir, so no `mkdir`: a subprocess Windows can't run.
    await writeChainPages($, briefDir, pagesDir, sessionId)
    const addr = await serveAddress($)
    const served = addr && await launchServer($, pagesDir, addr)
    return viewerLink(served ? addr : undefined, pagesDir, sessionId)
  } catch (err) {
    await log($, `viewer error session=${sessionId} ${String(err)}`)
    return ''
  }
}

async function storedLineage($: EngineInterface, sessionId: string): Promise<Lineage | undefined> {
  try {
    const v = await $.store.get(`lineage:${sessionId}`) as Partial<Lineage> | undefined
    return typeof v?.from === 'string' && typeof v.chain === 'string' ? { from: v.from, chain: v.chain, depth: typeof v.depth === 'number' ? v.depth : undefined } : undefined
  } catch {
    return undefined
  }
}

// The session-written judgment text; a prompt asks for it at the soft threshold.
const sessionFile = (home: string | undefined, sessionId: string) => `${home}/${BRIEF_DIR}/${sessionId}.session.txt`

// The numbers and facts the brief carries, shared by the session's prompt and the final brief.
async function buildFacts($: EngineInterface, sessionId: string, tokens: number, threshold: number) {
  const own = sessionId === seededSession && lineage ? lineage : await storedLineage($, sessionId)
  const messages = await $.session.messages()
  const facts = extractFacts(messages, cfg.ignoreFiles)
  const { base, source } = await configured($)
  const soft = await thresholdFor($, sessionId)
  facts.handoffTokens = tokens
  facts.threshold = threshold
  facts.thresholdSource = (soft > base ? `${source} (${k(base)}), raised to leave ${k(MIN_HEADROOM)} above the starting size` : source) + (threshold > soft ? ', plus the hardThreshold margin' : '')
  if (sessionId === seededSession && floor !== undefined) facts.seededSessionStartSize = floor
  facts.unattendedCount = unattended
  // A session with no lineage starts its chain. One seeded before depth existed stays unknown.
  const depth = own ? own.depth : 1
  if (depth !== undefined) facts.depth = depth
  return { own, messages, facts, depth }
}

// fromSession: the session was asked to write its brief to sessionFile; its text is used when it
// is valid, else Sonnet writes the judgment sections from the transcript.
async function handoff($: EngineInterface, sessionId: string, tokens: number, threshold: number, fromSession = false) {
  try {
    // The figures in the session's file came from the prompt, so the checks use those.
    const asked = fromSession ? await $.store.get(`writing:${sessionId}`) as { tokens?: number; threshold?: number } | undefined : undefined
    if (typeof asked?.tokens === 'number' && typeof asked.threshold === 'number') { tokens = asked.tokens; threshold = asked.threshold }
    const { own, messages, facts, depth } = await buildFacts($, sessionId, tokens, threshold)
    const briefTemplate = await template($, 'briefTemplate')
    let text = fromSession ? await readText($, sessionFile(await homeDir($), sessionId)) ?? '' : ''
    let writer: 'session' | 'fallback' = 'session'
    if (text && !isValidBrief(text, briefTemplate)) {
      await log($, `session brief invalid session=${sessionId}; asking sonnet`)
      text = ''
    } else if (fromSession && !text) await log($, `session brief missing session=${sessionId}; asking sonnet`)
    let problem: string | undefined
    if (!text) {
      writer = 'fallback'
      const result = await $.model.complete({
        model: 'sonnet',
        system: 'You summarize coding sessions into precise handoff briefs.',
        prompt: briefPrompt(messages, facts, briefTemplate),
        maxTokens: 4_000,
        timeoutMs: 60_000,
      })
      // A failed, empty or sectionless reply falls back to the facts.
      text = result.isAnswered ? result.text : ''
      problem = !result.isAnswered ? result.reason : !text.trim() ? 'empty' : !isValidBrief(text, briefTemplate) ? 'no-sections' : undefined
      if (problem) await log($, `sonnet brief unusable session=${sessionId} reason=${problem}; using facts-only brief`)
    }
    const checked = markUnverifiedFigures(text, facts)
    if (!problem && checked.flagged.length) await log($, `brief figures not in Handoff Numbers session=${sessionId}: ${checked.flagged.join(', ')}`)
    const home = await homeDir($)
    const cwd = await $.session.cwd()
    const brief = assembleBrief({
      sessionId,
      // Claude Code keeps transcripts under the cwd with every non-alphanumeric character as '-'.
      transcript: transcriptPath ?? `~/.claude/projects/${cwd.replace(/[^a-zA-Z0-9]/g, '-')}/${sessionId}.jsonl`,
      instructions: await template($, 'instructionsTemplate') || LAST_RESORT_INSTRUCTIONS,
      writer,
    }, facts, problem ? undefined : checked.text)
    const briefDir = `${home}/${BRIEF_DIR}`
    const briefPath = `${briefDir}/${sessionId}.md`
    const pagesDir = `${briefDir}/pages`
    const chain = own?.chain ?? sessionId
    const header = { from: own?.from, chain, depth: depth !== undefined ? String(depth) : undefined, tokens: String(tokens), at: new Date().toISOString(), cwd }
    await $.fs.write(briefPath, withHeader(header, brief))
    const link = await viewer($, briefDir, pagesDir, sessionId)
    pending = { oldSession: sessionId, briefPath, tokens, chain, link, problem }
    steps($, [briefStep(problem), { mark: 'spin', text: 'clearing' }])
    await $.store.set(`fired:${sessionId}`, problem ? `clearing-facts-only:${problem}` : 'clearing')
    await log($, `brief written ${briefPath} (${brief.length} chars); queueing /clear`)
    void seedAfterClear($)
    $.command.run({ command: 'clear' }).catch(async (err: unknown) => {
      pending = undefined
      // fired stays 'clearing', so this session does not try again; it carries on as it is.
      failed($, '/clear was rejected', `this session keeps going; the brief is at ${briefPath}`)
      await log($, `clear rejected ${String(err)}`)
    })
  } catch (err) {
    pending = undefined
    // fired stays 'briefing', which tryHandoff treats as an orphan: the next turn tries again.
    failed($, 'no brief written', 'this session keeps going and tries again after the next turn')
    await log($, `handoff error session=${sessionId} ${String(err)}; no clear`)
  }
}

// Shared by turn.complete, turn.step and session.compact: the fired, kill-switch and loop-guard
// checks, then the handoff itself. Returns true when a handoff started. asSession (soft threshold,
// turn.complete only): ask the session to write its brief, and do the handoff on the next turn end.
// A session in 'session-writing' state is past the soft step: this call finishes its handoff,
// reading its file when there is one.
async function tryHandoff($: EngineInterface, sessionId: string, tokens: number, threshold: number, via: string, asSession = false): Promise<boolean> {
  const fired = await $.store.get(`fired:${sessionId}`)
  const writing = fired === 'session-writing'
  if (writing && asSession) return false
  // Every caller checks inFlight first, so a 'briefing' marker seen here is an orphan: the
  // module reloaded mid-handoff and the brief never landed. Retry instead of going quiet.
  if (fired === 'briefing') await log($, `stale briefing marker session=${sessionId} (mod reloaded mid-handoff); retrying`)
  else if (fired && !writing) return false

  const pane = await paneVar($)
  if (pane) {
    await $.store.set(`fired:${sessionId}`, 'skipped-pane')
    await log($, `skip session=${sessionId} tokens=${tokens} reason=${pane} set`)
    return false
  }

  // Not marked fired: once the user types, the next turn can hand off.
  if (!writing && unattended >= cfg.maxUnattended) {
    if (pausedSession !== sessionId) {
      pausedSession = sessionId
      await log($, `loop guard session=${sessionId}: ${unattended} handoffs with no user prompt; paused until one`)
      showPanel($, { header: { mark: 'warn', text: `auto-handoff paused after ${unattended} handoffs in a row` }, steps: [{ mark: 'warn', text: 'send a message to resume' }], sticky: true },
        `paused after ${unattended} handoffs in a row: send a message to resume`)
    }
    return false
  }
  if (!writing) unattended++

  gated = undefined
  await log($, `threshold session=${sessionId} tokens=${tokens} threshold=${threshold} via=${via}`)
  showPanel($, { header: { mark: 'spin', text: `auto-handoff · ${k(tokens)} / ${k(threshold)}` }, steps: [{ mark: 'spin', text: asSession ? 'session writing brief' : 'writing brief' }] },
    writing ? undefined : `context ${k(tokens)} is past ${k(threshold)}: handing off`)
  if (asSession) {
    try {
      const path = sessionFile(await homeDir($), sessionId)
      const { facts } = await buildFacts($, sessionId, tokens, threshold)
      const text = sessionBriefPrompt(path, facts, await template($, 'briefTemplate'))
      // Empty, so a file from a cancelled attempt is never read as this one's (empty fails isValidBrief).
      await $.fs.write(path, '')
      await $.store.set(`writing:${sessionId}`, { tokens, threshold })
      await $.store.set(`fired:${sessionId}`, 'session-writing')
      // Not awaited: the prompt's turn runs after this hook returns.
      $.prompt.submit({ text }).catch(async (err: unknown) => {
        await $.store.set(`fired:${sessionId}`, '')
        failed($, 'the brief prompt was rejected', 'this session keeps going and tries again after the next turn')
        await log($, `session brief prompt rejected ${String(err)}`)
      })
      return true
    } catch (err) {
      await $.store.set(`fired:${sessionId}`, '')
      failed($, 'no brief written', 'this session keeps going and tries again after the next turn')
      await log($, `session brief prompt error session=${sessionId} ${String(err)}`)
      return false
    }
  }
  inFlight = true
  await $.store.set(`fired:${sessionId}`, 'briefing')
  // Not awaited: the brief can take a while and /clear only runs once the session is idle.
  handoff($, sessionId, tokens, threshold, writing).finally(() => { inFlight = false })
  return true
}

// Kill switches. AUTO_HANDOFF_DISABLE turns the mod off for one session. DISABLE_AUTO_COMPACT
// means something else owns the context limit (a wrapper that pipes the session, where /clear
// would break the pipe), so the mod stays out of its way too.
async function paneVar($: EngineInterface): Promise<string | undefined> {
  // Literal names: the host lists the variables a module reads.
  if (await $.env.get('AUTO_HANDOFF_DISABLE')) return 'AUTO_HANDOFF_DISABLE'
  if (await $.env.get('DISABLE_AUTO_COMPACT')) return 'DISABLE_AUTO_COMPACT'
  return undefined
}

// Whether tryHandoff would go ahead for this session. The tool gate refuses calls only then,
// so a session the mod will not hand off (pane, loop guard, already fired) is never blocked.
async function canHandOff($: EngineInterface, sessionId: string): Promise<boolean> {
  if (unattended >= cfg.maxUnattended || await paneVar($)) return false
  const fired = await $.store.get(`fired:${sessionId}`)
  return !fired || fired === 'briefing' || fired === 'session-writing'
}

// The soft threshold is where the session writes its own brief; this is where it has no room to,
// so tool calls are refused and Sonnet writes it. The same distance above whatever soft line applies.
async function hardFor($: EngineInterface, sessionId: string): Promise<number> {
  return await thresholdFor($, sessionId) + Math.max(0, cfg.hardThreshold - cfg.threshold)
}

// What a session in 'session-writing' state may still do: write its brief file, and read or edit
// project-context.md in its working directory.
async function isBriefWrite($: EngineInterface, sessionId: string, e: { tool: string; file_path?: unknown }): Promise<boolean> {
  if (typeof e.file_path !== 'string') return false
  if (e.tool === 'Write' && e.file_path === sessionFile(await homeDir($), sessionId)) return true
  return ['Read', 'Edit', 'Write'].includes(e.tool) && e.file_path === `${await $.session.cwd()}/project-context.md`
}

// The panel above the prompt. A module variable rather than $.state: $.state does not survive
// /clear, and the panel carries the handoff across it.
const FRAME_MS = 100 // the host redraws the band ten times a second at most
const DONE_MS = 10_000
let shown: Panel | undefined
let frame = 0
let spin: Timer | undefined
let collapse: Timer | undefined

// The band above the prompt is drawn on the terminal and desktop only. On the mobile app or in
// VS Code nothing shows it, so the moments that matter go out as a toast there too: the
// threshold tripping, the result, and anything that stays up until dismissed. Never per step.
const BAND_SURFACES = new Set(['terminal', 'desktop'])
async function toastOffBand($: EngineInterface, text: string) {
  try {
    if ((await $.session.surfaces()).some((s) => !BAND_SURFACES.has(s))) $.ui.toast(text, { timeoutMs: 30_000 })
  } catch (err) {
    await log($, `surfaces error ${String(err)}`)
  }
}

function showPanel($: EngineInterface, p: Panel, toast?: string) {
  if (toast) void toastOffBand($, toast)
  shown = p
  collapse?.cancel()
  collapse = undefined
  if (isSpinning(p)) {
    spin ??= $.clock.every(FRAME_MS, () => {
      frame++
      $.ui.invalidate('ui.render')
    })
  } else {
    spin?.cancel()
    spin = undefined
    if (!p.sticky) collapse = $.clock.after(DONE_MS, () => hidePanel($))
  }
  $.ui.invalidate('ui.render')
}

function hidePanel($: EngineInterface) {
  shown = undefined
  spin?.cancel()
  collapse?.cancel()
  spin = collapse = undefined
  $.ui.invalidate('ui.render')
}

// The steps under the panel's current header; a panel lost to a reload gets a plain one.
function steps($: EngineInterface, lines: Line[]) {
  showPanel($, { header: shown?.header ?? { mark: 'spin', text: 'auto-handoff' }, steps: lines })
}

// Adds a step to the panel on screen, or opens one under `header` when nothing is showing.
function addStep($: EngineInterface, step: Line, header: Line, sticky = false) {
  const p = shown ?? { header, steps: [] }
  showPanel($, { ...p, steps: [...p.steps, step], sticky: p.sticky || sticky }, step.mark === 'spin' || step.mark === 'done' ? undefined : step.text)
}

// A facts-only brief is the one quiet failure: the handoff works, but the brief is thin.
const briefStep = (problem?: string): Line => problem
  ? { mark: 'warn', text: `brief is facts only: the summary failed (${problem})` }
  : { mark: 'done', text: 'brief written' }

function failed($: EngineInterface, what: string, next: string) {
  showPanel($, { header: { mark: 'fail', text: `handoff failed: ${what}` }, steps: [{ mark: 'fail', text: next }, { mark: 'fail', text: `log: ${LOG}` }], sticky: true },
    `handoff failed: ${what}. ${next}`)
}

// The fresh session's first measurement: the panel's last step, which says the handoff worked.
// It collapses on its own unless the brief was facts only.
function showHandedOff($: EngineInterface, fresh: number) {
  if (!handedFrom) return
  const { tokens, link, problem } = handedFrom
  showPanel($, { header: { mark: 'done', text: `handed off · ${k(tokens)} → ${k(fresh)}` }, steps: problem ? [briefStep(problem)] : [], link: link || undefined, sticky: !!problem },
    `↪ handed off · ${k(tokens)} → ${k(fresh)}${problem ? ' · the brief is facts only' : ''}`)
  handedFrom = undefined
}

// The configured threshold and where it came from. The env var wins so a test run needs no
// /config change; it also outlives the test in that shell, which is why the headroom warning names it.
async function configured($: EngineInterface): Promise<{ base: number; source: string }> {
  const env = Number(await $.env.get('AUTO_HANDOFF_TOKENS'))
  return env > 0 ? { base: env, source: 'AUTO_HANDOFF_TOKENS' } : { base: cfg.threshold, source: 'threshold in /config' }
}

// A seeded session hands off no sooner than MIN_HEADROOM past its floor, whatever the threshold says.
async function thresholdFor($: EngineInterface, sessionId: string): Promise<number> {
  const { base } = await configured($)
  return sessionId === seededSession ? Math.max(base, (floor ?? 0) + MIN_HEADROOM) : base
}

// Once per seeded session, as its floor lands: when the configured threshold leaves less than
// MIN_HEADROOM above the floor, say so, with the number, the source, and where the line moved to.
// Without this the 2026-10-04 chain looked like a guard bug; nobody had run `env | grep AUTO_HANDOFF`.
let warnedSession: string | undefined
async function warnTightThreshold($: EngineInterface, sessionId: string) {
  if (floor === undefined || warnedSession === sessionId) return
  warnedSession = sessionId
  const { base, source } = await configured($)
  const headroom = base - floor
  if (headroom >= MIN_HEADROOM) return
  await log($, `tight threshold session=${sessionId} threshold=${base} source=${source} floor=${floor} headroom=${headroom} effective=${floor + MIN_HEADROOM}`)
  const left = headroom > 0 ? `leaves ${k(headroom)}` : 'is below'
  addStep($, { mark: 'warn', text: `threshold ${k(base)} (${source}) ${left} this session's ${k(floor)} start: handing off at ${k(floor + MIN_HEADROOM)} instead` }, { mark: 'warn', text: 'auto-handoff' }, true)
}


// A prompt cannot be submitted from tool.call, turn.step or prompt.submit (host check), so a missed
// seed found there waits here until turn.complete.
let deferredSeed: { text: string; p: Pending } | undefined

function sendSeed($: EngineInterface, text: string, p: Pending) {
  $.prompt.submit({ text }).catch((err: unknown) => {
    handedFrom = undefined
    failed($, 'the seed prompt was rejected', `paste the brief path to carry on: ${p.briefPath}`)
    return log($, `seed rejected ${String(err)}`)
  })
}

async function seed($: EngineInterface, p: Pending, defer = false) {
  try {
    const newSession = await $.session.id()
    seededSession = newSession
    floor = undefined
    unmeasured = 0
    await $.store.set(`fired:${p.oldSession}`, `seeded:${newSession}`)
    await log($, `seeding new=${newSession} from=${p.oldSession}`)
    handedFrom = { session: p.oldSession, tokens: p.tokens, link: p.link, problem: p.problem }
    steps($, [briefStep(p.problem), { mark: 'done', text: 'cleared' }, { mark: 'spin', text: 'starting the fresh session' }])
    const own = await storedLineage($, p.oldSession)
    const prior = own ? own.depth : 1
    lineage = { from: p.oldSession, chain: p.chain, depth: prior !== undefined ? prior + 1 : undefined }
    await $.store.set(`lineage:${newSession}`, lineage)
    // The old brief learns where it went, and its chain's pages link forward.
    try {
      const old = parseBrief(await $.fs.read(p.briefPath) as string)
      // viewer: the page link, read by the status line script for the session it handed off to.
      await $.fs.write(p.briefPath, withHeader({ ...old.header, to: newSession, ...(p.link ? { viewer: p.link } : {}) }, old.body))
      const briefDir = p.briefPath.replace(/\/[^/]+$/, '')
      await viewer($, briefDir, `${briefDir}/pages`, p.oldSession)
    } catch (err) {
      await log($, `viewer forward link failed ${String(err)}`)
    }
    // One line on screen; the model reads the brief from disk. A full brief as the
    // seed showed up as a wall of text the person never wrote.
    const text = `${SEED_PREFIX} ${short(p.oldSession)}. The previous session hit its context limit and was cleared. Read the brief at ${p.briefPath} before doing anything else${p.link ? ` (readable copy: ${p.link})` : ''} and follow its Instructions section. Open your first reply with the line "↪ Handoff from session ${short(p.oldSession)}".`
    if (defer) deferredSeed = { text, p }
    else sendSeed($, text, p)
  } catch (err) {
    await log($, `seed error ${String(err)}`)
  }
}

// A new session id with a stale pending means SessionStart never reached the seed (the 2026-12-16
// lock: every tool call denied). Seed from here, once, so a missed clear event cannot lock a session.
async function missedSeed($: EngineInterface, sessionId: string, defer = true) {
  if (!pending || pending.oldSession === sessionId) return
  const p = pending
  pending = undefined
  await log($, `missed seed${defer ? '' : ' (timer)'} new=${sessionId} from=${p.oldSession}; seeding now`)
  await seed($, p, defer)
}

// Self-driven fallback: no hook has to fire. Recheck every few seconds, up to ~30s, for a new
// session id next to a stale pending, then seed at once (outside any hook, so no deferral).
declare const setTimeout: (fn: () => void, ms: number) => unknown
const RECHECK_MS = 2000
const RECHECKS = 15
async function seedAfterClear($: EngineInterface) {
  const old = pending?.oldSession
  for (let i = 0; i < RECHECKS && pending && pending.oldSession === old; i++) {
    await new Promise<void>(r => setTimeout(r, RECHECK_MS))
    if (!pending || pending.oldSession !== old) return
    try {
      const id = await $.session.id()
      if (id !== old) return await missedSeed($, id, false)
    } catch { /* keep waiting */ }
  }
  if (pending && pending.oldSession === old) {
    const p = pending
    pending = undefined
    failed($, 'the fresh session did not start', `type "תמשיך" there; the brief is at ${p.briefPath}`)
    await log($, `clear not seen after ${RECHECKS * RECHECK_MS}ms; gave up`)
  }
}

export const register: Register = (on, options) => {
  cfg = parseConfig(options)
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    try {
      if (!e.agentId) await keepServing($)
      if (!e.agentId && pending) await missedSeed($, await $.session.id(), false)
      if (deferredSeed) { const d = deferredSeed; deferredSeed = undefined; sendSeed($, d.text, d.p) }
      if (e.agentId || inFlight || pending) return r // subagent turns fire turn.complete too
      const tokens = (await $.session.usage()).context.tokens
      if (tokens === undefined) return r
      const sessionId = await $.session.id()
      if (sessionId === seededSession && floor === undefined) {
        // Fallback only: turn.step sets the floor from the seed turn's first response. Reached
        // when that response carried no usage.
        floor = tokens
        await log($, `floor set at turn end session=${sessionId} tokens=${tokens} (first response carried no usage)`)
        showHandedOff($, tokens)
        await warnTightThreshold($, sessionId)
        return r
      }
      const threshold = await thresholdFor($, sessionId)
      const hard = await hardFor($, sessionId)
      // A session in 'session-writing' state just ended its writing turn: finish the handoff.
      if (await $.store.get(`fired:${sessionId}`) === 'session-writing') await tryHandoff($, sessionId, tokens, tokens >= hard ? hard : threshold, 'turn.complete session-written')
      else if (tokens >= hard || gated === sessionId) await tryHandoff($, sessionId, tokens, hard, gated === sessionId ? 'turn.complete gated' : 'turn.complete hard')
      else if (tokens >= threshold) await tryHandoff($, sessionId, tokens, threshold, 'turn.complete', true)
    } catch (err) {
      await log($, `turn.complete error ${String(err)}`)
    }
    return r
  })

  // Tool output lands in the next request; count it before that request is sent. Past the
  // hard threshold, refuse the call instead: one step of parallel reads took a session from 67k to
  // 437k with no request in between for turn.step to stop. A refused call never runs; the
  // next request trips turn.step and the handoff goes through the normal path.
  on('tool.call', async ($, e, next) => {
    if (!e.agentId) {
      try {
        const sessionId = await $.session.id()
        await missedSeed($, sessionId)
        const tokens = (await $.session.usage()).context.tokens
        const projected = (tokens ?? 0) + unmeasured
        const threshold = await hardFor($, sessionId)
        // The writing turn's own tool calls: a session asked to write its brief must be able to.
        const writing = await $.store.get(`fired:${sessionId}`) === 'session-writing'
        if (!(writing && await isBriefWrite($, sessionId, e as { tool: string; file_path?: unknown })) && (inFlight || pending || (tokens !== undefined && projected >= threshold && await canHandOff($, sessionId)))) {
          if (!inFlight && !pending) gated = sessionId
          await log($, `tool refused session=${sessionId} tool=${e.tool} projected=${projected} threshold=${threshold}`)
          return { deny: `[auto-handoff] Not run: the context is past the handoff threshold (${k(projected)} ≥ ${k(threshold)}). This session is handing off to a fresh one, which will redo this call. Make no more tool calls.` }
        }
      } catch (err) {
        await log($, `tool.call gate error ${String(err)}`)
      }
    }
    const r = await next(e)
    if (!e.agentId && typeof r.text === 'string') unmeasured += Math.ceil(r.text.length / CHARS_PER_TOKEN)
    return r
  })

  // Before each main-loop request: if the last measured size plus what has landed since
  // crosses the threshold, end the turn here and hand off instead of sending a request
  // that may overflow the window.
  on('turn.step', async function* ($, e, next) {
    if (!e.agentId && pending) await missedSeed($, await $.session.id()).catch(() => {})
    if (!e.agentId && !inFlight && !pending && e.index > 0) {
      try {
        const tokens = (await $.session.usage()).context.tokens
        const sessionId = await $.session.id()
        const isSeedTurn = sessionId === seededSession && floor === undefined
        if (tokens !== undefined && !isSeedTurn) {
          const projected = tokens + unmeasured
          const threshold = await hardFor($, sessionId)
          const isGated = gated === sessionId
          if ((projected >= threshold || isGated) && await tryHandoff($, sessionId, projected, threshold, `turn.step measured=${tokens}${isGated ? ' gated' : ''}`)) {
            unmeasured = 0
            // A gated session can measure under the threshold here; "would carry" a number below it reads as a bug.
            const why = projected >= threshold
              ? `The next request would carry about ${Math.round(projected / 1000)}k tokens (threshold ${Math.round(threshold / 1000)}k).`
              : `A tool call was refused at the handoff threshold (${Math.round(threshold / 1000)}k).`
            yield { kind: 'text', index: 0, text: `[auto-handoff] ${why} Stopping this turn to hand off to a fresh session.` }
            yield { kind: 'stop', stopReason: 'end_turn', usage: null }
            return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
          }
        }
      } catch (err) {
        await log($, `turn.step error ${String(err)}`)
      }
    }
    const before = unmeasured
    const seeding = !e.agentId && seededSession !== undefined && floor === undefined
    const r = yield* next(e)
    // The response measured everything up to its request; its own output is new, and so is
    // any tool output that landed while it streamed (core runs tools before the stream ends).
    if (!e.agentId && r.usage) unmeasured = unmeasured - before + r.usage.output_tokens
    // The seed turn's first request is the fresh session's true starting size. Measuring at
    // the end of that turn instead let a busy first turn (47k to 129k of reads) set
    // the floor at 129k, with the pre-request check off the whole way.
    if (seeding && r.usage) {
      floor = r.usage.input_tokens + r.usage.cache_read_input_tokens + r.usage.cache_creation_input_tokens
      await log($, `floor session=${seededSession} tokens=${floor} (seed turn's first request)`)
      showHandedOff($, floor)
      await warnTightThreshold($, seededSession!)
    }
    return r
  })

  // The engine's own auto-compact runs ahead of the turn.step check (live tests 2026-10-03:
  // two compactions, no turn.step line). Catch it here and hand off in its place.
  on('session.compact', async ($, e, next) => {
    if (e.trigger !== 'auto' || e.agentId) return next(e)
    if (inFlight || pending) return { skip: 'auto-handoff in progress' }
    try {
      const sessionId = await $.session.id()
      const tokens = ((await $.session.usage()).context.tokens ?? 0) + unmeasured
      const threshold = await hardFor($, sessionId)
      await log($, `auto-compact session=${sessionId} projected=${tokens}`)
      if (await tryHandoff($, sessionId, tokens, threshold, 'session.compact')) {
        unmeasured = 0
        return { skip: 'auto-handoff: handing off to a fresh session instead of compacting' }
      }
    } catch (err) {
      await log($, `session.compact error ${String(err)}`)
    }
    return next(e)
  })

  // The seed row in the transcript: the brief path and the viewer URL drawn as links, so a
  // click opens them. The stored message stays as submitted; only the drawing changes. A
  // Markdown element linkifies http:, https: and file: (the Link element refuses the
  // Tailscale IP), and the panel draws its brief link the same way.
  // Yields the band to a survey, and passes when there is nothing to show.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!shown || e.props.hasSurvey) return next(e)
    return panelTree($.ui.resolve(e), shown, frame, () => hidePanel($))
  })

  on('ui.render', { component: 'UserMessage', props: { origin: { kind: 'plugin' } } }, async ($, e, next) => {
    const origin = e.props.origin
    if (origin.kind !== 'plugin' || origin.name !== $.plugin.name || !e.props.text.startsWith(SEED_PREFIX)) return next(e)
    const { Markdown } = $.ui.resolve(e)
    return <Markdown text={linkify(e.props.text)} />
  })

  on('prompt.submit', async ($, e, next) => {
    if (pending) await missedSeed($, await $.session.id()).catch(() => {})
    if (e.origin && USER_ORIGINS.has(e.origin.kind)) {
      unattended = 0
      if (pausedSession) hidePanel($) // the pause panel's "send a message to resume" is done
      pausedSession = undefined
      // A typed prompt ends the brief-writing state: the session is not fired, so a later turn tries again.
      try {
        const sessionId = await $.session.id()
        if (await $.store.get(`fired:${sessionId}`) === 'session-writing') {
          await $.store.set(`fired:${sessionId}`, '')
          hidePanel($)
          await log($, `session brief cancelled by a user prompt session=${sessionId}`)
        }
      } catch (err) {
        await log($, `prompt.submit error ${String(err)}`)
      }
    }
    return next(e)
  })

  on('classic.SessionStart', async ($, e, next) => {
    const r = await next(e)
    if (e.transcript_path) transcriptPath = e.transcript_path
    if (e.source === 'startup') {
      await writeMissingTemplates($)
      await keepServing($)
    }
    // A /clear of the person's own leaves no handoff to report; the panel from the last one goes too.
    if (e.source === 'clear' && !pending && !inFlight && shown) hidePanel($)
    if (e.source !== 'clear' || !pending) return r
    const p = pending
    pending = undefined
    await seed($, p)
    return r
  })
}
