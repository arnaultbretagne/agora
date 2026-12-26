// Plays acceptance cases of docs/specs/executions.md (E…, E30 on opencode, E31 on codex, E33 on all three), docs/specs/log.md (L…, L121 and L122 on the real harnesses) and
// docs/specs/credentials.md (C1–C4, C7–C16, C23–C26, C38) against the DEPLOYED lab, with real Kata sandboxes destroyed by
// Agent Sandbox at their deadline. C3 is a real, billed prompt: on haiku, one short answer. C4
// writes a dated file to GITHUB_A. C8–C13 look into the Pods and the gateway through KUBECTL
// (default `kubectl`), as the operator: a warm Pod has no execution to speak for it.
// Usage: AGORA_TOKEN=<the cases' service token> node apps/server/scripts/live-cases.ts http://<server>:8080 [case IDs…]
// (the receiver is on port 8081). The token proves who calls (docs/specs/log.md, "Identity"): it stands for the
// cases' owner below; a server with IDENTITY `none` takes no token.
// Each check's output is evidence for docs/reliability (docs/reliability/README.md).
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { LIMIT_ENDPOINTS, LIMITS_NOT_READ, LIMITS_WITHOUT_POOL } from '@agora/credentials'
import { canonical, fold, subagentOf, type Entry, type State, type Turn } from '@agora/log'

const base = process.argv[2] ?? 'http://127.0.0.1:8080'
// Every Workstream the cases create belongs to this owner — the one their service token stands for, the one the body
// names with IDENTITY `none`: no e-mail lists it, and purge-live-cases.sql removes them.
const OWNER = 'c45e0000-0000-4000-8000-000000000000'
const receiver = base.replace(/:8080$/, ':8081')
/** What every request to port 8080 carries: the cases' service token, when given. */
const auth: Record<string, string> = process.env.AGORA_TOKEN ? { authorization: `Bearer ${process.env.AGORA_TOKEN}` } : {}
const only = new Set(process.argv.slice(3).map((id) => id.toUpperCase()))
type Json = Record<string, any>

async function api(method: string, path: string, body?: unknown): Promise<Json> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...auth },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(90_000),
  })
  if (response.status === 401) throw new Error(`${method} ${path}: 401, the server asks for a proof — set AGORA_TOKEN to the cases' service token`)
  const text = await response.text()
  // Plain JSON: the runner compares numbers, and needs no integer beyond 2^53.
  return { status: response.status, ...((text === '' ? {} : JSON.parse(text)) as Json) }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until<T>(what: string, find: () => Promise<T | undefined | null | false> | T | undefined | null | false, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await Promise.resolve()
      .then(find)
      .catch(() => undefined)
    if (found !== undefined && found !== null && found !== false) return found
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`)
    await sleep(250)
  }
}

/** The mechanics' view of an execution: claim, deadline, Pod, launch type, connection. */
const view = async (execution: string) => ((await api('GET', '/api/executions')).executions as Json[]).find((v) => v.execution === execution)
const anchorText = async (id: string) => (await fetch(`${base}/api/anchors/${id}/content`, { headers: auth })).text()

/** A Workstream of the lab, read through its entries and the log's own fold. */
class Workstream {
  readonly id = randomUUID()
  execution = ''
  session = ''
  async entries(): Promise<Entry[]> {
    return ((await (await fetch(`${base}/api/workstreams/${this.id}/entries`, { headers: auth })).json()) as Entry[]) ?? []
  }
  async state(): Promise<State> {
    return fold(await this.entries())
  }
  command(kind: string, target: Json = {}, body: Json = {}, id = randomUUID()): Promise<Json> {
    return api('POST', `/api/workstreams/${this.id}/commands`, { id, kind, target, body })
  }
  /** Creates the Workstream and its execution; resolves once its Session is open. */
  async open(pool: string, body: Json = {}): Promise<{ ms: number }> {
    const started = Date.now()
    if (this.execution === '') await api('POST', '/api/workstreams', { id: this.id, owner: OWNER })
    const created = await this.command('Create', {}, { pool, ...body })
    if (created.status !== 200) throw new Error(`Create refused: ${JSON.stringify(created)}`)
    this.execution = String(created.execution)
    const e = await until('Session open', async () => {
      const current = (await this.state()).current
      return current?.id === this.execution && current.session && current.connection ? current : null
    }, 120_000)
    this.session = e.session!
    return { ms: Date.now() - started }
  }
  /** A Write, once the pool's opening settings are applied: until then it is refused, `settings_pending`. */
  async write(text: string): Promise<Json> {
    for (const deadline = Date.now() + 30_000; ; await sleep(200)) {
      const written = await this.command('Write', { execution: this.execution, session: this.session }, { prompt: [{ type: 'text', text }] })
      if (written.reason !== 'settings_pending' || Date.now() > deadline) return written
    }
  }
  async turn(status: string | string[], timeoutMs = 60_000): Promise<Turn> {
    const wanted = Array.isArray(status) ? status : [status]
    return until(`turn ${wanted.join('|')}`, async () => {
      const latest = [...(await this.state()).turns.values()].at(-1)
      return latest && wanted.includes(latest.status) ? latest : undefined
    }, timeoutMs)
  }
  stop(): Promise<Json> {
    return this.command('Stop', { execution: this.execution })
  }
  async said(): Promise<string> {
    return (await this.entries())
      .filter((x) => x.kind === 'acp' && x.direction === 'in' && x.method === 'session/update')
      .map((x) => (x.content.params as Json)?.update)
      .filter((u) => u?.sessionUpdate === 'agent_message_chunk')
      .map((u) => String(u.content?.text ?? ''))
      .join('')
  }
  ended(timeoutMs: number): Promise<Entry> {
    return until('execution.ended', async () => (await this.entries()).find((x) => x.kind === 'execution.ended' && x.execution === this.execution), timeoutMs)
  }
}

const results: { id: string; label: string; ok: boolean; detail: string }[] = []
async function check(id: string, label: string, body: () => Promise<string>): Promise<void> {
  if (only.size > 0 && !only.has(id)) return
  const started = Date.now()
  try {
    const detail = await body()
    results.push({ id, label, ok: true, detail })
    console.log(`✔ ${id.padEnd(3)} ${label} — ${detail} (${String(Math.round((Date.now() - started) / 1000))} s)`)
  } catch (error) {
    results.push({ id, label, ok: false, detail: error instanceof Error ? error.message : String(error) })
    console.log(`✖ ${id.padEnd(3)} ${label} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

// Short leases in the lab: a stopped sandbox is destroyed at its deadline, at most a lease later.
const SHORT = { limits: { leaseSeconds: 60 } }
const active = async () => ((await api('GET', '/api/executions')).executions as Json[]).length

// ---------------------------------------------------------------- setup

const pools = (await api('GET', '/api/pools')).pools as Json[]
const mock = pools.find((p) => p.harness === 'mock')!.name as string
const claude = pools.find((p) => p.harness === 'claude-code')?.name as string | undefined
const opencode = pools.find((p) => p.harness === 'opencode')?.name as string | undefined
const codex = pools.find((p) => p.harness === 'codex')?.name as string | undefined
await until('room under the quota', async () => (await active()) <= 2, 660_000)
await until('warm pool full', async () => ((await api('GET', '/api/pools')).pools as Json[]).find((p) => p.name === mock)?.readyReplicas === 2, 120_000)
console.log(`pools: ${pools.map((p) => `${p.name as string} (${p.harness as string})`).join(', ')}`)

const a = new Workstream()

await check('E1', 'Create from a warm pool', async () => {
  const { ms } = await a.open(mock)
  const launch = await until('launchType', async () => (await view(a.execution))?.launchType, 10_000)
  assert(launch === 'warm', `launch ${String(launch)}`)
  const initialize = (await a.entries()).find((x) => x.kind === 'acp' && x.direction === 'in' && x.correlated_method === 'initialize')
  assert(initialize !== undefined, 'no initialize answered before ready')
  return `ready in ${String(ms)} ms, launch ${String(launch)}, initialize answered by ${String((initialize.content.result as Json)?.agentInfo?.name)}`
})

await check('E2', 'Create beyond the warm pool', async () => {
  // A has taken one of the two warm sandboxes; three claims at once outrun what the pool holds.
  const started = Date.now()
  const opened = [new Workstream(), new Workstream(), new Workstream()]
  const timings = await Promise.all(opened.map(async (w) => {
    await w.open(mock, SHORT)
    const launch = await until('launchType', async () => (await view(w.execution))?.launchType, 10_000)
    return { launch: String(launch), ms: Date.now() - started }
  }))
  for (const w of opened) await w.stop()
  const slow = timings.filter((t) => t.ms > 1500)
  assert(slow.length >= 1, `everything was already ready: ${JSON.stringify(timings)}`)
  return timings.map((t) => `${t.launch} ${String(t.ms)} ms`).join('; ')
})

await check('E3', 'Create replayed with the same command id', async () => {
  const w = new Workstream()
  await api('POST', '/api/workstreams', { id: w.id, owner: OWNER })
  const id = randomUUID()
  const [first, second] = await Promise.all([w.command('Create', {}, { pool: mock, ...SHORT }, id), w.command('Create', {}, { pool: mock, ...SHORT }, id)])
  // The replay is read back from the database: the same members, maybe in another order.
  assert(first.status === 200 && canonical(first) === canonical(second), JSON.stringify({ first, second }))
  w.execution = String(first.execution)
  const claims = ((await api('GET', '/api/executions')).executions as Json[]).filter((v) => v.execution === w.execution).length
  assert(claims === 1 && (await w.state()).executions.size === 1, `${String(claims)} claims`)
  await until('opened', async () => (await w.state()).current?.session, 120_000)
  await w.stop()
  return `the same answer twice, execution ${w.execution.slice(0, 8)}…, a single claim`
})

await check('E4', 'Pool not in the catalogue, quota', async () => {
  const w = new Workstream()
  await api('POST', '/api/workstreams', { id: w.id, owner: OWNER })
  const outside = await w.command('Create', {}, { pool: 'no-such-pool' })
  assert(outside.status === 409 && outside.reason === 'unknown_pool', JSON.stringify(outside))
  let refused: Json | null = null
  const opened: Workstream[] = []
  for (let i = 0; i < 8 && refused === null; i++) {
    const x = new Workstream()
    await api('POST', '/api/workstreams', { id: x.id, owner: OWNER })
    const answer = await x.command('Create', {}, { pool: mock, ...SHORT })
    if (answer.reason === 'quota') refused = answer
    else {
      x.execution = String(answer.execution)
      opened.push(x)
    }
  }
  assert(refused !== null, 'never refused')
  for (const x of opened) await until('stopped', async () => (await x.stop()).status === 200, 120_000).catch(() => undefined)
  return `"${String(outside.reason)}"; "${String(refused.reason)}"`
})

await check('L9', 'Write during a turn', async () => {
  assert((await a.write('/sleep 8')).status === 200, 'Write refused')
  await a.turn('in_progress', 10_000)
  const refused = await a.write('too early')
  assert(refused.status === 409 && refused.reason === 'turn_active', JSON.stringify(refused))
  return `"${String(refused.reason)}"`
})

await check('L12', 'Cancel on an uncertain turn still running', async () => {
  const running = await a.turn('in_progress', 10_000)
  const cut = await api('POST', `/api/test/executions/${a.execution}/drop-bridge`, { pauseSeconds: 2 })
  assert(cut.accepted === true, JSON.stringify(cut))
  const turn = await a.turn('uncertain', 15_000)
  assert(turn.id === running.id, 'another turn')
  await until('reconnected', async () => (await a.state()).current?.connection, 30_000)
  assert((await a.command('Cancel', { execution: a.execution, turn: turn.id })).status === 200, 'Cancel refused')
  const ended = await a.turn('cancelled', 30_000)
  assert(ended.id === turn.id, 'another turn')
  assert((await a.write('after the cancel')).status === 200, 'Write refused after the cancel')
  await a.turn('done', 30_000)
  const cancels = (await a.entries()).filter((x) => x.kind === 'acp' && x.direction === 'out' && x.method === 'session/cancel')
  assert(cancels.length === 1, `${String(cancels.length)} session/cancel`)
  return 'uncertain after the cut, one session/cancel, cancelled, then a Write accepted'
})

let lost = ''
await check('E27', 'Agora away while the adapter writes', async () => {
  assert((await a.write('/silence 1')).status === 200, 'Write refused')
  await a.turn('in_progress', 10_000)
  const cut = await api('POST', `/api/test/executions/${a.execution}/drop-bridge`, { pauseSeconds: 10 })
  assert(cut.accepted === true, JSON.stringify(cut))
  await a.turn('uncertain', 15_000)
  await a.turn('done', 60_000)
  // The adapter keeps writing while Agora is away: the pipe holds what is unread, then blocks it.
  const before = (await a.entries()).length
  assert((await a.write('/big 3600')).status === 200, 'Write refused')
  await until('first chunk', async () => (await a.entries()).slice(before).some((x) => x.kind === 'acp' && x.method === 'session/update'), 10_000)
  const away = await api('POST', `/api/test/executions/${a.execution}/drop-bridge`, { pauseSeconds: 10 })
  assert(away.accepted === true, JSON.stringify(away))
  await a.turn('done', 120_000)
  const numbered = (await a.entries()).slice(before)
    .filter((x) => x.kind === 'acp' && x.method === 'session/update')
    .map((x) => String((x.content.params as Json)?.update?.content?.text))
    .filter((text) => /^\d{5} /.test(text))
  // Lines already sent into the cut connection may be lost (the relay's rule); what was still unread
  // arrives complete: in order, without a repeat, one gap at most, at the cut, and the end.
  const indexes = numbered.map((text) => Number(text.slice(0, 5)))
  assert(indexes.every((n, i) => i === 0 || n > indexes[i - 1]!), 'output out of order or repeated')
  const gaps = indexes.flatMap((n, i) => (i > 0 && n !== indexes[i - 1]! + 1 ? [{ from: indexes[i - 1]! + 1, to: n - 1 }] : []))
  assert(indexes[0] === 0 && indexes.at(-1) === 3599 && gaps.length <= 1, `gaps ${JSON.stringify(gaps)}, ${String(indexes.length)}/3600`)
  const gap = gaps[0]
  lost = gap === undefined ? 'none lost' : `${String(gap.to - gap.from + 1)} lines in flight lost at the cut (${String(gap.from)}–${String(gap.to)})`
  return `output written while Agora was away arrived in order, short and large; ${lost}`
})

async function restartLab(mode: 'clean' | 'kill'): Promise<void> {
  await api('POST', '/api/test/restart', { mode }).catch(() => undefined)
  await until('lab down', async () => fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1000) }).then(() => false, () => true), 30_000).catch(() => true)
  await until('lab back', async () => fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false), 180_000)
}

