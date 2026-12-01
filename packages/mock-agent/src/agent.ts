// The lab's ACP agent (docs/specs/executions.md, "The lab"): no model, deterministic behaviours chosen by
// the prompt text, and a REAL native transcript under $HOME that session/resume and session/load
// read back — so an anchor restored into another sandbox is checked by asking what was said before.
//
// JSON-RPC 2.0 over newline-delimited stdio, the ACP transport. Method and field names are those of
// the ACP 1.5.0 schema (@agentclientprotocol/sdk 1.5.0).
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import type { Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { connect as tlsConnect } from 'node:tls'
import { sessionsDir } from './storage.ts'
import { mockFile } from './file.ts'
import { ASKS, askTitle, askUserQuestion, MCP_FORMS, mcpForm, QUESTIONS, requestUserInput } from './forms.ts'

type Id = string | number
interface Message {
  jsonrpc?: string
  id?: Id
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: unknown
}
interface Entry {
  readonly sessionId: string
  readonly ts: string
  readonly role: 'user' | 'agent'
  readonly text: string
}
interface Session {
  readonly id: string
  readonly cwd: string
  readonly history: Entry[]
  /** Its settings' current values, by id (docs/specs/log.md, "Sessions"). */
  readonly settings: Record<string, string>
}

// The settings and commands the mock offers, shaped as claude-code's and codex's: a mode, a model with a
// `default`, an effort. `mock-broken` is listed but refused when chosen, for an answer in error.
const SETTINGS: { id: string; name: string; category: string; values: string[] }[] = [
  { id: 'mode', name: 'Mode', category: 'mode', values: ['default', 'full-access'] },
  { id: 'model', name: 'Model', category: 'model', values: ['default', 'mock-small', 'mock-large', 'mock-broken'] },
  // AGORA_MOCK_EFFORT_ID: the id its effort goes by, `reasoning_effort` as Codex names it.
  { id: process.env.AGORA_MOCK_EFFORT_ID || 'effort', name: 'Effort', category: 'thought_level', values: ['default', 'low', 'high'] },
]
const COMMANDS = [
  { name: 'recall', description: 'Repeat what was said before', input: null },
  { name: 'review', description: 'Review the changes', input: { hint: 'what to review' } },
]

const defaults = (): Record<string, string> => Object.fromEntries(SETTINGS.map((s) => [s.id, 'default']))
function configOptions(session: Session): unknown[] {
  return SETTINGS.map((s) => ({
    id: s.id,
    name: s.name,
    category: s.category,
    type: 'select',
    currentValue: session.settings[s.id],
    options: s.values.map((value) => ({ value, name: value === 'default' ? 'Default' : value })),
  }))
}
interface Turn {
  cancelled: boolean
  wake: () => void
  /** What it answers a `_session/steering`: `injected` by default. */
  steering: string
  /** The messages taken into the turn and not yet heard. */
  steered: string[]
}

const home = process.env.HOME ?? '/tmp'
const sessions = new Map<string, Session>()
const turns = new Map<string, Turn>()
const outgoing = new Map<Id, (message: Message) => void>()
/** The sub-agents at work, by their own session id: what a `session/cancel` naming one stops (ACP, "Subagent Sessions"). */
const subagents = new Map<string, { cancelled: boolean; wake: () => void }>()
let initialized = false
let nextOutgoing = 1
/** The id of the prompt being answered, for the behaviours that write its answer themselves. */
let promptId: Id | undefined
let answerTwice = false

function send(message: Message): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

function update(sessionId: string, value: Record<string, unknown>): void {
  send({ method: 'session/update', params: { sessionId, update: value } })
}

function say(sessionId: string, text: string): void {
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
}

function request(method: string, params: Record<string, unknown>): Promise<Message> {
  return asked(method, params).answer
}

/** A request, and its id: what a `$/cancel_request` withdrawing it names. */
function asked(method: string, params: Record<string, unknown>): { id: Id; answer: Promise<Message> } {
  const id = `mock-${String(nextOutgoing++)}`
  const answer = new Promise<Message>((resolve) => {
    outgoing.set(id, resolve)
    send({ id, method, params })
  })
  return { id, answer }
}

function transcriptPath(session: Session): string {
  return join(sessionsDir(home, session.cwd), `${session.id}.jsonl`)
}

/** A file name of the workspace's, nothing that leaves it. */
function workspaceFile(name: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ? name : 'background.txt'
}

function remember(session: Session, role: 'user' | 'agent', text: string): void {
  const entry: Entry = { sessionId: session.id, ts: new Date().toISOString(), role, text }
  session.history.push(entry)
  const path = transcriptPath(session)
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(entry)}\n`)
}

function readTranscript(path: string): Entry[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Entry)
}

// AGORA_MOCK_READ_AT_START=1: like opencode with its database, the transcripts are read once, when
// the agent starts, and never again — what an anchor placed later can only reach through a restart.
const atStart = new Map<string, Entry[]>()
if (process.env.AGORA_MOCK_READ_AT_START === '1') {
  const dir = sessionsDir(home, process.cwd())
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    if (name.endsWith('.jsonl')) atStart.set(name.slice(0, -'.jsonl'.length), readTranscript(join(dir, name)))
  }
  // Outside the native directory: the lab's tests wait for it, as a pool Pod has long been running.
  mkdirSync(join(home, '.mock-agent'), { recursive: true })
  writeFileSync(join(home, '.mock-agent', 'read-at-start'), String(process.pid))
}

function readSession(sessionId: string, cwd: string): Session | null {
  const session: Session = { id: sessionId, cwd, history: [], settings: defaults() }
  if (process.env.AGORA_MOCK_READ_AT_START === '1') {
    const history = atStart.get(sessionId)
    if (history === undefined) return null
    session.history.push(...history)
    return session
  }
  const path = transcriptPath(session)
  if (!existsSync(path)) return null
  session.history.push(...readTranscript(path))
  return session
}

/**
 * A tool of Agora's MCP server called as a harness calls it (docs/specs/mcp.md), at AGORA_MOCK_MCP — the lab has no
 * gateway: a stand-in for its route, which forwards the call with the execution's grant —, the execution named to that
 * stand-in by its token's `sub`, which the bridge writes in ~/.agora/access.json. One JSON answer, or an SSE stream
 * whose last event is the answer.
 */
async function callAgora(name: string, args: Record<string, unknown>, turn: Turn): Promise<{ text: string; isError: boolean }> {
  const url = process.env.AGORA_MOCK_MCP
  if (url === undefined || url === '') return { text: 'AGORA_MOCK_MCP missing', isError: true }
  let sub: string
  try {
    sub = String((JSON.parse(readFileSync(join(home, '.agora', 'access.json'), 'utf8')) as { sub?: unknown }).sub ?? '')
  } catch {
    return { text: 'no access file', isError: true }
  }
  const aborted = new AbortController()
  turn.wake = () => aborted.abort()
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-agora-execution': sub },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      signal: aborted.signal,
    })
    const body = await response.text()
    const last = String(response.headers.get('content-type')).includes('text/event-stream')
      ? (body
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5))
          .at(-1) ?? '')
      : body
    const message = JSON.parse(last) as { result?: { content?: { text?: string }[]; isError?: boolean }; error?: { message?: string } }
    if (message.error) return { text: String(message.error.message), isError: true }
    return { text: (message.result?.content ?? []).map((c) => c.text ?? '').join('\n'), isError: message.result?.isError === true }
  } catch (error) {
    return { text: error instanceof Error ? error.message : String(error), isError: true }
  }
}

/** What was sent into the turn since it last spoke, said as heard. */
function hear(session: Session, turn: Turn): void {
  for (const text of turn.steered.splice(0)) {
    remember(session, 'agent', `Heard: ${text}.`)
    say(session.id, `Heard: ${text}.\n`)
  }
}

/** Waits up to `ms`, returning early (with true) when the turn is cancelled. */
/** What `/sub` asks of each sub-agent. */
interface SubOptions {
  /** Seconds of work, 1 by default; how many run side by side, 1 by default. */
  n?: number
  count?: number
  title?: string
  /** It asks a permission, and waits for the answer: each of them, or the one of that rank alone. */
  permission?: boolean | number
  /** It asks a form, as Claude Code's AskUserQuestion, under its own session id, and waits for the answer. */
  form?: boolean
  /** It starts a sub-agent of its own. */
  nested?: boolean
  /** No task is reported, as Codex; no `cancel` is offered. */
  task?: boolean
  cancel?: boolean
  /** Its parent ends its turn without waiting for it; or goes on that many seconds once its sub-agents are done. */
  background?: boolean
  after?: number
  /** Once idle, it works again, then is idle again; it ends in error; it never says it is idle. */
  again?: boolean
  error?: boolean
  silent?: boolean
  /** It gives settings, commands, a usage and a title of its own. */
  settings?: boolean
  /** Their session ids start with this, in place of a random stem: the same sub-agent, seen again. */
  id?: string
  /** It stops waiting for its permission after that many seconds, and is idle with its request left open. */
  giveUp?: number
  /** Its parent says a word before it starts them. */
  preface?: boolean
}

/**
 * One sub-agent, as an adapter that implements ACP's "Subagent Sessions" reports it: announced on its parent's stream,
 * its task, its text, a tool and its permission under a session id of its own, then its state on its parent's stream.
 */
async function subagent(parent: string, id: string, options: SubOptions): Promise<void> {
  const title = options.title ?? 'Count the files'
  const me = { cancelled: false, wake: () => {} }
  subagents.set(id, me)
  const state = (value: Record<string, unknown>) => update(parent, { sessionUpdate: 'subagent_update', sessionId: id, state: value })
  const rest = (ms: number) =>
    new Promise<void>((resolve) => {
      if (me.cancelled) return resolve()
      const timer = setTimeout(resolve, ms)
      me.wake = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  update(parent, { sessionUpdate: 'subagent_update', sessionId: id, title, description: 'general-purpose', capabilities: options.cancel === false ? {} : { cancel: {} }, state: { state: 'running' } })
  if (options.task !== false)
    update(id, { sessionUpdate: 'session_message', messageId: `task-${id}`, senderSessionId: parent, recipientSessionId: id, senderMessageId: `task-${id}`, content: [{ type: 'text', text: `${title}, and say how many.` }] })
  if (options.settings) {
    update(id, { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'sub-model', options: [{ value: 'sub-model', name: 'Sub model' }] }] })
    update(id, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'sub-only', description: 'A command of the sub-agent alone' }] })
    update(id, { sessionUpdate: 'usage_update', used: 4242, size: 9999 })
    update(id, { sessionUpdate: 'session_info_update', title: `${title}, as it names itself` })
  }
  say(id, `Working on: ${title}.`)
  const toolCallId = `outil-${randomUUID().slice(0, 8)}`
  update(id, { sessionUpdate: 'tool_call', toolCallId, title: 'ls -1 | wc -l', kind: 'execute', status: 'in_progress' })
  if (options.permission) {
    state({ state: 'requires_action' })
    await Promise.race([
      request('session/request_permission', {
        sessionId: id,
        toolCall: { toolCallId, title: 'ls -1 | wc -l', kind: 'execute', status: 'pending' },
        options: [
          { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      }),
      new Promise<void>((resolve) => {
        me.wake = resolve
      }),
      ...(options.giveUp !== undefined ? [new Promise<'gave up'>((resolve) => setTimeout(() => resolve('gave up'), options.giveUp! * 1000))] : []),
    ]).then((outcome) => {
      if (outcome === 'gave up') me.cancelled = true
    })
    if (!me.cancelled) state({ state: 'running' })
  }
  if (options.form && !me.cancelled) {
    state({ state: 'requires_action' })
    await Promise.race([
      request('elicitation/create', askUserQuestion(ASKS.one!, id, toolCallId)),
      new Promise<void>((resolve) => {
        me.wake = resolve
      }),
    ])
    if (!me.cancelled) state({ state: 'running' })
  }
  if (options.nested && !me.cancelled) await subagent(id, `${id}-below`, { n: 1, title: `${title}, one level down` })
  await rest((options.n ?? 1) * 1000)
  if (me.cancelled) {
    update(id, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' })
    subagents.delete(id)
    return state({ state: 'idle', stopReason: 'cancelled' })
  }
  update(id, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' })
  say(id, 'Done: 7 files.')
  if (options.silent) return
  state(options.error ? { state: 'idle', stopReason: 'error', error: { code: -32000, message: 'the sub-agent failed' } } : { state: 'idle', stopReason: 'end_turn' })
  if (options.again) {
    state({ state: 'running' })
    say(id, 'One more look.')
    await rest(300)
    state({ state: 'idle', stopReason: 'end_turn' })
  }
  subagents.delete(id)
}

function pause(turn: Turn, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (turn.cancelled) return resolve(true)
    const timer = setTimeout(() => resolve(false), ms)
    turn.wake = () => {
      clearTimeout(timer)
      resolve(true)
    }
  })
}

interface Block {
  type?: string
  text?: string
  _meta?: Record<string, unknown>
  mimeType?: string
  data?: string
  resource?: { uri?: string; mimeType?: string; text?: string }
}

/** What a block other than text holds, as the agent would read it: an image's size, a file's length. */
function describe(block: Block): string | null {
  if (block.type === 'image') {
    const bytes = Buffer.from(block.data ?? '', 'base64')
    const size = dimensions(bytes)
    // The start of its SHA-256: what shows the bytes that reached the agent (Agora's docs/specs/files.md, B4).
    return `an image, ${String(block.mimeType)}${size ? `, ${size}` : ''}, ${String(bytes.length)} bytes, sha256 ${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}`
  }
  if (block.type === 'resource') return `${String(block.resource?.uri)}, ${String(block.resource?.mimeType)}, ${String(block.resource?.text?.length ?? 0)} characters`
  return block.type === 'text' ? null : `a ${String(block.type)} block`
}

/** A prompt's text, Agora's line saying who writes left aside: what a command is read from. */
function words(blocks: readonly Block[]): string {
  return blocks
    .filter((block) => block.type === 'text' && block._meta?.['agora.bretagne.dev/from'] === undefined)
    .map((block) => block.text ?? '')
    .join('\n')
}

/** A PNG's or a JPEG's width × height, from its header. */
function dimensions(b: Buffer): string | null {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return `${String(b.readUInt32BE(16))} × ${String(b.readUInt32BE(20))}`
  if (b[0] !== 0xff || b[1] !== 0xd8) return null
  for (let i = 2; i + 9 < b.length; ) {
    if (b[i] !== 0xff) return null
    const marker = b[i + 1]!
    // A start of frame, but the Huffman, arithmetic and JPEG-LS tables that share its range.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return `${String(b.readUInt16BE(i + 7))} × ${String(b.readUInt16BE(i + 5))}`
    i += 2 + b.readUInt16BE(i + 2)
  }
  return null
}

async function prompt(session: Session, text: string, turn: Turn): Promise<string> {
  const [command, argument] = text.trim().split(/\s+/, 2)
  const n = Math.max(1, Math.min(3600, Number(argument ?? '5') || 5))

  switch (command) {
    // The agent changes a setting itself, and says so (docs/specs/log.md, L51).
    case '/config': {
      const [id, value] = (argument ?? '').split('=')
      if (id && value) session.settings[id] = value
      update(session.id, { sessionUpdate: 'config_option_update', configOptions: configOptions(session) })
      say(session.id, `Setting ${String(id)} is now ${String(value)}.`)
      return 'end_turn'
    }
    case '/commands': {
      update(session.id, { sessionUpdate: 'available_commands_update', availableCommands: [...COMMANDS, { name: 'compact', description: 'Compact the context', input: null }] })
      say(session.id, 'Commands changed.')
      return 'end_turn'
    }
    // The context in use, as a real agent reports it after a turn (docs/specs/log.md, L66): `/usage used/size`.
    case '/usage': {
      const [used, size] = (argument ?? '').split('/').map(Number)
      update(session.id, { sessionUpdate: 'usage_update', used, size, cost: { amount: 0.42, currency: 'USD' } })
      say(session.id, `Context: ${String(used)} of ${String(size)}.`)
      return 'end_turn'
    }
    case '/sleep': {
      for (let i = 1; i <= n; i++) {
        if (await pause(turn, 1000)) return 'cancelled'
        hear(session, turn)
        say(session.id, `… second ${String(i)}/${String(n)}\n`)
      }
      remember(session, 'agent', `Slept ${String(n)} s.`)
      say(session.id, `Slept ${String(n)} s.`)
      return 'end_turn'
    }
    // A message written in pieces (docs/specs/assistant-ui.md, U124): each base64 piece decoded and said as one chunk,
    // N seconds after the one before — what the person sees of a message still streaming.
    case '/chunks': {
      const seconds = Math.max(0, Math.min(60, Number(argument) || 0))
      const pieces = text.trim().split(/\s+/).slice(2).map((piece) => Buffer.from(piece, 'base64').toString('utf8'))
      for (const [i, piece] of pieces.entries()) {
        if (i > 0 && (await pause(turn, seconds * 1000))) return 'cancelled'
        say(session.id, piece)
      }
      remember(session, 'agent', pieces.join(''))
      return 'end_turn'
    }
    case '/silence': {
      if (await pause(turn, n * 1000)) return 'cancelled'
      remember(session, 'agent', `Done, after ${String(n)} s of silence.`)
      say(session.id, `Done, after ${String(n)} s of silence.`)
      return 'end_turn'
    }
    // A form its harness asks (src/forms.ts, docs/specs/log.md, "Requests"): `/question` as Claude Code — AskUserQuestion
    // with its tool line, `one`, `multi`, `several`; `mcp`, `ticket`, `bounds`, an MCP server's form —, `/form` as Codex — request_user_input,
    // `one`, `text`, `secret`, `several`; `auto`, resolved without input after a second, the form withdrawn
    // (`$/cancel_request`) as Codex does past its `autoResolutionMs`. It waits for the answer, then says what came back.
    case '/question':
    case '/form': {
      const variant = argument ?? 'one'
      const claude = command === '/question'
      let toolCallId: string | undefined
      let params: Record<string, unknown> | undefined
      if (claude && variant === 'mcp') params = mcpForm(session.id)
      else if (claude && MCP_FORMS[variant]) params = MCP_FORMS[variant]!(session.id)
      else if (claude && ASKS[variant]) {
        const asks = ASKS[variant]!
        toolCallId = `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`
        update(session.id, { sessionUpdate: 'tool_call', toolCallId, title: askTitle(asks), kind: 'other', status: 'pending', rawInput: { questions: asks } })
        params = askUserQuestion(asks, session.id, toolCallId)
      } else if (!claude && (QUESTIONS[variant] || variant === 'auto'))
        params = requestUserInput(QUESTIONS[variant] ?? QUESTIONS.one!, session.id, `call_${randomUUID().slice(0, 8)}`, variant === 'auto' ? 1000 : null)
      if (params === undefined) {
        say(session.id, `No such form: ${variant}.`)
        return 'end_turn'
      }
      const form = asked('elicitation/create', params)
      let resolved: () => void = () => undefined
      const answer = await Promise.race([
        form.answer,
        new Promise<null>((resolve) => {
          turn.wake = () => resolve(null)
        }),
        new Promise<'withdrawn'>((resolve) => {
          resolved = () => resolve('withdrawn')
          if (variant === 'auto') setTimeout(resolved, 1000)
        }),
      ])
      if (answer === 'withdrawn') {
        send({ method: '$/cancel_request', params: { requestId: form.id } })
        remember(session, 'agent', 'Elicitation: resolved without input.')
        say(session.id, 'Elicitation: resolved without input.')
        return 'end_turn'
      }
      if (answer === null || turn.cancelled) {
        if (toolCallId) update(session.id, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' })
        return 'cancelled'
      }
      const result = answer.result as { action?: string; content?: unknown } | undefined
      const said =
        answer.error !== undefined
          ? `Elicitation: error ${JSON.stringify(answer.error)}.`
          : `Elicitation: ${String(result?.action)}${result?.content !== undefined && result.content !== null ? ` ${JSON.stringify(result.content)}` : ''}.`
      if (toolCallId) update(session.id, { sessionUpdate: 'tool_call_update', toolCallId, status: result?.action === 'accept' ? 'completed' : 'failed' })
      remember(session, 'agent', said)
      say(session.id, said)
      return 'end_turn'
    }
    case '/permission': {
      const toolCallId = `outil-${randomUUID().slice(0, 8)}`
      update(session.id, { sessionUpdate: 'tool_call', toolCallId, title: 'Write demo.txt', kind: 'edit', status: 'pending' })
      const answer = await Promise.race([
        request('session/request_permission', {
          sessionId: session.id,
          toolCall: { toolCallId, title: 'Write demo.txt', kind: 'edit', status: 'pending' },
          options: [
            { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        }),
        new Promise<null>((resolve) => {
          turn.wake = () => resolve(null)
        }),
      ])
      if (answer === null || turn.cancelled) {
        update(session.id, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' })
        return 'cancelled'
      }
      const outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome
      const choice = outcome?.outcome === 'selected' ? String(outcome.optionId) : String(outcome?.outcome ?? 'erreur')
      update(session.id, { sessionUpdate: 'tool_call_update', toolCallId, status: choice === 'allow-once' ? 'completed' : 'failed' })
      remember(session, 'agent', `Permission: ${choice}.`)
      say(session.id, `Permission: ${choice}.`)
      // `/permission 3`: the turn goes on that long once answered, as an agent with more to do.
      if (argument !== undefined) {
        if (await pause(turn, n * 1000)) return 'cancelled'
        hear(session, turn)
      }
      return 'end_turn'
    }
    // A permission asked, then withdrawn N seconds on by `$/cancel_request`, as an adapter whose tool was aborted
    // (ACP "Cancellation"): the answer it still gets is said (docs/specs/log.md, L158).
    case '/withdraw': {
      const toolCallId = `outil-${randomUUID().slice(0, 8)}`
      update(session.id, { sessionUpdate: 'tool_call', toolCallId, title: 'Write demo.txt', kind: 'edit', status: 'pending' })
      const id = `mock-${String(nextOutgoing++)}`
      const answered = new Promise<Message>((resolve) => outgoing.set(id, resolve))
      send({
        id,
        method: 'session/request_permission',
        params: {
          sessionId: session.id,
          toolCall: { toolCallId, title: 'Write demo.txt', kind: 'edit', status: 'pending' },
          options: [
            { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      })
      if (await pause(turn, n * 1000)) return 'cancelled'
      send({ method: '$/cancel_request', params: { requestId: id } })
      const answer = await Promise.race([answered, new Promise<null>((resolve) => (turn.wake = () => resolve(null)))])
      if (answer === null || turn.cancelled) return 'cancelled'
      update(session.id, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' })
      const outcome = (answer.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome
      const said = `Withdrawn: ${outcome?.outcome === 'selected' ? String(outcome.optionId) : String(outcome?.outcome ?? 'no answer')}.`
      remember(session, 'agent', said)
      say(session.id, said)
      return 'end_turn'
    }
    // A running tool (docs/specs/log.md, L110): `pending`, then `in_progress`, open that many seconds, then closed as
    // asked; then the turn goes on, a second unless told: `/tool-open 2 failed 4`.
    case '/tool-open': {
      const [seconds, ending, after] = text.trim().split(/\s+/).slice(1)
      const toolCallId = `outil-${randomUUID().slice(0, 8)}`
      update(session.id, { sessionUpdate: 'tool_call', toolCallId, title: 'A long command', kind: 'execute', status: 'pending' })
      if (await pause(turn, 300)) return 'cancelled'
      update(session.id, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' })
      if (await pause(turn, Number(seconds) * 1000)) {
        update(session.id, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' })
        return 'cancelled'
      }
      update(session.id, { sessionUpdate: 'tool_call_update', toolCallId, status: ending === 'failed' ? 'failed' : 'completed' })
      if (await pause(turn, Number(after ?? 1) * 1000)) return 'cancelled'
      hear(session, turn)
      remember(session, 'agent', 'Command done.')
      say(session.id, 'Command done.')
      return 'end_turn'
    }
    // A permission asked while a tool runs, the tool closing while it is pending; the turn goes on 2 s once answered (L114).
    case '/tool-permission': {
      const toolCallId = `outil-${randomUUID().slice(0, 8)}`
      update(session.id, { sessionUpdate: 'tool_call', toolCallId, title: 'A long command', kind: 'execute', status: 'in_progress' })
      if (await pause(turn, 1000)) return 'cancelled'
      const asked = request('session/request_permission', {
        sessionId: session.id,
        toolCall: { toolCallId: `outil-${randomUUID().slice(0, 8)}`, title: 'Write demo.txt', kind: 'edit', status: 'pending' },
        options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }],
      })
      if (await pause(turn, 300)) return 'cancelled'
      update(session.id, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' })
      await Promise.race([asked, new Promise((resolve) => (turn.wake = () => resolve(null)))])
      if (turn.cancelled || (await pause(turn, 2000))) return 'cancelled'
      hear(session, turn)
      say(session.id, 'Permission settled.')
      return 'end_turn'
    }
    // Tools in a row (docs/specs/assistant-ui.md, "Folded tools"): two, a text, two more, one asking a
    // permission, one running that many seconds, a text.
    case '/tool-run': {
      const tool = (title: string, kind: string, status: string, content?: unknown[]): string => {
        const toolCallId = `outil-${randomUUID().slice(0, 8)}`
        update(session.id, { sessionUpdate: 'tool_call', toolCallId, title, kind, status, ...(content ? { content } : {}) })
        return toolCallId
      }
      const change = [{ type: 'diff', path: `${session.cwd}/demo.txt`, oldText: 'before\n', newText: 'after\n' }]
      say(session.id, 'Looking first.')
      tool('Read demo.txt', 'read', 'completed')
      tool('A failing command', 'execute', 'failed')
      say(session.id, 'Now the change.')
      tool('Edit demo.txt', 'edit', 'completed', change)
      tool('Search demo', 'search', 'completed')
      const write = tool('Write demo.txt', 'edit', 'pending', change)
      const asked = request('session/request_permission', {
        sessionId: session.id,
        toolCall: { toolCallId: write, title: 'Write demo.txt', kind: 'edit', status: 'pending' },
        options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }],
      })
      await Promise.race([asked, new Promise((resolve) => (turn.wake = () => resolve(null)))])
      if (turn.cancelled) return 'cancelled'
      update(session.id, { sessionUpdate: 'tool_call_update', toolCallId: write, status: 'completed' })
      const long = tool('A long command', 'execute', 'in_progress')
      if (await pause(turn, n * 1000)) return 'cancelled'
      update(session.id, { sessionUpdate: 'tool_call_update', toolCallId: long, status: 'completed' })
      remember(session, 'agent', 'All done.')
      say(session.id, 'All done.')
      return 'end_turn'
    }
    // How `_session/steering` is answered during this turn (docs/specs/log.md, L111, L112, L116): `/steering <answer> <seconds>`.
    case '/steering': {
      const [answer, seconds] = text.trim().split(/\s+/).slice(1)
      turn.steering = String(answer)
      if (await pause(turn, Number(seconds) * 1000)) return 'cancelled'
      hear(session, turn)
      remember(session, 'agent', 'Steered or not.')
      say(session.id, 'Steered or not.')
      return 'end_turn'
    }
    // Speaks after its turn's answer (docs/specs/log.md, L120), as Claude Code does once a background task ends.
    case '/late': {
      setTimeout(() => {
        const toolCallId = `outil-${randomUUID().slice(0, 8)}`
        update(session.id, { sessionUpdate: 'tool_call', toolCallId, title: 'Read the output', kind: 'read', status: 'completed' })
        say(session.id, 'Said after the answer.')
      }, 500)
      say(session.id, 'Before the answer.')
      return 'end_turn'
    }
    // A turn that ends as it would have, a `session/cancel` or not (docs/specs/log.md, L118).
    case '/stubborn': {
      await new Promise((resolve) => setTimeout(resolve, n * 1000))
      say(session.id, 'Done all the same.')
      return 'end_turn'
    }
    // The agent dies during a turn (docs/specs/log.md, L117): the adapter exits after that many seconds.
    case '/die': {
      if (await pause(turn, n * 1000)) return 'cancelled'
      process.exit(3)
    }
    // A command left running once the turn is over, as Claude Code moves one to the background (Agora's
    // docs/specs/executions.md, "The deadline"): `/background N NAME` writes NAME in the workspace after N seconds.
    case '/background': {
      const name = workspaceFile(text.trim().split(/\s+/)[2] ?? 'background.txt')
      const toolCallId = `outil-${randomUUID().slice(0, 8)}`
      update(session.id, { sessionUpdate: 'tool_call', toolCallId, title: `sleep ${String(n)} > ${name}`, kind: 'execute', status: 'in_progress' })
      // Its own process group, as a harness starts a command it may have to kill; still its child, as Claude Code's are.
      spawn('/bin/sh', ['-c', 'sleep "$1" && echo "Ran $1 s in the background." > "$2"', 'sh', String(n), join(session.cwd, name)], { detached: true, stdio: 'ignore' }).unref()
      update(session.id, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Moved to the background.' } }] })
      remember(session, 'agent', `Started in the background: ${name}, ${String(n)} s.`)
      say(session.id, `Started in the background: ${name}, ${String(n)} s.`)
      return 'end_turn'
    }
    // A file of the workspace, as the agent would read it: `/read NAME`.
    case '/read': {
      const name = workspaceFile(argument ?? '')
      const path = join(session.cwd, name)
      const said = existsSync(path) ? `${name}: ${readFileSync(path, 'utf8').trim()}` : `${name}: no such file.`
      remember(session, 'agent', said)
      say(session.id, said)
      return 'end_turn'
    }
    case '/tool': {
      const toolCallId = `outil-${randomUUID().slice(0, 8)}`
      update(session.id, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: 'Edit demo.txt',
        kind: 'edit',
        status: 'in_progress',
        content: [{ type: 'diff', path: `${session.cwd}/demo.txt`, oldText: 'before\n', newText: 'after\n' }],
      })
      if (await pause(turn, 500)) return 'cancelled'
      update(session.id, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' })
      remember(session, 'agent', 'Tool done.')
      say(session.id, 'Tool done.')
      return 'end_turn'
    }
    // A file a tool returns, as Claude Code's `Read` gives an image: in the tool's content and in its raw
    // output, `/file <bytes> <seed>` (Agora's docs/specs/files.md, B1).
    case '/file': {
      const [, size, seed] = text.trim().split(/\s+/)
      const data = mockFile(Math.max(1, Math.min(6 * 1024 * 1024, Number(size) || 1)), Number(seed) || 0).toString('base64')
      const toolCallId = `outil-${randomUUID().slice(0, 8)}`
      update(session.id, { sessionUpdate: 'tool_call', toolCallId, title: 'Read image.png', kind: 'read', status: 'pending' })
      update(session.id, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'image', mimeType: 'image/png', data } }],
        rawOutput: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }],
      })
      remember(session, 'agent', 'File read.')
      say(session.id, 'File read.')
      return 'end_turn'
    }
    // The prompt answered with an error of the agent's, its process going on (docs/specs/delegation.md, D27).
    case '/turn-error': {
      fail(promptId, -32000, 'the model refused')
      return 'end_turn'
    }
    // One message of N characters (docs/specs/delegation.md, D19, U65).
    case '/words': {
      say(session.id, 'word '.repeat(Math.ceil(Number(argument) / 5)).slice(0, Number(argument)))
      return 'end_turn'
    }
    case '/big': {
      const kib = Math.min(n, 4096)
      for (let i = 0; i < kib; i++) say(session.id, `${String(i).padStart(5, '0')} ${'x'.repeat(1017)}\n`)
      remember(session, 'agent', `${String(kib)} KiB sent.`)
      return 'end_turn'
    }
    case '/raw': {
      // Lines written byte for byte as given (base64 of newline-separated lines), invalid UTF-8
      // included: what the log must keep or refuse.
      const bytes = Buffer.from(argument ?? '', 'base64')
      for (let start = 0; start < bytes.length; ) {
        const newline = bytes.indexOf(0x0a, start)
        const end = newline < 0 ? bytes.length : newline
        if (end > start) process.stdout.write(Buffer.concat([bytes.subarray(start, end), Buffer.from('\n')]))
        start = end + 1
      }
      return 'end_turn'
    }
    case '/invalid-then-valid': {
      // An answer to this very prompt whose body is invalid, then, a moment later, the valid one.
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 42 } })}\n`)
      if (await pause(turn, 1000)) return 'cancelled'
      return 'end_turn'
    }
    case '/answer-twice': {
      answerTwice = true
      return 'end_turn'
    }
    // What claude-agent-acp answers when the Claude Code process under it dies: an internal error,
    // the adapter itself still running.
    case '/fail':
      throw new Error('mock-agent: /fail asked, the agent process exited')
    case '/crash': {
      process.stderr.write('mock-agent: /crash asked, exiting with code 3\n')
      process.exit(3)
    }
    case '/fetch': {
      // /fetch [METHOD] URL [BODY…]
      const words = text.trim().split(/\s+/).slice(1)
      const method = /^[A-Z]+$/.test(words[0] ?? '') ? (words.shift() as string) : 'GET'
      const reply = await fetchOut(method, words.shift() ?? 'https://api.anthropic.com/v1/models', words.join(' '))
      remember(session, 'agent', reply)
      say(session.id, reply)
      return 'end_turn'
    }
    case '/sub': {
      // /sub {json}: sub-agents of its own, as claude-agent-acp and codex-acp report theirs to a client that declared
      // `subagents` (docs/specs/log.md, "Native sub-agents"); a cancelled turn stops none of them, as Claude Code's.
      const options = JSON.parse(text.trim().slice('/sub'.length).trim() || '{}') as SubOptions
      const stem = options.id ?? `sub-${randomUUID().slice(0, 8)}`
      if (options.preface) say(session.id, 'Starting sub-agents.')
      const all = Promise.all(
        Array.from({ length: options.count ?? 1 }, (_, i) =>
          subagent(session.id, `${stem}-${String(i + 1)}`, {
            ...options,
            permission: options.permission === true || options.permission === i + 1,
            title: options.title ?? ['Count the files', 'Read the changelog', 'List the tests'][i % 3]!,
          }),
        ),
      )
      if (!options.background) {
        const cancelled = await Promise.race([all.then(() => false), new Promise<boolean>((resolve) => {
          if (turn.cancelled) return resolve(true)
          turn.wake = () => resolve(true)
        })])
        if (cancelled) return 'cancelled'
        if (options.after !== undefined && (await pause(turn, options.after * 1000))) return 'cancelled'
      }
      remember(session, 'agent', 'Sub-agents done.')
      say(session.id, options.background ? 'Sub-agents started.' : 'Sub-agents done.')
      return 'end_turn'
    }
    case '/spawn_agent':
    case '/send_message':
    case '/stop_agent':
    case '/list_agents':
    case '/answer_agent': {
      // /<tool> {json}: a call to one of Agora's delegation tools, as a harness makes one (docs/specs/delegation.md): its
      // tool line, the call to Agora's MCP server, then its answer on the line and in a message.
      const name = text.trim().split(/\s/)[0]!.slice(1)
      const args = JSON.parse(text.trim().slice(name.length + 1).trim() || '{}') as Record<string, unknown>
      const toolCallId = `outil-${randomUUID().slice(0, 8)}`
      update(session.id, { sessionUpdate: 'tool_call', toolCallId, title: name, kind: 'other', status: 'in_progress', rawInput: args })
      const answer = await callAgora(name, args, turn)
      if (turn.cancelled) return 'cancelled'
      update(session.id, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: answer.isError ? 'failed' : 'completed',
        rawOutput: answer.text,
        content: [{ type: 'content', content: { type: 'text', text: answer.text } }],
      })
      const said = `${{ spawn_agent: 'Delegated', send_message: 'Sent', stop_agent: 'Stopped', list_agents: 'Listed', answer_agent: 'Answered' }[name] ?? name}: ${answer.text}`
      remember(session, 'agent', said)
      say(session.id, said)
      return 'end_turn'
    }
    case '/propose_merge': {
      // /propose_merge {json}: a `propose_merge` call (docs/specs/merge.md), as `/spawn_agent` makes its own.
      const args = JSON.parse(text.trim().slice('/propose_merge'.length).trim() || '{}') as Record<string, unknown>
      const toolCallId = `outil-${randomUUID().slice(0, 8)}`
      update(session.id, { sessionUpdate: 'tool_call', toolCallId, title: 'propose_merge', kind: 'other', status: 'in_progress', rawInput: args })
      const answer = await callAgora('propose_merge', args, turn)
      if (turn.cancelled) return 'cancelled'
      update(session.id, { sessionUpdate: 'tool_call_update', toolCallId, status: answer.isError ? 'failed' : 'completed', rawOutput: answer.text, content: [{ type: 'content', content: { type: 'text', text: answer.text } }] })
      remember(session, 'agent', `Proposed: ${answer.text}`)
      say(session.id, `Proposed: ${answer.text}`)
      return 'end_turn'
    }
    case '/recall': {
      const said = session.history.filter((entry) => entry.role === 'user').map((entry) => `"${entry.text}"`)
      const text = `You told me, in order: ${said.join(', ')}.`
      remember(session, 'agent', text)
      say(session.id, text)
      return 'end_turn'
    }
    default: {
      const users = session.history.filter((entry) => entry.role === 'user')
      const previous = users.at(-2)
      const reply = `Echo #${String(users.length)}: ${text}.${previous === undefined ? '' : ` Before, you told me "${previous.text}".`}`
      remember(session, 'agent', reply)
      say(session.id, reply)
      return 'end_turn'
    }
  }
}

