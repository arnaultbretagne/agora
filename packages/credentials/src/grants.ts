// Composition by policy (docs/specs/credentials.md, "The gateway"): an execution's rights are a set of
// profiles, compiled here into grants — host, anchored regex on path and query, methods — and signed
// by Agora into a short JWT. The gateway checks each request against those grants, then sets the
// broad credential it holds for the host. No entity per combination: the set lives in the JWT.
import { createPrivateKey, createPublicKey, randomUUID, sign, type KeyObject } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import type { Credentials } from '@agora/harness-bridge/outbound'
import { LIMIT_ENDPOINTS } from './limits.ts'

export interface Grant {
  readonly host: string
  /** Anchored regex on `request.pathAndQuery`; every path when absent. */
  readonly path?: string
  /** Every method when absent. */
  readonly methods?: readonly string[]
  /**
   * Anchored regex on `request.host`, for a grant on many hosts: only a route whose hostnames are a wildcard reads
   * it. `host` then holds that wildcard, which no request's host equals, so no other route's rule covers the grant.
   */
  readonly hostPattern?: string
  /**
   * The MCP tools a call may name, on a route whose backend is an MCP server: there every message is a `POST`
   * to one path, so the gateway checks the tool in the protocol (`mcpAuthorization`). Every tool, prompt and
   * resource of the server when absent; only these tools, and no prompt or resource, when present.
   */
  readonly tools?: readonly string[]
  /**
   * On GitHub, who acts (docs/specs/credentials.md, "GitHub identities"): the GitHub App whose token the gateway sets
   * for what this grant covers. `contributor` when absent; `contributor` wins when grants of both cover a request.
   */
  readonly identity?: GitHubIdentity
}

/**
 * GitHub's actors for Agora: one writes (`agora-contributor[bot]`), one reviews (`agora-reviewer[bot]`); and the operator,
 * whose account merges from the merge card — Agora's own `merge` grant alone names it (docs/specs/merge.md).
 */
export type GitHubIdentity = 'contributor' | 'reviewer' | 'operator'

/** An MCP server a profile opens, as `session/new` names it: reached through the gateway like any host, with no secret. */
export interface McpServer {
  readonly type: 'http'
  readonly name: string
  readonly url: string
  readonly headers: readonly { readonly name: string; readonly value: string }[]
}

export class ProfileRefused extends Error {
  readonly status = 400
}

const NAME = /^[A-Za-z0-9._-]{1,100}$/
const READ = ['GET', 'HEAD'] as const

/** The previews (infra-k8s ADR 0017 v4, §7): one DNS label, `pr-<n>-<app>`, under `preview.bretagne.dev`. */
export const PREVIEW_HOSTS = '*.preview.bretagne.dev'
export const PREVIEW_HOST_PATTERN = '^pr-[1-9][0-9]*-[a-z0-9]([a-z0-9-]*[a-z0-9])?\\.preview\\.bretagne\\.dev$'
/** The Obsidian vault's MCP server (obsidian-mcp 0.4.0): the tools that only read it, and those that change it. */
const VAULT_HOST = 'vault.bretagne.dev'
export const VAULT_READ_TOOLS: readonly string[] = ['read_note', 'search_content', 'search_properties', 'get_backlinks', 'list_properties', 'get_property_values']
// clip_url fetches a page and writes it into the vault as a note; update_schema writes the schema overlay.
export const VAULT_WRITE_TOOLS: readonly string[] = ['create_note', 'update_note', 'delete_note', 'move_note', 'update_schema', 'clip_url']
const VAULT: McpServer = { type: 'http', name: 'vault', url: `https://${VAULT_HOST}/mcp`, headers: [] }
/**
 * The name the sandbox gives the cluster's API server: it resolves nowhere (`.internal` is reserved for private
 * use), and only the gateway's `kubernetes` route knows it, which sends it to the API server.
 */