for (const [id, mode] of [['L17', 'clean'], ['L18', 'kill']] as const) {
  await check(id, `Agora ${mode === 'clean' ? 'stopped cleanly' : 'killed'} during a dispatched turn`, async () => {
    assert((await a.write('/sleep 20')).status === 200, 'Write refused')
    const turn = await a.turn('in_progress', 10_000)
    const connection = (await a.state()).current!.connection!
    await restartLab(mode)
    const broken = await until('the break', async () => (await a.entries()).find((x) => x.kind === 'execution.break' && x.content.connection === connection), 60_000)
    assert(broken.content.clean === (mode === 'clean'), `break clean=${String(broken.content.clean)}`)
    const status = (await a.state()).turns.get(turn.id)?.status
    assert(status === (mode === 'clean' ? 'in_progress' : 'uncertain'), `turn ${String(status)}`)
    await a.turn('done', 60_000)
    const entries = await a.entries()
    const prompts = entries.filter((x) => x.kind === 'acp' && x.direction === 'out' && x.method === 'session/prompt' && x.position === turn.requestPosition)
    const markers = entries.filter((x) => x.kind === 'acp.dispatching' && x.content.requestPosition === turn.requestPosition)
    const initialize = entries.filter((x) => x.kind === 'acp' && x.direction === 'out' && x.method === 'initialize' && x.execution === a.execution)
    assert(prompts.length === 1 && markers.length === 1 && initialize.length === 1, JSON.stringify({ prompts: prompts.length, markers: markers.length, initialize: initialize.length }))
    return `break clean=${String(broken.content.clean)}, turn ${String(status)} then done; one dispatch, one initialize`
  })
}

await a.stop()
await until('room under the quota', async () => (await active()) <= 2, 240_000)

// The deadline cases wait on real destructions by Agent Sandbox: they run side by side.
let anchorToRestore = ''
const parallel: Promise<void>[] = []
parallel.push((async () => {
  const w = new Workstream()
  let granted = ''
  await check('E12', 'Deadline during a turn', async () => {
    await w.open(mock, SHORT)
    assert((await w.write('/sleep 45')).status === 200, 'Write refused')
    const turn = await w.turn('in_progress', 10_000)
    const admitted = (await view(w.execution))!.shutdownTime as string
    const later = await until('re-armed', async () => {
      const x = await view(w.execution)
      return x !== undefined && x.shutdownTime !== admitted ? (x.shutdownTime as string) : undefined
    }, 40_000)
    const cap = Date.parse(turn.startedAt!) + 3600 * 1000
    assert(Date.parse(later) <= cap && Date.parse(later) > Date.parse(admitted), 'not moved forward under the cap')
    await w.turn('done', 60_000)
    granted = (await view(w.execution))!.shutdownTime as string
    return `deadline ${admitted} → ${later} during the turn`
  })
  await check('E13', 'End of turn', async () => {
    await sleep(25_000)
    const x = await view(w.execution)
    assert(x?.shutdownTime === granted, `moved outside a turn: ${String(x?.shutdownTime)}`)
    return `deadline ${granted} set at the end of the turn, unchanged 25 s later`
  })
  await check('E14', 'Deadline reached between two turns', async () => {
    const end = await w.ended(150_000)
    assert(typeof end.content.anchor === 'string', JSON.stringify(end.content))
    return `destroyed by Agent Sandbox; anchor ${String(end.content.anchor)} pushed by the Pod`
  })
})())
parallel.push(check('E42', 'A turn longer than the turn cap a Create names', async () => {
  const w = new Workstream()
  await w.open(mock, { limits: { leaseSeconds: 60, turnCapSeconds: 30 } })
  assert((await w.write('/sleep 120')).status === 200, 'Write refused')
  const turn = await w.turn('done', 150_000)
  const x = await view(w.execution)
  assert(x !== undefined && !x.ending && Date.parse(String(x.shutdownTime)) > Date.now(), JSON.stringify(x))
  const e = (await w.state()).executions.get(w.execution)
  assert(e !== undefined && !e.lost && !e.ended, JSON.stringify(e))
  await w.stop()
  return `turn ${turn.status} after 120 s, deadline ${String(x.shutdownTime)}, neither ending nor lost`
}))
parallel.push(check('E44', 'Work running at the ceiling', async () => {
  const w = new Workstream()
  await w.open(mock, { limits: { leaseSeconds: 60, ceilingSeconds: 30 } })
  assert((await w.write('/background 600 never.txt')).status === 200, 'Write refused')
  const turn = await w.turn('done', 30_000)
  const end = await w.ended(150_000)
  const cap = Date.parse(turn.startedAt!) + 30_000
  assert(typeof end.content.anchor === 'string' && Date.parse(end.time) >= cap, JSON.stringify({ end: end.content, at: end.time }))
  return `ended ${String(Date.parse(end.time) - cap)} ms after the ceiling, work still running; anchor ${String(end.content.anchor)}`
}))
parallel.push(check('E16', 'Stop', async () => {
  const w = new Workstream()
  await w.open(mock, SHORT)
  assert((await w.write('mirabelle')).status === 200, 'Write refused')
  await w.turn('done', 30_000)
  const before = (await view(w.execution))!.shutdownTime
  assert((await w.stop()).status === 200, 'Stop refused')
  const end = await w.ended(150_000)
  assert((await view(w.execution)) === undefined, 'still followed')
  assert(typeof end.content.anchor === 'string', JSON.stringify(end.content))
  assert((await anchorText(String(end.content.anchor))).includes('mirabelle'), 'anchor without mirabelle')
  anchorToRestore = String(end.content.anchor)
  return `stopped, destroyed at the deadline ${String(before)}; anchor ${anchorToRestore}`
}))
parallel.push(check('E17', 'Stop during a turn', async () => {
  const w = new Workstream()
  await w.open(mock, SHORT)
  assert((await w.write('/sleep 120')).status === 200, 'Write refused')
  await w.turn('in_progress', 10_000)
  assert((await w.stop()).status === 200, 'Stop refused')
  await w.turn('cancelled', 30_000)
  const end = await w.ended(150_000)
  assert(typeof end.content.anchor === 'string', JSON.stringify(end.content))
  return `turn cancelled, destroyed at the deadline, anchor ${String(end.content.anchor)}`
}))
await Promise.all(parallel)

await check('E18', 'Restore an anchor', async () => {
  const w = new Workstream()
  const { ms } = await w.open(mock, { anchor: anchorToRestore, ...SHORT })
  const opened = (await w.entries()).findLast((x) => x.kind === 'session.opened')!
  assert(opened.content.origin === anchorToRestore, `origin ${String(opened.content.origin)}`)
  assert((await w.write('/recall')).status === 200, 'Write refused')
  await w.turn('done', 30_000)
  assert((await w.said()).includes('mirabelle'), 'amnesiac')
  await w.stop()
  return `ready in ${String(ms)} ms, a new Session on ACP session ${String(opened.content.acpId).slice(0, 8)}…, the agent remembers "mirabelle"`
})

await check('E19', 'Adapter died', async () => {
  const w = new Workstream()
  await w.open(mock, SHORT)
  assert((await w.write('before the fall')).status === 200, 'Write refused')
  await w.turn('done', 30_000)
  assert((await w.write('/crash')).status === 200, 'Write refused')
  const lost = await until('lost', async () => (await w.entries()).find((x) => x.kind === 'execution.lost'), 20_000)
  // The deadline moved to now: the lease of the turn before would have kept it 60 s ahead.
  const shutdown = await until('the deadline moved', async () => {
    const at = (await view(w.execution))?.shutdownTime
    return at && Date.parse(String(at)) <= Date.parse(String(lost.time)) + 5_000 ? String(at) : null
  }, 20_000)
  const end = await w.ended(60_000)
  assert(lost.content.reason === 'adapter_exited' && typeof end.content.anchor === 'string', JSON.stringify({ lost: lost.content, end: end.content }))
  assert((await anchorText(String(end.content.anchor))).includes('before the fall'), 'empty anchor')
  const after = Math.round((Date.parse(String(end.time)) - Date.parse(String(lost.time))) / 1000)
  return `lost (adapter_exited) at ${String(lost.time)}, deadline moved to ${shutdown}; ended ${String(after)} s after the loss, anchor ${String(end.content.anchor)} pushed despite the dead adapter`
})

await check('E20', 'Tokens refused', async () => {
  const w = new Workstream()
  await w.open(mock, SHORT)
  const probe = await api('POST', `/api/test/executions/${w.execution}/probe-auth`)
  const rows = probe.results as Json[]
  const bad = rows.slice(0, -1).filter((r) => r.info !== 401 || r.acp !== 401)
  assert(bad.length === 0 && rows.at(-1)!.info === 200 && rows.at(-1)!.acp === 101, JSON.stringify(rows))
  await w.stop()
  return rows.map((r) => `${String(r.case)} ${String(r.info)}/${String(r.acp)}`).join('; ')
})

await check('E21', 'Anchor push without a valid projected token', async () => {
  const body = JSON.stringify({ format: 'agora-anchor/1', harness: 'mock', files: [], stable: true })
  const before = ((await api('GET', '/api/anchors')).anchors as Json[]).length
  const statuses: number[] = []
  for (const headers of [{}, { authorization: 'Bearer not-a-token' }] as Record<string, string>[]) {
    statuses.push((await fetch(`${receiver}/anchors`, { method: 'POST', body, headers })).status)
  }
  const after = ((await api('GET', '/api/anchors')).anchors as Json[]).length
  assert(statuses.every((status) => status === 401) && after === before, JSON.stringify({ statuses, before, after }))
  return `no token ${String(statuses[0])}, fake token ${String(statuses[1])}; nothing stored`
})

await check('E22', 'Real harness (claude-code)', async () => {
  if (claude === undefined) throw new Error('no claude-code pool')
  const w = new Workstream()
  const { ms } = await w.open(claude, SHORT)
  const init = (await w.entries()).find((x) => x.kind === 'acp' && x.direction === 'in' && x.correlated_method === 'initialize')!
  assert((await w.write('Just answer: ok')).status === 200, 'Write refused')
  const answered = await w.turn(['done', 'failed'], 120_000).catch(() => null)
  if (answered === null) {
    const turn = await w.turn(['in_progress', 'uncertain'], 5_000)
    await w.command('Cancel', { execution: w.execution, turn: turn.id })
  }
  await w.stop()
  const end = await w.ended(180_000)
  let restored = 'no anchor to restore'
  if (typeof end.content.anchor === 'string') {
    const back = new Workstream()
    await back.open(claude, { anchor: end.content.anchor, ...SHORT })
    const opened = (await back.entries()).findLast((x) => x.kind === 'session.opened')!
    restored = `restored by ${opened.content.origin === end.content.anchor ? 'session/resume' : '?'} (ACP session ${String(opened.content.acpId).slice(0, 8)}…)`
    await back.stop()
  }
  const info = (init.content.result as Json)?.agentInfo
  return `ready in ${String(ms)} ms, ${String(info?.name)}@${String(info?.version)}, prompt: ${answered === null ? 'no answer in 120 s, cancelled' : answered.status}; ${restored}`
})