/**
 * A request through HTTPS_PROXY, the way a real harness goes out (docs/specs/credentials.md): CONNECT to
 * the proxy, then TLS trusted by the system store plus NODE_EXTRA_CA_CERTS. Answers with what came back.
 */
async function fetchOut(method: string, address: string, requestBody: string): Promise<string> {
  let target: URL
  try {
    target = new URL(address)
  } catch {
    return `invalid URL: ${address}`
  }
  if (target.protocol !== 'https:') return 'https:// only'
  const proxy = process.env.HTTPS_PROXY
  if (proxy === undefined || proxy === '') return 'HTTPS_PROXY missing'
  const authority = `${target.hostname}:${target.port === '' ? '443' : target.port}`
  try {
    const socket = await new Promise<Socket>((resolve, reject) => {
      const connect = httpRequest(proxy, { method: 'CONNECT', path: authority, headers: { host: authority } })
      connect.once('connect', (response, tunnel) => {
        if (response.statusCode === 200) return resolve(tunnel)
        tunnel.destroy()
        reject(new Error(`CONNECT ${authority} refused by the proxy: ${String(response.statusCode)}`))
      })
      connect.once('error', reject)
      connect.setTimeout(15_000, () => connect.destroy(new Error('CONNECT unanswered')))
      connect.end()
    })
    const secure = tlsConnect({ socket, servername: target.hostname })
    await new Promise<void>((resolve, reject) => {
      secure.once('secureConnect', resolve)
      secure.once('error', reject)
    })
    const payload = Buffer.from(requestBody)
    const requestHead = `${method} ${target.pathname}${target.search} HTTP/1.1\r\nHost: ${target.host}\r\nAccept: */*\r\nUser-Agent: agora-mock\r\nConnection: close\r\n`
    secure.write(`${requestHead}${payload.length > 0 ? `Content-Type: application/json\r\nContent-Length: ${String(payload.length)}\r\n` : ''}\r\n`)
    if (payload.length > 0) secure.write(payload)
    const chunks: Buffer[] = []
    for await (const chunk of secure) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    const [head = '', body = ''] = raw.split('\r\n\r\n', 2)
    return `${head.split('\r\n')[0] ?? '?'} — ${body.slice(0, 300)}`
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : String(error)}`
  }
}

function fail(id: Id | undefined, code: number, message: string): void {
  if (id !== undefined) send({ id, error: { code, message } })
}

async function handle(message: Message): Promise<void> {
  if (message.method === undefined) {
    // A response to one of our requests (session/request_permission).
    if (message.id !== undefined) outgoing.get(message.id)?.(message)
    if (message.id !== undefined) outgoing.delete(message.id)
    return
  }
  if (message.method !== 'initialize' && !initialized) return fail(message.id, -32603, 'Not initialized')
  const params = message.params ?? {}
  switch (message.method) {
    case 'initialize': {
      if (initialized) return fail(message.id, -32603, 'Already initialized')
      initialized = true
      const delay = Number(process.env.AGORA_MOCK_INITIALIZE_DELAY_MS ?? 0)
      if (delay > 0) {
        mkdirSync(join(home, '.mock-agent'), { recursive: true })
        appendFileSync(join(home, '.mock-agent', 'initialize-requests'), `${String(message.id)}\n`)
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
      // An answer whose body the schema refuses, for the log's validation (docs/specs/log.md, L41).
      if (process.env.AGORA_MOCK_INITIALIZE_INVALID === '1') return send({ id: message.id, result: { protocolVersion: 'one' } })
      return send({
        id: message.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
            sessionCapabilities: { resume: {} },
          },
          agentInfo: { name: 'agora-mock-agent', title: 'The lab\'s mock agent', version: '1.0.0' },
          authMethods: [],
          // AGORA_MOCK_NO_STEERING=1: as opencode, no message into a running turn.
          ...(process.env.AGORA_MOCK_NO_STEERING === '1' ? {} : { _meta: { steering: { supported: true } } }),
        },
      })
    }
    case 'session/new': {
      const session: Session = { id: randomUUID(), cwd: String(params.cwd ?? '/home/harness/work'), history: [], settings: defaults() }
      sessions.set(session.id, session)
      send({ id: message.id, result: { sessionId: session.id, configOptions: configOptions(session) } })
      return update(session.id, { sessionUpdate: 'available_commands_update', availableCommands: COMMANDS })
    }
    case 'session/set_config_option': {
      const session = sessions.get(String(params.sessionId))
      if (session === undefined) return fail(message.id, -32002, `unknown session: ${String(params.sessionId)}`)
      const setting = SETTINGS.find((s) => s.id === params.configId)
      if (setting === undefined || typeof params.value !== 'string' || !setting.values.includes(params.value))
        return fail(message.id, -32602, `invalid setting: ${String(params.configId)}=${String(params.value)}`)
      // AGORA_MOCK_SILENT_SETTINGS=1: an agent that never answers a change of setting.
      if (process.env.AGORA_MOCK_SILENT_SETTINGS === '1') return
      // Answered after a while, as an agent that reloads its model does: the change can be seen pending.
      await new Promise((resolve) => setTimeout(resolve, 400))
      if (params.value === 'mock-broken') return fail(message.id, -32603, 'this model cannot be used')
      session.settings[setting.id] = params.value
      return send({ id: message.id, result: { configOptions: configOptions(session) } })
    }
    case 'session/load':
    case 'session/resume': {
      const session = readSession(String(params.sessionId), String(params.cwd ?? '/home/harness/work'))
      if (session === null) return fail(message.id, -32002, `session inconnue : ${String(params.sessionId)}`)
      sessions.set(session.id, session)
      if (message.method === 'session/load') {
        for (const entry of session.history) {
          update(session.id, {
            sessionUpdate: entry.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
            content: { type: 'text', text: entry.text },
          })
        }
      }
      send({ id: message.id, result: { configOptions: configOptions(session) } })
      return update(session.id, { sessionUpdate: 'available_commands_update', availableCommands: COMMANDS })
    }
    case 'session/prompt': {
      const session = sessions.get(String(params.sessionId))
      if (session === undefined) return fail(message.id, -32002, `session inconnue : ${String(params.sessionId)}`)
      if (turns.has(session.id)) return fail(message.id, -32603, 'a turn is already in progress')
      const blocks = Array.isArray(params.prompt) ? (params.prompt as Block[]) : []
      const received = blocks.map(describe).filter((d) => d !== null)
      if (received.length > 0) say(session.id, `Received ${received.join('; ')}.\n\n`)
      const text = words(blocks)
      remember(session, 'user', text)
      const turn: Turn = { cancelled: false, wake: () => {}, steering: 'injected', steered: [] }
      turns.set(session.id, turn)
      try {
        promptId = message.id
        const stopReason = await prompt(session, text, turn)
        send({ id: message.id, result: { stopReason } })
        if (answerTwice) send({ id: message.id, result: { stopReason } })
        answerTwice = false
      } finally {
        turns.delete(session.id)
      }
      return
    }
    case 'session/cancel': {
      // A sub-agent's own: it stops, its parent's turn goes on.
      const sub = subagents.get(String(params.sessionId))
      if (sub !== undefined) {
        sub.cancelled = true
        sub.wake()
        return
      }
      const turn = turns.get(String(params.sessionId))
      if (turn !== undefined) {
        turn.cancelled = true
        turn.wake()
      }
      return
    }
    // A message for the running turn, as claude-agent-acp and codex-acp take one: `promptRequired` with no turn running.
    case '_session/steering': {
      if (process.env.AGORA_MOCK_NO_STEERING === '1') return fail(message.id, -32601, `unknown method: ${message.method}`)
      const session = sessions.get(String(params.sessionId))
      if (session === undefined) return fail(message.id, -32002, `session inconnue : ${String(params.sessionId)}`)
      const turn = turns.get(session.id)
      if (turn === undefined) return send({ id: message.id, result: { outcome: 'promptRequired', reason: 'noRunningTurn' } })
      if (turn.steering === 'error') return fail(message.id, -32000, 'steering refused')
      if (turn.steering === 'silent') return
      if (turn.steering === 'promptRequired') return send({ id: message.id, result: { outcome: 'promptRequired', reason: 'noRunningTurn' } })
      if (turn.steering === 'failed') return send({ id: message.id, result: { outcome: 'failed', message: 'steering failed' } })
      const text = words(Array.isArray(params.prompt) ? (params.prompt as Block[]) : [])
      remember(session, 'user', text)
      turn.steered.push(text)
      // `late`: answered after a while, for a restart in between (docs/specs/log.md, L116).
      if (turn.steering === 'late') await new Promise((resolve) => setTimeout(resolve, 2500))
      return send({ id: message.id, result: { outcome: 'injected' } })
    }
    default:
      return fail(message.id, -32601, `unknown method: ${message.method}`)
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim() === '') return
  let message: Message
  try {
    message = JSON.parse(line) as Message
  } catch {
    return send({ id: null as unknown as Id, error: { code: -32700, message: 'JSON invalide' } })
  }
  handle(message).catch((error: unknown) => fail(message.id, -32603, error instanceof Error ? error.message : String(error)))
})
process.stdin.on('end', () => process.exit(0))