export const KUBERNETES_HOST = 'kubernetes.agora.internal'
/**
 * The name the sandbox gives Agora's own MCP server (docs/specs/mcp.md): it resolves nowhere, and only the
 * gateway's `agora` route knows it, which sends it to the server's port for the gateway alone.
 */
export const AGORA_MCP_HOST = 'mcp.agora.internal'
/** Cloud Code's endpoint, the one agy 1.5.13 calls by default (its `--cloud_code_endpoint`). */
export const ANTIGRAVITY_HOST = 'daily-cloudcode-pa.googleapis.com'
const AGORA: McpServer = { type: 'http', name: 'agora', url: `https://${AGORA_MCP_HOST}/mcp`, headers: [] }
const AGORA_MCP_GRANT: Grant = { host: AGORA_MCP_HOST, path: '^/mcp$', methods: ['GET', 'POST', 'DELETE'] }
/** A repository's write, which opens `propose_merge` for it (docs/specs/merge.md). */
export const GITHUB_WRITE = /^github:([^/:]+\/[^/:]+):write$/
/** The profiles that open Agora's MCP server; Agora tells their tools apart (docs/specs/mcp.md, "The path"). */
const AGORA_PROFILES: ReadonlySet<string> = new Set(['agora:read', 'agora:delegate', 'agora:submit'])
/**
 * Agora's own profiles, given by Agora alone — `agora:submit` to every delegate, to reach its delegator
 * (docs/specs/delegation.md, "A delegation") —: never offered, never named by a Create or a Scope.
 */
export const AGORA_OWN_PROFILES: ReadonlySet<string> = new Set(['agora:submit'])
/**
 * The profiles Agora gives every new execution, a person's or a delegate's, without anyone naming them
 * (docs/specs/credentials.md, "Default profiles"): Agora's MCP server read, and the previews. Never offered;
 * a Create or a Scope may name them, offered or not.
 */
export const DEFAULT_PROFILES: readonly string[] = ['agora:read', 'previews']