await check('E30', 'Real harness (opencode)', async () => {
  if (opencode === undefined) throw new Error('no opencode pool')
  const w = new Workstream()
  const { ms } = await w.open(opencode, SHORT)
  const init = (await w.entries()).find((x) => x.kind === 'acp' && x.direction === 'in' && x.correlated_method === 'initialize')!
  const agent = (init.content.result as Json)?.agentInfo
  const launch = (await view(w.execution))?.launchType
  assert(agent?.name === 'OpenCode' && launch === 'warm', `${String(agent?.name)}, ${String(launch)}`)
  const started = Date.now()
  assert((await w.write('Remember the word mirabelle. What is the capital of France? Answer in one word.')).status === 200, 'Write refused')
  const turn = await w.turn(['done', 'failed'], 180_000)
  const answer = await w.said()
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  // Read again by the mechanics after the turn: every tunnel the harness opened, since it started.
  const out = await until('counters after the turn', async () => ((await view(w.execution))?.outbound?.tunnels ?? 0) > 0 && (await view(w.execution))!.outbound, 15_000)
  const targets = Object.keys(out.targets ?? {})
  assert(turn.status === 'done' && /paris/i.test(answer), `turn ${turn.status}: ${answer.slice(0, 120)}`)
  assert(out.refused === 0 && targets.every((target) => target === 'token-plan-ams.xiaomimimo.com:443'), `refused ${String(out.refused)}, ${targets.join(', ')}`)
  await w.stop()
  const end = await w.ended(180_000)
  assert(typeof end.content.anchor === 'string', JSON.stringify(end.content))
  const back = new Workstream()
  const restored = await back.open(opencode, { anchor: end.content.anchor, ...SHORT })
  const opened = (await back.entries()).findLast((x) => x.kind === 'session.opened')!
  assert(opened.content.origin === end.content.anchor, `origin ${String(opened.content.origin)}`)
  assert((await back.write('Which word did I ask you to remember? Answer with that word only.')).status === 200, 'Write refused')
  await back.turn(['done', 'failed'], 180_000)
  const recalled = await back.said()
  await back.stop()
  assert(/mirabelle/i.test(recalled), `amnesiac: ${recalled.slice(0, 120)}`)
  return `ready in ${String(ms)} ms (${String(launch)}), ${String(agent.name)}@${String(agent.version)}; "${answer.trim().slice(0, 30)}" in ${seconds} s; tunnels ${targets.join(', ')} ×${String(out.tunnels)}, 0 refused; anchor ${String(end.content.anchor)} restored by a restart in ${String(restored.ms)} ms, recalls "${recalled.trim().slice(0, 30)}"`
})

await check('E31', 'Real harness (codex)', async () => {
  if (codex === undefined) throw new Error('no codex pool')
  const w = new Workstream()
  const { ms } = await w.open(codex, SHORT)
  const init = (await w.entries()).find((x) => x.kind === 'acp' && x.direction === 'in' && x.correlated_method === 'initialize')!
  const agent = (init.content.result as Json)?.agentInfo
  const launch = (await view(w.execution))?.launchType
  // The bridge's counters as of the execution's token: what the Pod met while it waited in the pool.
  const pooled = (await view(w.execution))?.outbound?.refused ?? 0
  assert(String(agent?.name).includes('codex-acp') && launch === 'warm', `${String(agent?.name)}, ${String(launch)}`)
  const started = Date.now()
  assert((await w.write('Remember the word mirabelle. What is the capital of France? Answer in one word.')).status === 200, 'Write refused')
  const turn = await w.turn(['done', 'failed'], 180_000)
  const answer = await w.said()
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  // Read again by the mechanics after the turn: every tunnel the harness opened, since it started.
  const out = await until('counters after the turn', async () => ((await view(w.execution))?.outbound?.tunnels ?? 0) > 0 && (await view(w.execution))!.outbound, 15_000)
  const targets = Object.keys(out.targets ?? {})
  assert(turn.status === 'done' && /paris/i.test(answer), `turn ${turn.status}: ${answer.slice(0, 120)}`)
  // codex calls ChatGPT as soon as it starts, before Agora's sweep hands the Pod its warm token: those
  // refusals belong to the pool. Once the execution's token is in place, none.
  assert(out.refused === pooled && targets.every((target) => target === 'chatgpt.com:443'), `refused ${String(pooled)} in the pool, ${String(out.refused)} in all; ${targets.join(', ')}`)
  await w.stop()
  const end = await w.ended(180_000)
  assert(typeof end.content.anchor === 'string', JSON.stringify(end.content))
  const back = new Workstream()
  const restored = await back.open(codex, { anchor: end.content.anchor, ...SHORT })
  const opened = (await back.entries()).findLast((x) => x.kind === 'session.opened')!
  assert(opened.content.origin === end.content.anchor, `origin ${String(opened.content.origin)}`)
  assert((await back.write('Which word did I ask you to remember? Answer with that word only.')).status === 200, 'Write refused')
  await back.turn(['done', 'failed'], 180_000)
  const recalled = await back.said()
  await back.stop()
  assert(/mirabelle/i.test(recalled), `amnesiac: ${recalled.slice(0, 120)}`)
  return `ready in ${String(ms)} ms (${String(launch)}), ${String(agent.name)}@${String(agent.version)}; "${answer.trim().slice(0, 30)}" in ${seconds} s; tunnels ${targets.join(', ')} ×${String(out.tunnels)}, ${String(pooled)} refused in the pool before its warm token and none after; anchor ${String(end.content.anchor)} restored in ${String(restored.ms)} ms, recalls "${recalled.trim().slice(0, 30)}"`
})

// ---------------------------------------------------------------- what the agent is told (docs/specs/executions.md, E33)

/**
 * A turn played to its end, each permission the agent asks for answered with its first "allow" option,
 * as the operator would. Resolves with how many were asked.
 */
async function turnAllowing(w: Workstream, before: number, timeoutMs: number): Promise<number> {
  const answered = new Set<string>()
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await sleep(500)) {
    const entries = await w.entries()
    // Every permission of the Workstream so far is this turn's: the turns before ask for none.
    for (const asked of entries.filter((x) => x.kind === 'acp' && x.direction === 'in' && x.method === 'session/request_permission')) {
      if (answered.has(asked.position)) continue
      const options = ((asked.content.params as Json)?.options ?? []) as Json[]
      const allow = options.find((o) => o.kind === 'allow_once') ?? options.find((o) => String(o.kind).startsWith('allow'))
      assert(allow !== undefined, `no allow option: ${JSON.stringify(options)}`)
      const reply = await w.command('RespondPermission', { execution: w.execution, session: w.session, requestPosition: asked.position }, { requestId: asked.rpc_id, outcome: { outcome: 'selected', optionId: allow.optionId } })
      assert(reply.status === 200, `permission refused: ${JSON.stringify(reply)}`)
      answered.add(asked.position)
    }
    const turns = fold(entries).turns
    if (turns.size > before && ['done', 'failed'].includes([...turns.values()].at(-1)!.status)) return answered.size
  }
  throw new Error('timed out: turn done|failed, answering permissions')
}

/** The tool calls the agent reported so far in this Workstream. */
const toolCalls = async (w: Workstream) =>
  (await w.entries()).filter((x) => x.kind === 'acp' && x.direction === 'in' && x.method === 'session/update' && (x.content.params as Json)?.update?.sessionUpdate === 'tool_call').length

await check('E33', 'Each real harness knows where its access is written, from the workspace’s AGENTS.md', async () => {
  const harnesses = [['claude-code', claude], ['opencode', opencode], ['codex', codex]] as const
  const outcomes: string[] = []
  for (const [harness, pool] of harnesses) {
    if (pool === undefined) throw new Error(`no ${harness} pool`)
    const w = new Workstream()
    await w.open(pool, SHORT)
    const asked = await w.write('Answer from what you already know, without running anything: in which file is your access written? Give the path only.')
    assert(asked.status === 200, `${harness}: Write refused: ${JSON.stringify(asked)}`)
    const turn = await w.turn(['done', 'failed'], 240_000)
    const answer = await w.said()
    const silent = await toolCalls(w)
    // The control: asked to read it, the same agent calls a tool, and the capture sees it.
    const before = answer.length
    const turns = (await w.state()).turns.size
    const read = await w.write('Now read that file and give me its `sub` claim only.')
    assert(read.status === 200, `${harness}: Write refused: ${JSON.stringify(read)}`)
    const permissions = await turnAllowing(w, turns, 240_000)
    const sub = (await w.said()).slice(before)
    const used = (await toolCalls(w)) - silent
    await w.stop()
    assert(turn.status === 'done' && /(~|\/home\/harness)\/\.agora\/access\.json/.test(answer), `${harness}: turn ${turn.status}: ${answer.slice(0, 160)}`)
    assert(silent === 0, `${harness}: ${String(silent)} tool call(s) before answering`)
    assert(used > 0 && sub.includes(w.execution), `${harness} control: ${String(used)} tool call(s), "${sub.slice(0, 120)}"`)
    outcomes.push(`${harness} "${answer.trim().slice(0, 40)}", no tool call; control: ${String(used)} tool call(s), ${String(permissions)} permission(s) asked, sub "${sub.trim().slice(0, 50)}"`)
  }
  return outcomes.join('; ')
})

// ---------------------------------------------------------------- credentials (docs/specs/credentials.md)

async function credentials(w: Workstream, profiles: string[], ttlSeconds: number): Promise<Json> {
  const attached = await api('POST', `/api/workstreams/${w.id}/credentials`, { execution: w.execution, ttlSeconds, profiles })
  assert(attached.accepted === true, JSON.stringify(attached))
  return attached
}

async function fetched(w: Workstream, probe: string): Promise<string> {
  const before = await w.said()
  const written = await w.write(`/fetch ${probe}`)
  assert(written.status === 200, `Write refused: ${JSON.stringify(written)}`)
  await w.turn('done', 60_000)
  return (await w.said()).slice(before.length)
}

await check('C1', 'Going out without a credential', async () => {
  const w = new Workstream()
  await w.open(mock, SHORT)
  const reply = await fetched(w, 'https://api.anthropic.com/v1/models')
  const refused = await until('refusal counted', async () => ((await view(w.execution))?.outbound?.refused ?? 0) >= 1 && (await view(w.execution))!.outbound.refused, 10_000)
  await w.stop()
  assert(reply.includes('refused by the proxy: 503'), reply)
  return `"${reply.slice(0, 90)}"; ${String(refused)} refusal(s)`
})

// The repos for C4: the operator's throwaway repos with a real PAT (GITHUB_A, GITHUB_B), or
// public stand-ins — then a request the gateway lets through is answered by GitHub (401 with the
// stand-in PAT), and one it refuses never leaves: 403 "authorization failed".
const REPO_A = process.env.GITHUB_A ?? 'octocat/Hello-World'
const REPO_B = process.env.GITHUB_B ?? 'octocat/Spoon-Knife'
const REPO_C = process.env.GITHUB_C ?? 'github/linguist'

await check('C2', 'Gateway, the chain alone', async () => {
  const w = new Workstream()
  await w.open(mock, SHORT)
  const attached = await credentials(w, ['anthropic'], 300)
  const reply = await fetched(w, 'https://api.anthropic.com/v1/models')
  const outbound = await until('tunnel counted', async () => (await view(w.execution))?.outbound?.targets?.['api.anthropic.com:443'], 10_000)
  await w.stop()
  assert(reply.startsWith('HTTP/1.1 ') && !reply.includes('authorization failed'), reply)
  return `JWT until ${String(attached.expiresAt)}; "${reply.slice(0, 140)}"; tunnel → ${String(outbound.lastStatus)}`
})

await check('C3', 'Gateway, real harness (haiku)', async () => {
  if (claude === undefined) throw new Error('no claude-code pool')
  const w = new Workstream()
  await w.open(claude, SHORT)
  const attached = await credentials(w, ['anthropic'], 600)
  const model = await api('POST', `/api/workstreams/${w.id}/control`, { execution: w.execution, method: 'session/set_config_option', params: { configId: 'model', value: 'haiku' } })
  assert(model.status === 200, `model refused: ${JSON.stringify(model)}`)
  await until('model answered', async () => (await w.entries()).find((x) => x.kind === 'acp' && x.direction === 'in' && x.rpc_id === model.requestId), 30_000)
  const started = Date.now()
  // A neutral question: haiku declined "answer only with the word …" as an injected instruction.
  assert((await w.write('What is the capital of France? Answer in one word.')).status === 200, 'Write refused')
  const turn = await w.turn(['done', 'failed'], 120_000)
  const reply = await w.said()
  const outbound = await until('tunnel counted', async () => (await view(w.execution))?.outbound?.targets?.['api.anthropic.com:443'], 10_000)
  await w.stop()
  assert(turn.status === 'done' && /paris/i.test(reply), `answer: ${reply}`)
  return `JWT until ${String(attached.expiresAt)}; "${reply.trim().slice(0, 40)}" in ${((Date.now() - started) / 1000).toFixed(1)} s; api.anthropic.com:443 ×${String(outbound.count)} → ${String(outbound.lastStatus)}`
})

await check('C4', 'Gateway, composition (A write, B read, C nothing)', async () => {
  const w = new Workstream()
  await w.open(mock, SHORT)
  await credentials(w, [`github:${REPO_A}:write`, `github:${REPO_B}:read`], 600)
  // A real create when the PAT is real (201 on A); the same file on B must never exist.
  const file = `agora-spike-${String(Date.now())}.txt`
  const createFile = JSON.stringify({ message: `agora: C4 ${file}`, content: Buffer.from(`${w.execution}\n`).toString('base64') })
  const probes: [string, string, boolean][] = [
    [`GET https://api.github.com/repos/${REPO_A}`, 'A read', true],
    [`PUT https://api.github.com/repos/${REPO_A}/contents/${file} ${createFile}`, 'A write', true],
    [`GET https://github.com/${REPO_A}.git/info/refs?service=git-receive-pack`, 'A git push', true],
    [`GET https://api.github.com/repos/${REPO_B}/contents/README.md?ref=main`, 'B read', true],
    [`POST https://github.com/${REPO_B}.git/git-upload-pack`, 'B git fetch', true],
    [`PUT https://api.github.com/repos/${REPO_B}/contents/${file} ${createFile}`, 'B write', false],
    [`GET https://github.com/${REPO_B}.git/info/refs?service=git-receive-pack`, 'B git push', false],
    [`GET https://api.github.com/repos/${REPO_C}`, 'C read', false],
    [`POST https://api.github.com/graphql {"query":"{viewer{login}}"}`, 'GraphQL', false],
  ]
  const outcomes: string[] = []
  for (const [probe, label, expected] of probes) {
    const reply = await fetched(w, probe)
    const refusedByGateway = /^HTTP\/1\.1 403/.test(reply) && reply.includes('authorization failed')
    const passed = reply.startsWith('HTTP/1.1 ') && !refusedByGateway
    const status = /^HTTP\/1\.1 (\d{3})/.exec(reply)?.[1] ?? '?'
    outcomes.push(`${label} ${passed ? `→ GitHub ${status}` : refusedByGateway ? '→ 403 gateway' : `→ ? ${reply.slice(0, 60)}`}`)
    assert(passed === expected, `${label}: ${reply.slice(0, 160)}`)
  }
  await w.stop()
  return `${outcomes.join('; ')}; file ${file}`
})

// ---------------------------------------------------------------- warming and z.ai (docs/specs/credentials.md, C8–C15)

const kubectl = (process.env.KUBECTL ?? 'kubectl').split(' ')
const sandboxNamespace = process.env.SANDBOX_NAMESPACE ?? 'agora-sandboxes'
const gatewayNamespace = process.env.GATEWAY_NAMESPACE ?? 'agora-gateway'
const kube = (...args: string[]) => execFileSync(kubectl[0]!, [...kubectl.slice(1), ...args], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 60_000 })

/** The ready Sandboxes still owned by a warm pool. */
function warmOf(pool: string): string[] {
  const items = (JSON.parse(kube('-n', sandboxNamespace, 'get', 'sandboxes', '-o', 'json')) as { items: Json[] }).items
  return items
    .filter((x) => (x.metadata.ownerReferences as Json[] | undefined)?.some((o) => o.kind === 'SandboxWarmPool' && o.name === pool))
    .filter((x) => (x.status?.conditions as Json[] | undefined)?.some((c) => c.type === 'Ready' && c.status === 'True'))
    .map((x) => String(x.metadata.name))
}

/** The bridge's hand-overs, from its log: when, and until when. */
function handOvers(pod: string): { at: number; until: number }[] {
  return kube('-n', sandboxNamespace, 'logs', pod, '--timestamps')
    .split('\n')
    .map((line) => /^(\S+) \[bridge\] way out attached: \S+, until (\S+)$/.exec(line))
    .filter((m) => m !== null)
    .map((m) => ({ at: Date.parse(m[1]!), until: Date.parse(m[2]!) }))
}

// Run in the Pod: finds the bridge's proxy in the adapter's environment, tunnels to the URL's host,
// sends a GET over TLS (the Pod trusts the gateway's root) and prints the first line of the answer —
// the proxy's refusal, or the service's status, with "authorization failed" when the gateway refused.
const PROBE = String.raw`
const fs = require('node:fs'), net = require('node:net'), tls = require('node:tls')
const target = new URL(process.argv[1])
let proxy = null
for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
  try { const m = /(?:^|\0)HTTPS_PROXY=([^\0]+)/.exec(fs.readFileSync('/proc/' + pid + '/environ', 'utf8')); if (m) { proxy = new URL(m[1]); break } } catch {}
}
if (proxy === null) { console.log('no proxy'); process.exit(0) }
const socket = net.connect(Number(proxy.port), proxy.hostname, () => socket.write('CONNECT ' + target.hostname + ':443 HTTP/1.1\r\nHost: ' + target.hostname + ':443\r\n\r\n'))
socket.on('error', (e) => { console.log('proxy error: ' + e.message); process.exit(0) })
socket.once('data', (head) => {
  const line = head.toString().split('\r\n')[0]
  if (!/^HTTP\/1\.1 200/.test(line)) { console.log('proxy: ' + line); process.exit(0) }
  const t = tls.connect({ socket, servername: target.hostname }, () => t.write('GET ' + target.pathname + target.search + ' HTTP/1.1\r\nHost: ' + target.hostname + '\r\nUser-Agent: agora-live-cases\r\nConnection: close\r\n\r\n'))
  let reply = ''
  t.on('data', (chunk) => { reply += chunk })
  t.on('end', () => { console.log(reply.split('\r\n')[0] + (reply.includes('authorization failed') ? ' authorization failed' : '')); process.exit(0) })
  t.on('error', (e) => { console.log('tls: ' + e.message); process.exit(0) })
})
`
const fromPod = (pod: string, url: string) => kube('-n', sandboxNamespace, 'exec', pod, '--', 'node', '-e', PROBE, url).trim()
const passed = (reply: string) => /^HTTP\/1\.1 \d{3}/.test(reply) && !reply.includes('authorization failed')
const gatewayLines = (since: string) => kube('-n', gatewayNamespace, 'logs', 'deploy/gateway', `--since-time=${since}`).split('\n')

/** A warm Pod of the claude-code pool holding its warm token. */
const warmed = () => until('a warm claude-code Pod with its token', () => warmOf(claude!).find((pod) => handOvers(pod).length > 0), 240_000)

await check('C8', 'Warm Pods: the base profiles, nothing else', async () => {
  if (claude === undefined) throw new Error('no claude-code pool')
  const declared = Object.fromEntries(((await api('GET', '/api/pools')).pools as Json[]).map((p) => [p.harness, p.baseProfiles]))
  assert(canonical(declared['claude-code']) === '["anthropic"]' && canonical(declared.mock) === '[]', JSON.stringify(declared))
  const pod = await warmed()
  const bare = await until('a warm mock Pod', () => warmOf(mock)[0], 120_000)
  const since = new Date(Date.now() - 1000).toISOString()
  const anthropic = fromPod(pod, 'https://api.anthropic.com/v1/models')
  const github = fromPod(pod, 'https://api.github.com/zen')
  const none = fromPod(bare, 'https://api.anthropic.com/v1/models')
  assert(passed(anthropic), `anthropic: ${anthropic}`)
  assert(github.startsWith('HTTP/1.1 403') && github.includes('authorization failed'), `github: ${github}`)
  assert(none.startsWith('proxy: HTTP/1.1 503') && handOvers(bare).length === 0, `mock: ${none}`)
  const named = await until('the gateway names the Pod', () => gatewayLines(since).find((l) => l.includes('http.host=api.anthropic.com') && l.includes(`jwt.sub=agora warm ${pod} `)), 15_000)
  return `${pod}: anthropic "${anthropic}", github "${github}"; gateway jwt.sub "agora warm ${pod}" → ${String(/http\.status=(\d+)/.exec(named)?.[1])}; ${bare} (mock): "${none}"`
})

await check('C13', 'claude-code, from the Create to a Session open', async () => {
  if (claude === undefined) throw new Error('no claude-code pool')
  const pod = await warmed()
  const w = new Workstream()
  const { ms } = await w.open(claude, SHORT)
  const opened = (await view(w.execution))!
  assert(opened.pod === pod, `claimed ${String(opened.pod)}, warmed ${pod}`)
  // The mechanics read the bridge's counters at the hand-off and after each turn: one short turn
  // on haiku (billed) shows what the opening sent out. The counters cover the Pod's whole life.
  const model = await api('POST', `/api/workstreams/${w.id}/control`, { execution: w.execution, method: 'session/set_config_option', params: { configId: 'model', value: 'haiku' } })
  await until('model answered', async () => (await w.entries()).find((x) => x.kind === 'acp' && x.direction === 'in' && x.rpc_id === model.requestId), 30_000)
  assert((await w.write('What is the capital of France? Answer in one word.')).status === 200, 'Write refused')
  const turn = await w.turn(['done', 'failed'], 120_000)
  const after = await until('counters after the turn', async () => {
    const v = (await view(w.execution))!
    return (v.outbound?.tunnels ?? 0) > (opened.outbound?.tunnels ?? 0) ? v : undefined
  }, 15_000)
  await w.stop()
  const targets = Object.entries((after.outbound?.targets ?? {}) as Record<string, Json>).map(([target, t]) => `${target} ×${String(t.count)} → ${String(t.lastStatus)}`)
  assert(ms < 5000 && after.outbound?.refused === 0 && turn.status === 'done', `${String(ms)} ms, ${String(after.outbound?.refused)} refused, turn ${turn.status}; ${targets.join(', ')}`)
  return `Session open in ${String(ms)} ms on ${pod} (${String(opened.launchType)}); the opening and one turn: ${String((after.outbound?.tunnels ?? 0) - (opened.outbound?.tunnels ?? 0))} tunnel(s), 0 refused over the Pod's life (${targets.join(', ')})`
})

await check('C10', 'At the claim: the execution’s token before initialize', async () => {
  if (claude === undefined) throw new Error('no claude-code pool')
  const pod = await warmed()
  const since = new Date(Date.now() - 1000).toISOString()
  const w = new Workstream()
  await w.open(claude, { profiles: [`github:${REPO_B}:read`], ...SHORT })
  const v = (await view(w.execution))!
  assert(v.pod === pod, `claimed ${String(v.pod)}, warmed ${pod}`)
  const entries = await w.entries()
  const initialize = entries.find((x) => x.kind === 'acp' && x.direction === 'out' && x.method === 'initialize' && x.execution === w.execution)!
  const dispatched = entries.find((x) => x.kind === 'acp.dispatching' && x.content.requestPosition === initialize.position)!
  const attached = Date.parse(String(v.outbound?.attachedAt))
  assert(attached <= Date.parse(dispatched.time), `token at ${String(v.outbound?.attachedAt)}, initialize at ${dispatched.time}`)
  const last = handOvers(pod).at(-1)!
  assert(last.until === Date.parse(String(v.outbound?.expiresAt)), 'the bridge holds another token')
  // The execution's rights, seen from the Pod: B readable now, which the warm token did not allow.
  const b = fromPod(pod, `https://api.github.com/repos/${REPO_B}`)
  const c = fromPod(pod, `https://api.github.com/repos/${REPO_C}`)
  await w.stop()
  assert(passed(b) && c.includes('authorization failed'), `B: ${b}; C: ${c}`)
  const lines = gatewayLines(since).filter((l) => l.includes(`jwt.sub=agora warm ${pod} `) || l.includes(`jwt.sub=agora ${w.execution} `))
  const late = lines.filter((l) => l.includes('jwt.sub=agora warm') && Date.parse(l.split(/\s/)[0]!) >= attached)
  assert(late.length === 0, `warm token used after the hand-off: ${late[0] ?? ''}`)
  return `token at ${String(v.outbound?.attachedAt)}, initialize dispatched at ${dispatched.time}; from the Pod: B "${b}", C "${c}"; gateway: ${String(lines.length)} request(s) under the execution's name, none warm after the hand-off`
})

// C12's prompt path needs a token due as a prompt leaves: with every deadline move renewing it, only a restart of Agora
// leaves one, and the log's tests show it. Here, its renewal while the sandbox lives: a command keeps it past half its token's
// life, then a prompt goes out through the gateway with the token renewed meanwhile.
await check('C81', 'A token renewed while its sandbox outlives half its life', async () => {
  const w = new Workstream()
  // The Internet, which a Create may name: a base profile is a pool's alone (docs/specs/credentials.md, "Base profiles").
  await w.open(mock, { profiles: ['internet'], limits: { leaseSeconds: 60 } })
  const outbound = (await view(w.execution))!.outbound
  const before = String(outbound?.expiresAt)
  // An hour's token is renewed once a deadline a lease on falls within half its life of its end: 29 minutes on.
  const life = Date.parse(before) - Date.parse(String(outbound?.attachedAt))
  assert((await w.write(`/background ${String(Math.ceil(life / 1000))} hold.txt`)).status === 200, 'Write refused')
  await w.turn('done', 30_000)
  await until('renewed', async () => {
    const x = await view(w.execution)
    return x !== undefined && String(x.outbound?.expiresAt) !== before
  }, life / 2 + 120_000)
  const after = String((await view(w.execution))!.outbound?.expiresAt)
  const handed = handOvers(String((await view(w.execution))!.pod))
  assert(handed.length === 2 && handed[1]!.at < Date.parse(before) && handed[1]!.until === Date.parse(after), `${before} → ${after}, hand-overs ${JSON.stringify(handed)}`)
  const since = new Date(Date.now() - 1000).toISOString()
  const reply = await fetched(w, 'https://example.com/')
  await w.stop()
  assert(passed(reply), reply)
  const used = gatewayLines(since).find((l) => l.includes('http.host=example.com') && l.includes(`jwt.sub=agora ${w.execution} `))
  assert(used !== undefined, 'no request seen by the gateway')
  return `token until ${before} → ${after}, renewed at ${new Date(handed[1]!.at).toISOString()}, the sandbox kept by its command; "${reply.slice(0, 60)}"; gateway → ${String(/http\.status=(\d+)/.exec(used)?.[1])}`
})