/** A Create's profiles with the defaults it lacks, after its own: what its execution holds. */
export function withDefaults(profiles: readonly string[]): string[] {
  return [...profiles, ...DEFAULT_PROFILES.filter((profile) => !profiles.includes(profile))]
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Compiles one profile. The catalogue is here, in code, reviewed like code. */
export function compileProfile(profile: string): Grant[] {
  if (profile === 'anthropic') return [{ host: 'api.anthropic.com' }]
  // z.ai (GLM): its OpenAI- and Anthropic-compatible APIs share the host.
  if (profile === 'zai') return [{ host: 'api.z.ai' }]
  // Xiaomi MiMo's Token Plan, Europe: inference alone, as opencode calls it. The plan's consumption is the `limits` grant's.
  if (profile === 'xiaomi') return [{ host: 'token-plan-ams.xiaomimimo.com', path: '^/v1/chat/completions$', methods: ['POST'] }]
  // ChatGPT, for codex: only its backend's codex and account paths — the session reaches the whole
  // account, conversations included.
  if (profile === 'chatgpt') return [{ host: 'chatgpt.com', path: '^/backend-api/(codex|wham)(/[^?]*)?(\\?.*)?$' }]
  // Google's Antigravity, for agy, on the cluster's own Google login: Cloud Code's internal API, where agy infers and
  // reads its tier, models and quota, and the account's user info. The login's token reaches the account's whole
  // Google Cloud: nothing else of googleapis.com, and never the token endpoint, so nothing in the sandbox refreshes it.
  if (profile === 'antigravity')
    return [
      { host: ANTIGRAVITY_HOST, path: '^/v1internal:[A-Za-z]+(\\?.*)?$' },
      { host: 'www.googleapis.com', path: '^/oauth2/v2/userinfo$', methods: ['GET'] },
    ]
  // The Internet: `*` stands for any host the gateway has no route of its own for, reached with no
  // credential. The routes with a credential compare the grant's host with the request's, so this
  // grant never opens them; GitHub's public routes read `*` too, for what anyone may read there.
  if (profile === 'internet') return [{ host: '*' }]
  // The previews, for a judge: every method on every path of a preview's host, through its gate.
  if (profile === 'previews') return [{ host: PREVIEW_HOSTS, hostPattern: PREVIEW_HOST_PATTERN }]
  // The vault: its MCP endpoint only — POST for every message, GET for the server's stream, DELETE to end the
  // session. Read names its tools, which leaves out the others, the prompt included; write names none: the whole server.
  if (profile === 'vault:read') return [{ host: VAULT_HOST, path: '^/mcp$', methods: ['GET', 'POST', 'DELETE'], tools: [...VAULT_READ_TOOLS] }]
  if (profile === 'vault:write') return [{ host: VAULT_HOST, path: '^/mcp$', methods: ['GET', 'POST', 'DELETE'] }]
  // The cluster, read: GET and HEAD on the API's own paths — a watch is a GET. What may be read is the
  // credential's RBAC: no Secret, no exec, attach, port-forward or proxy, no token (docs/specs/credentials.md).
  if (profile === 'kubernetes:read') return [{ host: KUBERNETES_HOST, path: '^/(api|apis|openapi|version)(/[^?]*)?(\\?.*)?$', methods: [...READ] }]
  // Agora's own MCP server: its endpoint only, as the vault's. No tools: Agora tells its tools apart itself, by
  // the rights it recorded (docs/specs/mcp.md).
  if (profile === 'agora:read' || profile === 'agora:delegate' || profile === 'agora:submit') return [AGORA_MCP_GRANT]
  const github = /^github:([^/:]+)\/([^/:]+):(read|review|write)$/.exec(profile)
  if (github !== null) {
    const [, owner = '', repo = '', level] = github
    if (!NAME.test(owner) || !NAME.test(repo) || repo === '.' || repo === '..') throw new ProfileRefused(`invalid repo: ${owner}/${repo}`)
    const rest = `^/repos/${escape(owner)}/${escape(repo)}(/[^?]*)?(\\?.*)?$`
    // git smart HTTP: a clone POSTs too (git-upload-pack); writing is git-receive-pack.
    const services = level === 'write' ? '(upload|receive)' : 'upload'
    const git = `^/${escape(owner)}/${escape(repo)}(\\.git)?/(info/refs\\?service=git-${services}-pack|git-${services}-pack)$`
    // Review: every method on the REST API and clone and fetch, as the reviewer's own App; GitHub's rules on main, not
    // the grant, keep it from merging (docs/specs/credentials.md, "GitHub identities").
    if (level === 'review') return [{ host: 'api.github.com', path: rest, identity: 'reviewer' }, { host: 'github.com', path: git, identity: 'reviewer' }]
    // A write opens Agora's MCP server too, for `propose_merge` on that repository (docs/specs/merge.md).
    return level === 'write'
      ? [{ host: 'api.github.com', path: rest, identity: 'contributor' }, { host: 'github.com', path: git, identity: 'contributor' }, AGORA_MCP_GRANT]
      : [{ host: 'api.github.com', path: rest, methods: [...READ], identity: 'contributor' }, { host: 'github.com', path: git, identity: 'contributor' }]
  }
  throw new ProfileRefused(`unknown profile: ${profile}`)
}

/**
 * The profiles Agora gives itself, never an execution: unknown to `compileProfile`, so a Create or a
 * Scope naming one is refused. `limits` reads each account's usage endpoint (limits.ts): its exact path with its method
 * alone — a `GET`, or Google's `POST`s: the quota summary, the `loadCodeAssist` before it, the per-model quota after it.
 */
const OWN_PROFILES: Readonly<Record<string, () => Grant[]>> = {
  limits: () =>
    Object.values(LIMIT_ENDPOINTS).flatMap((e) => [
      ...(e.prelude === undefined ? [] : [{ host: e.host, path: `^${escape(e.prelude.path)}$`, methods: ['POST'] }]),
      { host: e.host, path: `^${escape(e.path)}$`, methods: [e.method ?? 'GET'] },
      ...(e.fallback === undefined ? [] : [{ host: e.host, path: `^${escape(e.fallback.path)}$`, methods: [e.method ?? 'GET'] }]),
    ]),
  // The merge card (docs/specs/merge.md): a pull request and its reviews read, its merge, as the operator.
  merge: () => [
    { host: 'api.github.com', path: '^/repos/[^/?]+/[^/?]+/pulls/[0-9]+(/reviews)?(\\?[^/]*)?$', methods: ['GET'], identity: 'operator' },
    { host: 'api.github.com', path: '^/repos/[^/?]+/[^/?]+/pulls/[0-9]+/merge$', methods: ['PUT'], identity: 'operator' },
  ],
}

/**
 * What a pool may declare for its warm Pods (docs/specs/credentials.md, "Base profiles"): a service, never a repository nor the
 * Internet. A harness's infrastructure, a pool's alone: never offered, never named by a Create, a Scope or a delegate's `rights`.
 */
export const BASE_PROFILES: ReadonlySet<string> = new Set(['anthropic', 'zai', 'xiaomi', 'chatgpt', 'antigravity'])

/** The annotation on a SandboxWarmPool that declares its base profiles, separated by commas. */
export const BASE_PROFILES_ANNOTATION = 'agora.bretagne.dev/base-profiles'

/** A pool's annotation, read: its base profiles, or none and the first profile refused. */
export function baseProfiles(annotation: string | undefined): { profiles: string[]; refused: string | null } {
  const profiles = (annotation ?? '')
    .split(',')
    .map((profile) => profile.trim())
    .filter((profile) => profile !== '')
  const refused = profiles.find((profile) => !BASE_PROFILES.has(profile)) ?? null
  return refused === null ? { profiles, refused: null } : { profiles: [], refused }
}

/** The MCP servers an execution's profiles open, for its `session/new` (docs/specs/credentials.md, "MCP servers"): each once. */
export function mcpServers(profiles: readonly string[]): McpServer[] {
  const servers: McpServer[] = []
  if (profiles.some((profile) => profile === 'vault:read' || profile === 'vault:write')) servers.push(VAULT)
  if (profiles.some((profile) => AGORA_PROFILES.has(profile) || GITHUB_WRITE.test(profile))) servers.push(AGORA)
  return servers
}

export function compileProfiles(profiles: readonly string[]): Grant[] {
  if (profiles.length === 0) throw new ProfileRefused('no profile')
  return profiles.flatMap(compileProfile)
}

/** A profile that may be offered: known to the catalogue, and not a base profile, which is a pool's alone. */
function checkOffered(profile: string): void {
  if (BASE_PROFILES.has(profile)) throw new ProfileRefused(`base profile, a pool's alone, never offered: ${profile}`)
  compileProfile(profile)
}

/** `OFFERED_PROFILES`, read (docs/specs/credentials.md, "Offered profiles"): each profile once, all known to the catalogue, none a base profile. */
export function offeredProfiles(value: string | undefined): string[] {
  const profiles = [...new Set((value ?? '').split(',').map((p) => p.trim()).filter((p) => p !== ''))]
  for (const profile of profiles) checkOffered(profile)
  return profiles
}

/**
 * Whether a profile may be named, given those offered: itself; a default profile, always; the read or the review of a
 * repository under its write, its read under its review; the vault's read under its write. Never a base profile.
 */
export function offers(offered: readonly string[], profile: string): boolean {
  if (BASE_PROFILES.has(profile)) return false
  if (offered.includes(profile) || DEFAULT_PROFILES.includes(profile)) return true
  const github = /^(github:[^:]+):(read|review)$/.exec(profile)
  if (github !== null) return offered.includes(`${github[1]!}:write`) || (github[2] === 'read' && offered.includes(`${github[1]!}:review`))
  return profile === 'vault:read' && offered.includes('vault:write')
}

export interface GrantSignerOptions {
  /** The gateway's CONNECT listener as the bridge reaches it, `host:port`. */
  readonly proxy: string
  readonly keyFile: string
  readonly keyId: string
  readonly issuer: string
  readonly audience: string
  /**
   * What an execution may be given beyond its pool's base profiles, never one of them; any other profile when empty. A default profile listed
   * here is not offered again (`describe`), and still keeps the list from being empty.
   */
  readonly offered?: readonly string[]
}

/**
 * What checks a grant Agora signed (docs/specs/mcp.md, "The caller"): the public half of its key, and the key id,
 * issuer and audience it signs with. The gateway checks the grant first; Agora's MCP server checks it again.
 */
export interface GrantKey {
  readonly publicKey: KeyObject
  readonly keyId: string
  readonly issuer: string
  readonly audience: string
}

export class GrantSigner {
  private readonly options: GrantSignerOptions
  private key: KeyObject | null = null

  constructor(options: GrantSignerOptions) {
    for (const profile of options.offered ?? []) checkOffered(profile)
    this.options = options
  }

  get offered(): readonly string[] {
    return this.options.offered ?? []
  }

  describe(): { proxy: string; profiles: string[]; base: string[]; offered: string[] } {
    return {
      proxy: this.options.proxy,
      profiles: ['anthropic', 'zai', 'xiaomi', 'chatgpt', 'antigravity', 'internet', 'github:<owner>/<repo>:read', 'github:<owner>/<repo>:review', 'github:<owner>/<repo>:write', 'vault:read', 'vault:write', 'kubernetes:read', 'previews'],
      base: [...BASE_PROFILES],
      // The defaults are every execution's already: never offered (docs/specs/credentials.md, "Default profiles").
      offered: this.offered.filter((profile) => !DEFAULT_PROFILES.includes(profile)),
    }
  }

  /** What checks the grants this signer signs: its key's public half, read from its file. */
  async grantKey(): Promise<GrantKey> {
    this.key ??= createPrivateKey(await readFile(this.options.keyFile))
    return { publicKey: createPublicKey(this.key), keyId: this.options.keyId, issuer: this.options.issuer, audience: this.options.audience }
  }

  /**
   * A token for these profiles; for none, a token with no grant, which withdraws the one before it.
   * `address` is the Pod's, as Kubernetes records it: the gateway takes the token only from there, so a
   * token read out of the Pod is worth nothing anywhere else.
   */
  async mint(input: { label: string; ttlSeconds: number; profiles?: readonly string[]; address: string }): Promise<Credentials> {
    if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds < 60 || input.ttlSeconds > 24 * 3600) throw new ProfileRefused('duration out of bounds: 60 to 86,400 s')
    if (isIP(input.address) === 0) throw new ProfileRefused(`invalid address: ${input.address}`)
    const grants = (input.profiles ?? []).flatMap((profile) => OWN_PROFILES[profile]?.() ?? compileProfile(profile))
    this.key ??= createPrivateKey(await readFile(this.options.keyFile))
    const now = Math.floor(Date.now() / 1000)
    const exp = now + input.ttlSeconds
    const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
    const header = { alg: 'EdDSA', typ: 'JWT', kid: this.options.keyId }
    const payload = { iss: this.options.issuer, aud: this.options.audience, sub: input.label, jti: randomUUID(), iat: now, exp, ip: input.address, profiles: input.profiles, grants }
    const data = `${encode(header)}.${encode(payload)}`
    const token = `${data}.${sign(null, Buffer.from(data), this.key).toString('base64url')}`
    return { proxy: this.options.proxy, token, expiresAt: new Date(exp * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z') }
  }
}