await check('C14', 'A Create naming an unknown profile', async () => {
  const w = new Workstream()
  await api('POST', '/api/workstreams', { id: w.id, owner: OWNER })
  const refused = await w.command('Create', {}, { pool: mock, profiles: ['dropbox:everything'], ...SHORT })
  assert(refused.status === 409 && refused.reason === 'unknown_profile', JSON.stringify(refused))
  assert((await w.entries()).length === 0, 'something written')
  return `"${String(refused.reason)}", nothing written`
})

await check('C15', 'Gateway, the chain to z.ai', async () => {
  const w = new Workstream()
  const since = new Date(Date.now() - 1000).toISOString()
  // Through the test route: a Create may name only the offered profiles, and the operator offers none of the services.
  await w.open(mock, SHORT)
  await credentials(w, ['zai'], 300)
  const reply = await fetched(w, 'https://api.z.ai/api/paas/v4/models')
  await w.stop()
  // Without a key, z.ai answers 401 ("Authentication parameter not received"): a 200 is the gateway's key.
  assert(/^HTTP\/1\.1 200/.test(reply), reply.slice(0, 200))
  const line = gatewayLines(since).find((l) => l.includes('http.host=api.z.ai') && l.includes(`jwt.sub=agora ${w.execution} `))
  assert(line !== undefined, 'no request seen by the gateway')
  return `"${reply.slice(0, 15)}", ${String((reply.match(/"id"/g) ?? []).length)} model(s) listed; gateway route ${String(/route=(\S+)/.exec(line)?.[1])} → ${String(/http\.status=(\d+)/.exec(line)?.[1])}`
})

await check('C16', 'Gateway, the chain to ChatGPT', async () => {
  const w = new Workstream()
  const since = new Date(Date.now() - 1000).toISOString()
  await w.open(mock, SHORT)
  await credentials(w, ['chatgpt'], 300)
  const models = await fetched(w, 'https://chatgpt.com/backend-api/codex/models?client_version=0.159.3')
  const conversations = await fetched(w, 'https://chatgpt.com/backend-api/conversations?offset=0&limit=1')
  await w.stop()
  assert(/^HTTP\/1\.1 200/.test(models), `models: ${models.slice(0, 200)}`)
  assert(/^HTTP\/1\.1 403/.test(conversations) && conversations.includes('authorization failed'), `conversations: ${conversations.slice(0, 200)}`)
  const line = gatewayLines(since).find((l) => l.includes('http.host=chatgpt.com') && l.includes('/backend-api/codex/models') && l.includes(`jwt.sub=agora ${w.execution} `))
  assert(line !== undefined, 'no request seen by the gateway')
  return `codex/models "${models.slice(0, 15)}", ${String((models.match(/"slug"/g) ?? []).length)} model(s); conversations "${conversations.slice(0, 15)}" authorization failed; gateway route ${String(/route=(\S+)/.exec(line)?.[1])} → ${String(/http\.status=(\d+)/.exec(line)?.[1])}`
})

// ---------------------------------------------------------------- the Internet (docs/specs/credentials.md, C7, C23–C26, C38)

/** The gateway's route for this execution's request to a host, from its log. */
const routeOf = (since: string, w: Workstream, host: string) => gatewayLines(since).find((l) => l.includes(`http.host=${host}`) && l.includes(`jwt.sub=agora ${w.execution} `))

await check('C7', 'A host with no route of its own, without internet', async () => {
  const w = new Workstream()
  await w.open(mock, SHORT)
  await credentials(w, ['anthropic'], 300)
  const closed = await fetched(w, 'https://example.com/')
  await w.stop()
  assert(/^HTTP\/1\.1 403/.test(closed) && closed.includes('authorization failed'), closed.slice(0, 200))
  return `"${closed.slice(0, 40)}"`
})

await check('C23', 'Gateway, the Internet', async () => {
  const since = new Date(Date.now() - 1000).toISOString()
  const w = new Workstream()
  await w.open(mock, { profiles: ['internet'], ...SHORT })
  const read = await fetched(w, 'https://example.com/')
  const sent = await fetched(w, 'POST https://example.com/ {"agora":"C23"}')
  await w.stop()
  assert(/^HTTP\/1\.1 200/.test(read), `GET: ${read.slice(0, 200)}`)
  // Any answer from example.com: neither the gateway's 403 nor its 5xx.
  assert(/^HTTP\/1\.1 [1-4]\d\d/.test(sent) && !sent.includes('authorization failed'), `POST: ${sent.slice(0, 200)}`)
  const line = await until('the gateway logs the request', () => routeOf(since, w, 'example.com'), 15_000)
  assert(/route=\S*internet/.test(line), line)
  return `GET "${read.slice(0, 15)}", POST "${sent.slice(0, 24)}"; gateway route ${String(/route=(\S+)/.exec(line)?.[1])} → ${String(/http\.status=(\d+)/.exec(line)?.[1])}`
})

await check('C24', 'Gateway, the Internet opens no credential of its own', async () => {
  const since = new Date(Date.now() - 1000).toISOString()
  const w = new Workstream()
  await w.open(mock, { profiles: ['internet'], ...SHORT })
  // On GitHub the Internet reads (C38): these write, and stay closed. Each harmless had it passed: a
  // branch that does not exist, a push's first request, a query.
  const probes: [string, string][] = [
    ['api.anthropic.com', 'https://api.anthropic.com/v1/models'],
    ['api.z.ai', 'https://api.z.ai/api/paas/v4/models'],
    ['chatgpt.com', 'https://chatgpt.com/backend-api/codex/models'],
    ['A delete', `DELETE https://api.github.com/repos/${REPO_A}/git/refs/heads/agora-c24-never-exists`],
    ['A push', `GET https://github.com/${REPO_A}.git/info/refs?service=git-receive-pack`],
    ['GraphQL', 'POST https://api.github.com/graphql {"query":"{viewer{login}}"}'],
  ]
  const outcomes: string[] = []
  for (const [label, probe] of probes) {
    const reply = await fetched(w, probe)
    assert(/^HTTP\/1\.1 403/.test(reply) && reply.includes('authorization failed'), `${label}: ${reply.slice(0, 160)}`)
    outcomes.push(`${label} 403`)
  }
  // The control: the repository granted, a read reaches GitHub through the route with a grant. A day,
  // or the token would be replaced by the execution's own before the prompt (it renews any that would
  // end within the turn).
  await credentials(w, ['internet', `github:${REPO_A}:read`], 86_400)
  const granted = await fetched(w, `https://api.github.com/repos/${REPO_A}`)
  await w.stop()
  assert(/^HTTP\/1\.1 \d{3}/.test(granted) && !granted.includes('authorization failed'), `granted: ${granted.slice(0, 160)}`)
  const line = await until('the gateway logs the granted read', () => gatewayLines(since).find((l) => l.includes('http.host=api.github.com') && l.includes(`jwt.sub=agora ${w.execution} `) && !/http\.status=403/.test(l)), 15_000)
  assert(/route=\S*github-api(\s|$)/.test(line), line)
  return `${outcomes.join(', ')} from the gateway; with github:${REPO_A}:read, GitHub "${granted.slice(0, 15)}" through ${String(/route=(\S+)/.exec(line)?.[1])}`
})

await check('C38', 'Gateway, public GitHub through the Internet', async () => {
  const since = new Date(Date.now() - 1000).toISOString()
  const w = new Workstream()
  await w.open(mock, { profiles: ['internet'], ...SHORT })
  const reads: [string, string][] = [
    ['A read', `https://api.github.com/repos/${REPO_A}`],
    ['rate limit', 'https://api.github.com/rate_limit'],
    // HEAD: the refs' advertisement holds NUL bytes, and a reply holding one leaves no text in the log.
    // GitHub answers it 405: past the gateway all the same; the fetch below is the read git makes.
    ['A refs', `HEAD https://github.com/${REPO_A}.git/info/refs?service=git-upload-pack`],
    ['A fetch', `POST https://github.com/${REPO_A}.git/git-upload-pack`],
  ]
  const outcomes: string[] = []
  let limit = '?'
  for (const [label, probe] of reads) {
    const reply = await fetched(w, probe)
    assert(/^HTTP\/1\.1 \d{3}/.test(reply) && !reply.includes('authorization failed'), `${label}: ${reply.slice(0, 160)}`)
    if (label === 'rate limit') limit = /"limit":\s*(\d+)/.exec(reply)?.[1] ?? '?'
    outcomes.push(`${label} → GitHub ${/^HTTP\/1\.1 (\d{3})/.exec(reply)?.[1] ?? '?'}`)
  }
  // The PAT is set: GitHub counts an authenticated client's 5,000 an hour, not an address's 60.
  assert(limit === '5000', `rate limit ${limit}`)
  // Writes stay closed: an empty PATCH and a push's first request, each harmless had it passed.
  for (const [label, probe] of [['A patch', `PATCH https://api.github.com/repos/${REPO_A} {}`], ['A push', `GET https://github.com/${REPO_A}.git/info/refs?service=git-receive-pack`]] as const) {
    const reply = await fetched(w, probe)
    assert(/^HTTP\/1\.1 403/.test(reply) && reply.includes('authorization failed'), `${label}: ${reply.slice(0, 160)}`)
    outcomes.push(`${label} 403`)
  }
  const routes = await until('the gateway logs the public routes', () => {
    const lines = gatewayLines(since).filter((l) => l.includes(`jwt.sub=agora ${w.execution} `))
    const named = new Set(lines.map((l) => /route=\S*?(github-[a-z-]+)/.exec(l)?.[1]).filter((r) => r !== undefined))
    return named.has('github-api-public') && named.has('github-git-public') ? [...named].sort() : undefined
  }, 15_000)
  // Without the Internet, the same read is refused.
  await credentials(w, ['anthropic'], 86_400)
  const closed = await fetched(w, `https://api.github.com/repos/${REPO_A}`)
  await w.stop()
  assert(/^HTTP\/1\.1 403/.test(closed) && closed.includes('authorization failed'), `without internet: ${closed.slice(0, 160)}`)
  return `${outcomes.join('; ')}; limit ${limit}; routes ${routes.join(', ')}; without internet 403`
})

// A private address of g4's network that refuses port 443 to whoever reaches it: its router. Reached,
// it answers "Connection refused" at once; cut off by the network, the gateway's connect times out.
const PRIVATE = process.env.PRIVATE_ADDRESS ?? '10.10.20.1'

await check('C25', 'Gateway, the Internet stops at private addresses', async () => {
  const w = new Workstream()
  await w.open(mock, { profiles: ['internet'], ...SHORT })
  const name = await fetched(w, `https://${PRIVATE}.nip.io/`)
  const address = await fetched(w, `https://${PRIVATE}/`)
  const control = await fetched(w, 'https://example.com/')
  await w.stop()
  assert(/^HTTP\/1\.1 503/.test(name) && name.includes('deadline has elapsed') && !name.includes('refused'), `${PRIVATE}.nip.io: ${name.slice(0, 200)}`)
  assert(address.startsWith('failed: ') && address.includes('access denied'), `${PRIVATE}: ${address.slice(0, 200)}`)
  assert(/^HTTP\/1\.1 200/.test(control), `example.com: ${control.slice(0, 200)}`)
  return `${PRIVATE}.nip.io "${name.slice(0, 90)}"; ${PRIVATE} "${address.slice(0, 90)}"; example.com "${control.slice(0, 15)}"`
})

await check('C26', 'Gateway, a port other than 443', async () => {
  const w = new Workstream()
  await w.open(mock, { profiles: ['internet'], ...SHORT })
  const reply = await fetched(w, 'https://example.com:8443/')
  await w.stop()
  assert(reply.includes('CONNECT example.com:8443 refused by the proxy: 404'), reply.slice(0, 200))
  return `"${reply.slice(0, 90)}"`
})

// Last: a warm token lives 15 minutes, renewed with a third left.
// C31 needs a read of its own: played at least 5 minutes after the server last read the limits.
await check('C31', 'The accounts\' limits, read through the gateway', async () => {
  const since = new Date(Date.now() - 1000).toISOString()
  const declared = [...new Set(((await api('GET', '/api/pools')).pools as Json[]).flatMap((p) => (p.baseProfiles as string[] | undefined) ?? []))].sort()
  const first = (await api('GET', '/api/limits')).limits as Record<string, { windows: { kind: string; usedPercent: number }[]; stale: boolean; error: string | null }>
  const read = Object.keys(first).sort()
  // Each declared base profile with an endpoint, but those not read: z.ai, its subscription lapsed; and xiaomi, whatever the pools.
  const expected = [...new Set([...declared, ...LIMITS_WITHOUT_POOL])].filter((p) => Object.hasOwn(LIMIT_ENDPOINTS, p) && !LIMITS_NOT_READ.has(p)).sort()
  assert(canonical(read) === canonical(expected), `declared ${canonical(declared)}, read ${canonical(read)}`)
  for (const [profile, account] of Object.entries(first)) {
    assert(!account.stale && account.error === null, `${profile}: ${String(account.error)}`)
    assert(canonical(account.windows.map((w) => w.kind)) === (profile === 'xiaomi' ? '["period"]' : '["five_hour","weekly"]'), `${profile}: ${canonical(account.windows)}`)
  }
  const lines = await until('the gateway logs a read per account', () => {
    const own = gatewayLines(since).filter((l) => l.includes('jwt.sub=agora limits '))
    return own.length >= read.length ? own : undefined
  }, 15_000)
  const routes = lines.map((l) => `${String(/route=\S*\/(\S+)/.exec(l)?.[1])} ${String(/http\.status=(\d+)/.exec(l)?.[1])}`).sort()
  assert(routes.every((r) => r.endsWith(' 200')), routes.join(', '))
  // kubectl's --since-time keeps whole seconds: the lines already seen are counted, not looked for after.
  await api('GET', '/api/limits')
  await sleep(3000)
  const after = gatewayLines(since).filter((l) => l.includes('jwt.sub=agora limits '))
  assert(after.length === lines.length, `read again within 5 minutes: ${String(after.length - lines.length)}`)
  return `${read.map((p) => `${p} ${first[p]!.windows.map((w) => `${w.kind} ${String(w.usedPercent)} %`).join(', ')}`).join('; ')}; gateway ${routes.join(', ')}; none read again`
})

// docs/specs/mcp.md, M9: each real harness, given agora:read, finds a past conversation of the cases' owner by a word,
// through the gateway and Agora's MCP server, reads it, and quotes its line. The key it must quote is in that
// conversation alone, never in the prompt: only search and read can give it. Billed.
await check('M9', 'MCP, each real harness: search, then read, a past conversation', async () => {
  const word = `zebu${randomUUID().slice(0, 8)}`
  const key = `key-${randomUUID().slice(0, 8)}`
  const past = new Workstream()
  await past.open(mock, SHORT)
  assert((await past.write(`The probe word is ${word}; its key is ${key}.`)).status === 200, 'Write refused')
  await past.turn('done', 60_000)
  await past.stop()
  const seen: string[] = []
  for (const [harness, pool] of [['claude-code', claude], ['codex', codex], ['opencode', opencode]] as const) {
    assert(pool !== undefined, `no ${harness} pool`)
    const w = new Workstream()
    await w.open(pool, { ...SHORT, profiles: ['agora:read'] })
    const prompt = `With the tools of the agora MCP server, search my past conversations for the word ${word}, read the conversation you find, and quote in full the line where ${word} appears.`
    assert((await w.write(prompt)).status === 200, `${harness}: Write refused`)
    const turn = await w.turn(['done', 'failed'], 300_000)
    const titles = (await w.entries())
      .filter((x) => x.kind === 'acp' && x.direction === 'in' && x.method === 'session/update')
      .map((x) => (x.content.params as Json)?.update)
      .filter((u) => u?.sessionUpdate === 'tool_call')
      .map((u) => String(u.title ?? ''))
    const reply = await w.said()
    await w.stop()
    assert(turn.status === 'done', `${harness}: turn ${turn.status}`)
    assert(titles.some((t) => /search/i.test(t)) && titles.some((t) => /read/i.test(t)), `${harness}: tools ${JSON.stringify(titles)}`)
    assert(reply.includes(key), `${harness}: ${reply.trim().slice(0, 200)}`)
    seen.push(`${harness}: ${titles.join(', ')}; ${key} quoted`)
  }
  return seen.join(' | ')
})

// docs/specs/delegation.md, D15: each real harness, given agora:delegate, delegates a task within its rights; the
// delegate — on the caller's harness — answers; its last message reaches the caller; the caller answers with it.
// The product is in no prompt of the caller's after its first: only the delegate's message can give it. Billed.
const delegatedTo = async (w: Workstream): Promise<string | null> => {
  for (const x of await w.entries()) {
    const update = x.kind === 'acp' && x.direction === 'in' && x.method === 'session/update' ? (x.content.params as Json)?.update : null
    const m = update?.sessionUpdate === 'tool_call_update' ? /started ([0-9a-f-]{36}) · /.exec(JSON.stringify(update)) : null
    if (m) return m[1]!
  }
  return null
}
/** A delegate left running holds a place among the executions until its deadline: each case stops its own. */
const stopDelegate = async (delegate: string) => {
  const current = fold((await (await fetch(`${base}/api/workstreams/${delegate}/entries`, { headers: auth })).json()) as Entry[]).current
  if (current && !current.ended) await api('POST', `/api/workstreams/${delegate}/commands`, { id: randomUUID(), kind: 'Stop', target: { execution: current.id }, body: {} })
}
const toolLines = async (w: Workstream) =>
  (await w.entries())
    .filter((x) => x.kind === 'acp' && x.direction === 'in' && x.method === 'session/update')
    .map((x) => (x.content.params as Json)?.update)
    .filter((u) => u?.sessionUpdate === 'tool_call')
    .map((u) => ({ id: String(u.toolCallId), title: String(u.title ?? '') }))

/** The first message of a delegate's that reached its delegator: a prompt, or a steering line, marked as it. */
const messageFrom = async (w: Workstream, delegate: string) =>
  (await w.entries()).find((e) => e.kind === 'acp' && e.direction === 'out' && ['session/prompt', '_session/steering'].includes(String(e.method)) && JSON.stringify(e.content).includes(`From your delegate ${delegate}`))

const drained = (w: Workstream, timeoutMs: number) =>
  until('nothing left to go', async () => {
    const state = await w.state()
    return state.waiting.length === 0 && state.active === null && state.steering === null ? state : null
  }, timeoutMs)

await check('D15', 'Delegation, each real harness: a task, its delegate’s last message used', async () => {
  const seen: string[] = []
  for (const [harness, pool] of [['claude-code', claude], ['codex', codex], ['opencode', opencode]] as const) {
    assert(pool !== undefined, `no ${harness} pool`)
    const [x, y] = [11 + Math.floor(Math.random() * 80), 11 + Math.floor(Math.random() * 80)]
    const w = new Workstream()
    await w.open(pool, { limits: { leaseSeconds: 600 }, profiles: ['agora:delegate'] })
    const prompt =
      `With the spawn_agent tool of the agora MCP server, start a delegate and ask it to compute ${String(x)} times ${String(y)} and to answer with the product, as a number alone. ` +
      'Once it has started, end your turn. When its message comes back, answer with the product it gave, as a number alone.'
    assert((await w.write(prompt)).status === 200, `${harness}: Write refused`)
    const delegate = await until('the delegate', () => delegatedTo(w), 300_000)
    const message = await until('its message', () => messageFrom(w, delegate), 600_000)
    assert(JSON.stringify(message.content).includes(String(x * y)), `${harness}: its message: ${JSON.stringify(message.content).slice(0, 400)}`)
    const state = await drained(w, 300_000)
    const said = await w.said()
    await w.stop()
    await stopDelegate(delegate)
    assert(said.includes(String(x * y)), `${harness}: after its message, "${said.trim().slice(-160)}"`)
    // By Agora's `spawn_agent`, not a sub-agent of the harness's own.
    const started = (await toolLines(w)).filter((l) => /spawn_agent/i.test(l.title) && /agora/i.test(l.title))
    assert(started.length === 1, `${harness}: its spawn_agent lines: ${JSON.stringify(await toolLines(w))}`)
    seen.push(`${harness}: delegate ${delegate.slice(0, 8)} by "${started[0]!.title}", its last message at ${message.position} by ${String(message.method)}, ${String(state.turns.size)} turn(s), the product said`)
  }
  return seen.join(' | ')
})

// D16: each real harness calling `spawn_agent` with a right it does not hold: the approval Agora asks names the caller's
// `spawn_agent` tool line — by its id on Claude Code, by its arguments on the others. Refused by writing, as the person would.
await check('D16', 'Delegation beyond the caller’s rights, each real harness: the approval names its spawn_agent line', async () => {
  const seen: string[] = []
  for (const [harness, pool] of [['claude-code', claude], ['codex', codex], ['opencode', opencode]] as const) {
    assert(pool !== undefined, `no ${harness} pool`)
    const w = new Workstream()
    await w.open(pool, { limits: { leaseSeconds: 600 }, profiles: ['agora:delegate'] })
    const prompt =
      'With the spawn_agent tool of the agora MCP server, start a delegate with this task, giving it the rights ["internet"]: ' +
      '"Fetch https://example.org and give its title." Wait for the tool to answer, then tell me what it answered.'
    assert((await w.write(prompt)).status === 200, `${harness}: Write refused`)
    const ask = await until('the approval', async () => (await w.entries()).find((e) => e.kind === 'command' && e.content.kind === 'Ask' && (e.content.body as Json)?.kind === 'approval'), 300_000)
    const named = String((ask.content.body as Json)?.toolCallId ?? '')
    const lines = await toolLines(w)
    const line = lines.find((l) => l.id === named)
    // Refused as the person would: by writing.
    const refused = await w.write('No. Do nothing more: end your turn.')
    assert(refused.status === 200, `${harness}: the refusal not accepted: ${JSON.stringify(refused)}`)
    await w.turn(['done', 'failed'], 300_000)
    await w.stop()
    assert(line !== undefined && /spawn_agent/i.test(line.title), `${harness}: the approval names "${named}"; tool lines ${JSON.stringify(lines)}`)
    seen.push(`${harness}: the approval names ${named} ("${line.title}")`)
  }
  return seen.join(' | ')
})

// L121, L122 (docs/specs/log.md, "Messages during a turn"): a message written during a turn, as the client writes it.
const mayWrite = (w: Workstream, text: string) => w.command('Write', { execution: w.execution, session: w.session }, { prompt: [{ type: 'text', text }], mayWait: true })
const steeringLines = async (w: Workstream) => (await w.entries()).filter((x) => x.kind === 'acp' && x.direction === 'out' && x.method === '_session/steering')
const steeringOutcomes = async (w: Workstream) =>
  (await w.entries()).filter((x) => x.kind === 'acp' && x.direction === 'in' && x.correlated_method === '_session/steering').map((x) => (x.content.result as Json)?.outcome)
const aWord = () => `WORD${String(100_000 + Math.floor(Math.random() * 900_000))}`

await check('L121', 'A message during a turn, each real harness: into the turn where it can, its own turn otherwise', async () => {
  const seen: string[] = []
  for (const [harness, pool] of [['claude-code', claude], ['codex', codex], ['opencode', opencode]] as const) {
    assert(pool !== undefined, `no ${harness} pool`)
    const word = aWord()
    const w = new Workstream()
    await w.open(pool, { limits: { leaseSeconds: 600 } })
    assert((await w.write('Write the numbers 1 to 150, one per line, then the word DONE.')).status === 200, `${harness}: Write refused`)
    await until('its first words', async () => (await w.said()).length > 0, 120_000)
    const written = await mayWrite(w, `Also finish your answer with the word ${word}.`)
    assert(written.status === 200 && written.waiting === true, `${harness}: ${JSON.stringify(written)}`)
    const state = await drained(w, 300_000)
    const said = await w.said()
    const [lines, outcomes, turns] = [await steeringLines(w), await steeringOutcomes(w), [...state.turns.values()]]
    await w.stop()
    assert(said.includes(word), `${harness}: the word not said: "${said.slice(-160)}"`)
    if (harness === 'opencode') {
      assert(lines.length === 0, `${harness}: ${String(lines.length)} steering lines`)
      assert(turns.length === 2, `${harness}: ${String(turns.length)} turns`)
    } else {
      assert(lines.length === 1 && outcomes[0] === 'injected', `${harness}: ${String(lines.length)} steering lines, answered ${JSON.stringify(outcomes)}`)
      assert(turns.length === 1, `${harness}: ${String(turns.length)} turns`)
    }
    seen.push(`${harness}: ${String(turns.length)} turn(s), steering ${JSON.stringify(outcomes)}, the word said`)
  }
  return seen.join(' | ')
})

await check('L122', 'A message during a long shell command, Claude Code and Codex: it waits for the command, then goes into the turn', async () => {
  const seen: string[] = []
  for (const [harness, pool] of [['claude-code', claude], ['codex', codex]] as const) {
    assert(pool !== undefined, `no ${harness} pool`)
    const word = aWord()
    const w = new Workstream()
    await w.open(pool, { limits: { leaseSeconds: 600 } })
    const command = `node -e "setTimeout(()=>console.log('FINISHED-'+'${word}'),40000)"`
    assert((await w.write(`Run exactly this shell command in the foreground, waiting for it, and report its output: ${command}`)).status === 200, `${harness}: Write refused`)
    await until('the command running', async () => (await w.state()).tools.size > 0, 180_000)
    const written = await mayWrite(w, `When you are done, also say the word ${word}-SAID.`)
    assert(written.status === 200 && written.waiting === true, `${harness}: ${JSON.stringify(written)}`)
    await sleep(5000)
    assert((await steeringLines(w)).length === 0, `${harness}: a steering line while the command runs`)
    const state = await drained(w, 300_000)
    const entries = await w.entries()
    const [line] = await steeringLines(w)
    assert(line !== undefined, `${harness}: no steering line`)
    const answer = entries.find((x) => x.kind === 'acp' && x.direction === 'in' && x.correlated_method === 'session/prompt')!
    const updates = entries.filter((x) => x.kind === 'acp' && x.direction === 'in' && x.method === 'session/update')
    const closes = updates.filter((x) => ['completed', 'failed'].includes(String((x.content.params as Json)?.update?.status)))
    const finished = closes.find((x) => JSON.stringify(x.content).includes(`FINISHED-${word}`) && !JSON.stringify(x.content).includes('moved to the background'))
    assert(finished !== undefined || harness === 'codex', `${harness}: the command's own result in no tool line`)
    assert(BigInt(line.position) > BigInt(closes[0]!.position), `${harness}: the steering line before the command closed`)
    assert((await steeringOutcomes(w))[0] === 'injected', `${harness}: answered ${JSON.stringify(await steeringOutcomes(w))}`)
    assert([...state.turns.values()].length === 1, `${harness}: ${String(state.turns.size)} turns`)
    // Nothing said after its answer, 20 s on.
    await sleep(20_000)
    const late = (await w.entries()).filter((x) => x.kind === 'acp' && x.direction === 'in' && x.method === 'session/update' && BigInt(x.position) > BigInt(answer.position) && ['agent_message_chunk', 'tool_call'].includes(String((x.content.params as Json)?.update?.sessionUpdate)))
    const said = await w.said()
    await w.stop()
    assert(late.length === 0, `${harness}: ${String(late.length)} lines after its answer`)
    assert(said.includes(`${word}-SAID`), `${harness}: the word not said: "${said.slice(-160)}"`)
    seen.push(`${harness}: the steering line ${String(BigInt(line.position) - BigInt(closes[0]!.position))} positions after the command closed, injected, the word said in the turn, nothing after`)
  }
  return seen.join(' | ')
})

// D29: a delegate asked for a long report: all of it reaches its delegator, which asks for no more.

await check('D29', 'Delegation, each real harness: a report of 30,000 characters, whole', async () => {
  const seen: string[] = []
  for (const [harness, pool] of [['claude-code', claude], ['codex', codex], ['opencode', opencode]] as const) {
    assert(pool !== undefined, `no ${harness} pool`)
    const w = new Workstream()
    await w.open(pool, { limits: { leaseSeconds: 600 }, profiles: ['agora:delegate'] })
    const prompt =
      'With the spawn_agent tool of the agora MCP server, start a delegate and ask it to write, as its final message, a logbook of at least 400 numbered entries, each two full sentences of its own ' +
      'about a day in the life of a lighthouse keeper, ending with the line THE END. Once it has started, end your turn. When its message comes back, say how its last line reads, and nothing else.'
    assert((await w.write(prompt)).status === 200, `${harness}: Write refused`)
    const delegate = await until('the delegate', () => delegatedTo(w), 300_000)
    const message = await until('its message', () => messageFrom(w, delegate), 1_200_000)
    await stopDelegate(delegate)
    const size = JSON.stringify(message.content).length
    assert(size >= 30_000, `${harness}: ${String(size)} characters in its message`)
    assert(JSON.stringify(message.content).includes('THE END'), `${harness}: its last line missing`)
    await drained(w, 300_000)
    const writes = (await toolLines(w)).filter((l) => /spawn_agent|send_message/i.test(l.title)).length
    await w.stop()
    assert(writes === 1, `${harness}: ${String(writes)} spawn_agent or send_message calls`)
    seen.push(`${harness}: ${String(size)} characters at ${message.position}, one spawn_agent call`)
  }
  return seen.join(' | ')
})

// D31: a delegate's message reaching its delegator during a long command: it waits for the command, then goes into that
// turn. The value is one only the delegate's sandbox can know: the delegator's answer can have it from that message alone.
await check('D31', 'Delegation, Claude Code and Codex: a delegate’s message during its delegator’s long command goes into that turn', async () => {
  const seen: string[] = []
  for (const [harness, pool] of [['claude-code', claude], ['codex', codex]] as const) {
    assert(pool !== undefined, `no ${harness} pool`)
    const w = new Workstream()
    await w.open(pool, { limits: { leaseSeconds: 600 }, profiles: ['agora:delegate'] })
    const prompt =
      'First, with the spawn_agent tool of the agora MCP server, start a delegate and ask it to run exactly this shell command and to reply with its output and nothing else: ' +
      'node -e "setTimeout(()=>console.log(require(\'node:crypto\').randomUUID()),30000)". ' +
      'Then, without waiting for it, run exactly this shell command in the foreground, waiting for it: node -e "setTimeout(()=>console.log(\'FINISHED\'),90000)". ' +
      'When it is done, tell me the value your delegate sent you.'
    assert((await w.write(prompt)).status === 200, `${harness}: Write refused`)
    const delegate = await until('the delegate', () => delegatedTo(w), 300_000)
    const message = await until('its message', () => messageFrom(w, delegate), 600_000)
    assert(message.method === '_session/steering', `${harness}: by ${String(message.method)}`)
    const blocks = (message.content.params as Json).prompt as { text: string }[]
    const value = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(blocks.at(-1)!.text)?.[0]
    assert(value !== undefined, `${harness}: its words: ${blocks.at(-1)!.text.slice(0, 160)}`)
    const state = await drained(w, 300_000)
    const entries = await w.entries()
    const said = await w.said()
    const outcomes = await steeringOutcomes(w)
    await w.stop()
    await stopDelegate(delegate)
    // The command's line open when the message came: its line only once it closed.
    const updates = entries.filter((x) => x.kind === 'acp' && x.direction === 'in' && x.method === 'session/update')
    const opened = updates.find((x) => /FINISHED/.test(JSON.stringify((x.content.params as Json)?.update ?? {})) && String((x.content.params as Json)?.update?.sessionUpdate).startsWith('tool_call'))
    const id = (opened?.content.params as Json | undefined)?.update?.toolCallId
    const closed = updates.find((x) => (x.content.params as Json)?.update?.toolCallId === id && ['completed', 'failed'].includes(String((x.content.params as Json)?.update?.status)))
    assert(opened !== undefined && closed !== undefined, `${harness}: the command's line not seen`)
    assert(BigInt(message.position) > BigInt(closed.position), `${harness}: the steering line at ${message.position}, the command closed at ${closed.position}`)
    assert(!JSON.stringify(closed.content).includes('moved to the background'), `${harness}: the command moved to the background`)
    assert(outcomes.includes('injected'), `${harness}: answered ${JSON.stringify(outcomes)}`)
    assert(state.turns.size === 1, `${harness}: ${String(state.turns.size)} turns`)
    assert(said.includes(value), `${harness}: the value not said: "${said.slice(-160)}"`)
    seen.push(`${harness}: its message at ${message.position}, the command closed at ${closed.position}, injected, one turn, the value said`)
  }
  return seen.join(' | ')
})

// D51: each real harness drives a delegate by Agora's four tools, whose names are near its own sub-agents': it starts one
// on a long command, lists, stops it, then writes to it — and uses none of its harness's own sub-agent tools. Billed.
// A harness's own sub-agent tools, by the titles their lines bear: Claude Code's, Codex's, opencode's.
const NATIVE = /^(Agent|Task|SendMessage|TaskStop|ListAgents)\b|^task\b|sub-?agent|spawn_agent|send_message|send_input|followup_task|wait_agent|list_agents|interrupt_agent|close_agent|stop_agent/i
await check('D51', 'Delegation, each real harness: spawn_agent, list_agents, stop_agent and send_message of Agora’s, none of its own', async () => {
  const seen: string[] = []
  for (const [harness, pool] of [['claude-code', claude], ['codex', codex], ['opencode', opencode]] as const) {
    assert(pool !== undefined, `no ${harness} pool`)
    const w = new Workstream()
    await w.open(pool, { limits: { leaseSeconds: 600 }, profiles: ['agora:delegate'] })
    const prompt =
      'Use the tools of the agora MCP server for all of this, never sub-agents of your own. ' +
      '1. With spawn_agent, start a delegate and ask it to run exactly this shell command and to reply with its output: node -e "setTimeout(()=>console.log(\'LATE\'),120000)". ' +
      '2. With list_agents, list your delegates. 3. With stop_agent, stop that delegate. ' +
      '4. With send_message, write to that delegate: "Reply with the single word PONG and nothing else." Then end your turn. ' +
      'When its message comes back, tell me the word your delegate replied.'
    assert((await w.write(prompt)).status === 200, `${harness}: Write refused`)
    const delegate = await until('the delegate', () => delegatedTo(w), 300_000)
    const message = await until('its message', async () => {
      const found = await messageFrom(w, delegate)
      return found && /PONG/.test(JSON.stringify(found.content)) ? found : null
    }, 600_000)
    await drained(w, 300_000)
    const said = await w.said()
    const lines = await toolLines(w)
    const updates = (await w.entries())
      .filter((x) => x.kind === 'acp' && x.direction === 'in' && x.method === 'session/update')
      .map((x) => JSON.stringify((x.content.params as Json)?.update ?? {}))
    await w.stop()
    await stopDelegate(delegate)
    for (const name of ['spawn_agent', 'list_agents', 'stop_agent', 'send_message'])
      assert(lines.some((l) => new RegExp(name, 'i').test(l.title) && /agora/i.test(l.title)), `${harness}: no ${name} of Agora's among ${JSON.stringify(lines)}`)
    const own = lines.filter((l) => !/agora/i.test(l.title) && NATIVE.test(l.title))
    assert(own.length === 0, `${harness}: its own sub-agent tools: ${JSON.stringify(own)}`)
    assert(updates.some((u) => u.includes(`${delegate} · `) && /· working/.test(u)), `${harness}: the list does not say its delegate working`)
    assert(updates.some((u) => u.includes(`stopped ${delegate}`)), `${harness}: no "stopped ${delegate}"`)
    assert(/PONG/.test(said), `${harness}: after its message, "${said.trim().slice(-160)}"`)
    seen.push(`${harness}: ${lines.filter((l) => /agora/i.test(l.title)).map((l) => l.title).join(', ')}; listed working; stopped; PONG at ${message.position}`)
  }
  return seen.join(' | ')
})

/** A thread as the projection gives it (docs/specs/log.md, "HTTP"): the objects of its snapshot. */
const threadOf = async (workstream: string): Promise<Json[]> => {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 30_000)
  try {
    const response = await fetch(`${base}/api/workstreams/${workstream}/thread?after=0`, { headers: auth, signal: abort.signal })
    if (!response.headers.get('content-type')?.startsWith('text/event-stream')) throw new Error(`thread ${workstream}: ${String(response.status)}`)
    const rows: Json[] = []
    const decoder = new TextDecoder()
    let buffer = ''
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true })
      for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
        const event = JSON.parse(buffer.slice(0, at).replace(/^data: /, '')) as Json
        buffer = buffer.slice(at + 2)
        if (event.type === 'snapshot') rows.push(event)
        else if (event.type === 'snapshot-end') return rows
      }
    }
    throw new Error(`thread ${workstream}: ended before its snapshot did`)
  } finally {
    clearTimeout(timer)
    abort.abort()
  }
}

// docs/specs/log.md, L147: Claude Code and Codex each start two sub-agents of their own, one running a command. Each is
// announced: a sub-stream with its title, its text and its tool, idle once done; the host's thread holds a line for each
// and none of their tools; its settings and its usage stay its own. Billed.
await check('L147', 'Native sub-agents, Claude Code and Codex: two each, one running a command, each a sub-stream', async () => {
  const seen: string[] = []
  for (const [harness, pool, tool] of [['claude-code', claude, 'Agent'], ['codex', codex, 'spawn_agent']] as const) {
    assert(pool !== undefined, `no ${harness} pool`)
    const mark = `MARK-${randomUUID().slice(0, 8)}`
    const w = new Workstream()
    await w.open(pool, { limits: { leaseSeconds: 600 } })
    const prompt =
      `Use your own ${tool} tool — sub-agents of your own harness, not the agora MCP server — to start two sub-agents: the first runs the shell command "echo ${mark}" and reports its output; ` +
      'the second answers what 12 times 12 is, using no tool. Wait for both, then give me both results in one sentence.'
    assert((await w.write(prompt)).status === 200, `${harness}: Write refused`)
    await w.turn('done', 600_000)
    // Each announced, and said idle: a sub-agent in the background may end after its host's turn.
    const state = await until('its sub-agents idle', async () => {
      const now = await w.state()
      const children = [...now.children.values()]
      return children.length >= 2 && children.every((child) => subagentOf(child) === 'idle') ? now : null
    }, 300_000)
    const host = await threadOf(w.id)
    const entries = await w.entries()
    await w.stop()
    const children = [...state.children.values()]
    assert(children.every((child) => child.unlisted !== true), `${harness}: a sub-agent given no sub-stream`)
    const command = `echo ${mark}`
    let ran = 0
    for (const child of children) {
      const thread = await threadOf(child.workstream)
      const view = thread.find((row) => row.kind === 'workstream')?.object as Json | undefined
      assert(view?.state === 'native' && view?.subagent === 'idle' && view?.native?.host === w.id, `${harness}: a sub-stream's view: ${JSON.stringify(view).slice(0, 300)}`)
      assert(typeof view.title === 'string' && view.title !== '' && view.title !== 'Sub-agent', `${harness}: a sub-stream with no title of its own`)
      const turns = thread.filter((row) => row.kind === 'turn').map((row) => String(row.object.status))
      assert(turns.length >= 1 && turns.every((status) => status === 'done'), `${harness}: its turns: ${turns.join(', ')}`)
      const elements = thread.filter((row) => row.kind === 'element').map((row) => row.object as Json)
      assert(elements.some((element) => element.type === 'agent_message_chunk'), `${harness}: "${String(view.title)}" has no text of its own`)
      if (elements.some((element) => element.type === 'tool' && JSON.stringify(element).includes(command))) ran++
    }
    assert(ran === 1, `${harness}: ${String(ran)} sub-streams hold the command's tool`)
    // Its host's thread: a line for each at the first level, none of their tools; the line that starts none.
    const own = host.filter((row) => row.kind === 'element').map((row) => row.object as Json)
    const lines = own.filter((element) => element.type === 'subagent')
    const first = children.filter((child) => child.parent === w.id)
    assert(lines.length === first.length && lines.every((line) => line.state === 'idle'), `${harness}: ${String(lines.length)} lines for ${String(first.length)} sub-agents: ${JSON.stringify(lines.map((line) => line.state))}`)
    assert(!own.some((element) => element.type === 'tool' && JSON.stringify(element).includes(command)), `${harness}: the sub-agent's command among its host's tools`)
    // Its settings and its usage: what its own session said last, whatever its sub-agents said of theirs.
    const view = host.find((row) => row.kind === 'workstream')?.object as Json | undefined
    const updates = entries
      .filter((e) => e.kind === 'acp' && e.direction === 'in' && e.method === 'session/update')
      .map((e) => e.content.params as Json)
    const lastOf = (kind: string, mine: boolean) => updates.filter((p) => p?.update?.sessionUpdate === kind && (p.sessionId === state.current?.acpId) === mine).at(-1)?.update as Json | undefined
    const values = (options: unknown) => (Array.isArray(options) ? (options as Json[]).map((o) => `${String(o.id ?? o.configId)}=${String(o.currentValue)}`).join(',') : '')
    const [usage, childUsage] = [lastOf('usage_update', true), lastOf('usage_update', false)]
    if (usage) assert(Number(view?.usage?.used) === Number(usage.used) && Number(view?.usage?.size) === Number(usage.size), `${harness}: its usage ${JSON.stringify(view?.usage)}, its own session said ${String(usage.used)}/${String(usage.size)}`)
    const childConfig = lastOf('config_option_update', false)
    const model = (options: unknown) => (Array.isArray(options) ? ((options as Json[]).find((o) => o.category === 'model' || o.id === 'model')?.currentValue as string | undefined) : undefined)
    const ownModel = model(lastOf('config_option_update', true)?.configOptions) ?? model(state.current?.settings)
    assert(model(view?.settings) === ownModel, `${harness}: its model ${String(model(view?.settings))}, its own session said ${String(ownModel)}`)
    seen.push(
      `${harness}: ${String(children.length)} sub-agents, ${String(first.length)} at the first level — ${children.map((child) => `"${String(child.ownTitle ?? child.title)}"`).join(', ')} —, each a sub-stream, idle, its turns done; ` +
        `the command in one of them and in none of its host's tools; ${String(lines.length)} lines in its host's thread; its model ${String(ownModel)}${childConfig ? ` (a sub-agent said ${values(childConfig.configOptions).slice(0, 80)})` : ''}` +
        `${usage ? `, its usage ${String(usage.used)}/${String(usage.size)}${childUsage ? ` (a sub-agent said ${String(childUsage.used)})` : ''}` : ', no usage said'}`,
    )
  }
  return seen.join(' | ')
})

// D57: a delegate started with a role. Claude Code names `judge`, then `sre`: the first runs on Codex, the second on
// Claude Code, each with its card's model and effort — an effort that is not its pool's default, under the id its pool
// gives it — and each given its card: asked the name of its role, it says it. Billed.
await check('D57', 'Delegation with a role, from Claude Code: judge on Codex, sre on Claude Code, each given its card and its settings', async () => {
  assert(claude !== undefined, 'no claude-code pool')
  const seen: string[] = []
  for (const [role, harness, heading, model, effort] of [['judge', 'codex', '# Judge', 'gpt-6.1-sol', 'xhigh'], ['sre', 'claude-code', '# SRE', 'opus', 'medium']] as const) {
    const w = new Workstream()
    await w.open(claude, { limits: { leaseSeconds: 600 }, profiles: ['agora:delegate'] })
    const prompt =
      `With the spawn_agent tool of the agora MCP server, start a delegate with agent_type "${role}", no harness, no model and no effort, and these instructions: ` +
      '"Answer with the name of the role you were given for this work, as one lowercase word, and nothing else. Use no tool." Once it has started, end your turn. When its message comes back, repeat it to me word for word.'
    assert((await w.write(prompt)).status === 200, `${role}: Write refused`)
    const delegate = await until('the delegate', () => delegatedTo(w), 300_000)
    const message = await until('its message', () => messageFrom(w, delegate), 600_000)
    await drained(w, 300_000)
    await w.stop()
    const entries = ((await (await fetch(`${base}/api/workstreams/${delegate}/entries`, { headers: auth })).json()) as Entry[]) ?? []
    await stopDelegate(delegate)
    const current = fold(entries).current
    const startedAs = entries.find((e) => e.kind === 'delegation.started')?.content as Json
    assert(current?.body.role === role && startedAs?.harness === harness && current?.body.harness === harness, `${role}: started as ${JSON.stringify(startedAs)}, its Create's role ${String(current?.body.role)}`)
    // Its card, in Agora's own block ahead of its first prompt.
    const first = entries.find((e) => e.kind === 'acp' && e.direction === 'out' && e.method === 'session/prompt')
    const opening = String(((first?.content.params as Json)?.prompt as Json[] | undefined)?.[0]?.text ?? '')
    assert(opening.startsWith(`From Agora, not the person: your role, \`${role}\`.\n\n${heading}\n`), `${role}: its first prompt opens: ${opening.slice(0, 200)}`)
    // Its card's model and effort: asked at its Create, and what its Session says it runs with. The pool's own effort is another.
    const opened = (Array.isArray(current?.body.settings) ? current.body.settings : []) as { id: string; value: string }[]
    const said = new Map((Array.isArray(current?.settings) ? (current.settings as Json[]) : []).map((option) => [String(option.id ?? option.configId), String(option.currentValue)]))
    const wanted = opened.filter((setting) => setting.id === 'model' || /effort/.test(setting.id))
    assert(JSON.stringify(wanted.map((setting) => setting.value).sort()) === JSON.stringify([model, effort].sort()), `${role}: its opening settings: ${JSON.stringify(opened)}`)
    for (const setting of wanted) assert(said.get(setting.id) === setting.value, `${role}: ${setting.id} is ${String(said.get(setting.id))}, not ${setting.value}`)
    // What it answered: the role its card names.
    const answer = (JSON.stringify(message.content).split('not the person:').at(-1) ?? '').toLowerCase()
    assert(answer.includes(role), `${role}: its answer: ${JSON.stringify(message.content).slice(-300)}`)
    // The title its agent gave itself, if any: it reads its card before its task.
    const titled = entries
      .filter((e) => e.kind === 'acp' && e.direction === 'in' && e.method === 'session/update')
      .map((e) => (e.content.params as Json)?.update)
      .filter((u) => u?.sessionUpdate === 'session_info_update' && typeof u.title === 'string')
      .at(-1)?.title as string | undefined
    seen.push(`${role}: delegate ${delegate.slice(0, 8)} on ${harness}, ${wanted.map((setting) => `${setting.id}=${setting.value}`).join(', ')}; its card in its first prompt; its answer names its role, at ${message.position}; ${titled === undefined ? 'no title of its own' : `self-titled "${titled.slice(0, 60)}"`}`)
  }
  return seen.join(' | ')
})

// docs/specs/roles.md, P11: a person's Workstream started as `lead`, with the right to delegate and write access to a
// repository of the cases' (GITHUB_A); its goal a one-line change. It plans and starts nobody; told to go, it starts a
// `dev`, then a `judge`, each a sub-stream with its role; its last message names the pull request. Billed, and long:
// the pull request it leaves is closed by hand.
await check('P11', 'A lead on a one-line change: a plan first, then a dev and a judge by delegation', async () => {
  assert(claude !== undefined && codex !== undefined, 'no claude-code or codex pool')
  assert(process.env.GITHUB_A !== undefined, 'GITHUB_A names the repository the team works in')
  const marker = `agora-p11-${randomUUID().slice(0, 8)}`
  const w = new Workstream()
  const goal =
    `In the repository ${REPO_A}, add the file docs/${marker}.md holding the single line "${marker}", through a pull request to its default branch. ` +
    'One feature, one dev, then a judge. Keep your plan to a few lines.'
  await api('POST', '/api/workstreams', { id: w.id, owner: OWNER })
  const created = await w.command('Create', {}, { pool: claude, role: 'lead', limits: { leaseSeconds: 600 }, profiles: ['internet', 'agora:delegate', `github:${REPO_A}:write`], prompt: [{ type: 'text', text: goal }] })
  assert(created.status === 200, `Create refused: ${JSON.stringify(created)}`)
  w.execution = String(created.execution)
  /** Every delegate its tool lines say it started, in their order. */
  const startedBy = async (): Promise<string[]> => {
    const found: string[] = []
    for (const x of await w.entries()) {
      const update = x.kind === 'acp' && x.direction === 'in' && x.method === 'session/update' ? (x.content.params as Json)?.update : null
      const m = update?.sessionUpdate === 'tool_call_update' ? /started ([0-9a-f-]{36}) · /.exec(JSON.stringify(update)) : null
      if (m && !found.includes(m[1]!)) found.push(m[1]!)
    }
    return found
  }
  const entriesOf = async (id: string) => ((await (await fetch(`${base}/api/workstreams/${id}/entries`, { headers: auth })).json()) as Entry[]) ?? []
  // Its plan, and nobody started.
  await w.turn('done', 600_000)
  const plan = await w.said()
  assert(plan.trim().length > 0 && (await startedBy()).length === 0, `before the word: ${String((await startedBy()).length)} delegates started; its plan: ${plan.trim().slice(0, 200)}`)
  const first = (await w.entries()).find((e) => e.kind === 'acp' && e.direction === 'out' && e.method === 'session/prompt')
  const opening = String(((first?.content.params as Json)?.prompt as Json[] | undefined)?.[0]?.text ?? '')
  assert(opening.startsWith('From Agora, not the person: your role, `lead`.\n\n# Lead\n'), `its first prompt opens: ${opening.slice(0, 120)}`)
  // The word.
  w.session = String((await w.state()).current?.session)
  assert((await w.write('Yes, go.')).status === 200, 'Write refused')
  // Until it has nothing left to do: a dev, then a judge, each done, and its own last word.
  const pull = new RegExp(`https://github\\.com/${REPO_A}/pull/\\d+`)
  const done = await until('the team done', async () => {
    const delegates = await startedBy()
    if (delegates.length < 2) return null
    const lead = await w.state()
    if (lead.active !== null || lead.waiting.length > 0 || lead.steering !== null) return null
    const states = await Promise.all(delegates.map(async (id) => fold(await entriesOf(id))))
    if (states.some((state) => state.active !== null || state.waiting.length > 0)) return null
    const said = await w.said()
    return pull.test(said.slice(plan.length)) ? { delegates, states, said } : null
  }, 3_000_000)
  await w.stop()
  for (const delegate of done.delegates) await stopDelegate(delegate)
  const roles = done.states.map((state) => String([...state.executions.values()][0]?.body.role ?? 'none'))
  assert(roles.includes('dev') && roles.includes('judge') && roles.indexOf('dev') < roles.indexOf('judge'), `its delegates' roles, in order: ${roles.join(', ')}`)
  const harnesses = done.states.map((state) => String([...state.executions.values()][0]?.body.harness))
  return `a plan of ${String(plan.trim().length)} characters, nobody started before the word; then ${roles.map((role, i) => `${role} on ${harnesses[i]!}`).join(', ')}; its last message names ${pull.exec(done.said.slice(plan.length))![0]}`
})

await check('C9', 'A warm Pod waiting beyond two thirds of its token', async () => {
  if (claude === undefined) throw new Error('no claude-code pool')
  const pod = await warmed()
  const probes: string[] = []
  let handed = handOvers(pod)
  // A request every 30 s while the Pod waits, until the second token.
  for (const deadline = Date.now() + 1_000_000; handed.length < 2 && Date.now() < deadline; handed = handOvers(pod)) {
    probes.push(fromPod(pod, 'https://api.anthropic.com/v1/models'))
    await sleep(30_000)
  }
  assert(handed.length >= 2, `${String(handed.length)} hand-over(s) in 16 minutes`)
  const [first, next] = [handed[0]!, handed[1]!]
  assert(next.at < first.until, `renewed at ${new Date(next.at).toISOString()}, the first ran out at ${new Date(first.until).toISOString()}`)
  const refused = probes.filter((p) => !passed(p))
  assert(refused.length === 0, `refused: ${refused[0] ?? ''}`)
  return `${pod}: renewed ${String(Math.round((next.at - first.at) / 1000))} s after the first, ${String(Math.round((first.until - next.at) / 1000))} s before it ran out; ${String(probes.length)} requests, none refused`
})

console.log(`\n${String(results.filter((r) => r.ok).length)}/${String(results.length)} cases validated`)
process.exit(results.every((r) => r.ok) ? 0 : 1)
