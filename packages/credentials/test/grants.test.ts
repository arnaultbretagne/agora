// Profiles compiled into grants, and the JWT that carries them (docs/specs/credentials.md, "The gateway").
// The regexes only use what RE2 (the gateway's CEL `matches`) and JavaScript share.
import assert from 'node:assert/strict'
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { AGORA_MCP_HOST, ANTIGRAVITY_HOST, BASE_PROFILES, baseProfiles, compileProfile, compileProfiles, DEFAULT_PROFILES, GrantSigner, KUBERNETES_HOST, mcpServers, offeredProfiles, offers, ProfileRefused, VAULT_READ_TOOLS, VAULT_WRITE_TOOLS, withDefaults, type Grant } from '../src/index.ts'

/** What the rule of the gateway's routes with a credential decides, replayed in JavaScript. */
function allowed(grants: readonly Grant[], host: string, method: string, pathAndQuery: string): boolean {
  return grants.some((g) => g.host === host && (g.path === undefined || new RegExp(g.path).test(pathAndQuery)) && (g.methods === undefined || g.methods.includes(method)))
}

/** The same for the `internet` route, which takes every host without a route of its own: a grant on `*`. */
function allowedOnline(grants: readonly Grant[], method: string, pathAndQuery: string): boolean {
  return grants.some((g) => g.host === '*' && (g.path === undefined || new RegExp(g.path).test(pathAndQuery)) && (g.methods === undefined || g.methods.includes(method)))
}

/** A read, as GitHub's public routes take it: GET and HEAD, and on github.com git-upload-pack's POST, never git-receive-pack. */
function readsGitHub(host: string, method: string, pathAndQuery: string): boolean {
  if (host === 'api.github.com') return ['GET', 'HEAD'].includes(method)
  if (host !== 'github.com') return false
  return (['GET', 'HEAD'].includes(method) && !/git-receive-pack/.test(pathAndQuery)) || (method === 'POST' && /^\/[^/?]+\/[^/?]+\/git-upload-pack$/.test(pathAndQuery))
}

/** What the gateway decides on GitHub: a request a grant covers takes the routes with a grant, the rest the public ones. */
function allowedOnGitHub(grants: readonly Grant[], host: string, method: string, pathAndQuery: string): boolean {
  return allowed(grants, host, method, pathAndQuery) || (allowedOnline(grants, method, pathAndQuery) && readsGitHub(host, method, pathAndQuery))
}

/**
 * Who acts on GitHub, as the gateway's listener decides it (docs/specs/credentials.md, "GitHub identities"): the
 * contributor when a grant of its own — or one naming none — covers the request, else the reviewer when one of its
 * grants does, else nobody of Agora's: the public routes, or the gateway's refusal.
 */
function identityOnGitHub(grants: readonly Grant[], host: string, method: string, pathAndQuery: string): string {
  const covers = (identity: string) => allowed(grants.filter((g) => (g.identity ?? 'contributor') === identity), host, method, pathAndQuery)
  if (covers('contributor')) return 'contributor'
  if (covers('reviewer')) return 'reviewer'
  return allowedOnGitHub(grants, host, method, pathAndQuery) ? 'public' : 'refused'
}

/**
 * What the `previews` route decides, replayed: hostnames `*.preview.bretagne.dev`, and its rule — some grant with a
 * `hostPattern` the request's host matches, then path and method as on the other routes.
 */
function allowedOnPreviews(grants: readonly Grant[], host: string, method: string, pathAndQuery: string): boolean {
  if (!host.endsWith('.preview.bretagne.dev')) return false
  return grants.some((g) => g.hostPattern !== undefined && new RegExp(g.hostPattern).test(host) && (g.path === undefined || new RegExp(g.path).test(pathAndQuery)) && (g.methods === undefined || g.methods.includes(method)))
}

type McpTarget = { tool: string } | { prompt: string }

/** `mcp.tool.name` as CEL reads it: an error on a prompt or a resource, where `mcp.tool` is absent. */
function toolName(target: McpTarget): string {
  if (!('tool' in target)) throw new Error('no such key: tool')
  return target.tool
}

/** The vault route's tool rule: `(!has(g.tools) || (has(mcp.tool) && mcp.tool.name in g.tools))`. */
const TOOL_RULE = (g: Grant, target: McpTarget): boolean => g.tools === undefined || ('tool' in target && g.tools.includes(toolName(target)))
/** The same without `has(mcp.tool)`: `(!has(g.tools) || mcp.tool.name in g.tools)`, which fails on a prompt. */
const UNGUARDED_RULE = (g: Grant, target: McpTarget): boolean => g.tools === undefined || g.tools.includes(toolName(target))

/**
 * What the vault route decides for an MCP message on `POST /mcp`: its HTTP rule, the one of every route with a
 * credential; then its `mcpAuthorization` rule, `jwt.grants.exists(g, g.host == host && <tool rule>)`. `exists`
 * as agentgateway 1.6.0 runs it (measured in infra-k8s #295): the grants in the JWT's order, stopping at the first
 * that holds or at the first error, and an error refuses. The gateway filters `tools/list` and `prompts/list`
 * with the same rule.
 */
function vaultAllows(grants: readonly Grant[], host: string, target: McpTarget, rule = TOOL_RULE): boolean {
  if (!allowed(grants, host, 'POST', '/mcp')) return false
  try {
    return grants.some((g) => g.host === host && rule(g, target))
  } catch {
    return false
  }
}

describe('profiles', () => {
  it('anthropic opens the whole API host', () => {
    assert.deepEqual(compileProfile('anthropic'), [{ host: 'api.anthropic.com' }])
  })

  it('chatgpt opens codex and account paths on chatgpt.com, never the conversations', () => {
    const grants = compileProfile('chatgpt')
    const cases: [string, string, string, boolean][] = [
      ['chatgpt.com', 'POST', '/backend-api/codex/responses', true],
      ['chatgpt.com', 'GET', '/backend-api/codex/models?client_version=0.159.3', true],
      ['chatgpt.com', 'GET', '/backend-api/wham/accounts/check', true],
      ['chatgpt.com', 'GET', '/backend-api/codex', true],
      ['chatgpt.com', 'GET', '/backend-api/conversations?offset=0', false],
      ['chatgpt.com', 'GET', '/backend-api/codexx/responses', false],
      ['chatgpt.com', 'GET', '/backend-api/me', false],
      ['chatgpt.com', 'GET', '/', false],
      ['auth.openai.com', 'POST', '/oauth/token', false],
      ['api.openai.com', 'POST', '/v1/responses', false],
    ]
    for (const [host, method, path, expected] of cases) assert.equal(allowed(grants, host, method, path), expected, `${method} ${host}${path}`)
  })

  it('C93 xiaomi opens inference on the Token Plan\'s European host, a POST on one path; neither the plan\'s consumption nor another region', () => {
    const grants = compileProfile('xiaomi')
    const host = 'token-plan-ams.xiaomimimo.com'
    assert.deepEqual(grants, [{ host, path: '^/v1/chat/completions$', methods: ['POST'] }])
    const cases: [string, string, string, boolean][] = [
      [host, 'POST', '/v1/chat/completions', true],
      [host, 'GET', '/v1/chat/completions', false],
      [host, 'POST', '/v1/chat/completions?x=1', false],
      [host, 'POST', '/v1/chat/completions/x', false],
      [host, 'GET', '/v1/platform/token_plan', false],
      [host, 'GET', '/v1/models', false],
      [host, 'POST', '/v1/audio/speech', false],
      ['token-plan-cn.xiaomimimo.com', 'POST', '/v1/chat/completions', false],
      ['token-plan-sgp.xiaomimimo.com', 'POST', '/v1/chat/completions', false],
      ['api.xiaomimimo.com', 'POST', '/v1/chat/completions', false],
      ['api.z.ai', 'POST', '/api/coding/paas/v4/chat/completions', false],
    ]
    for (const [h, method, path, expected] of cases) assert.equal(allowed(grants, h, method, path), expected, `${method} ${h}${path}`)
    assert.equal(allowedOnline(grants, 'POST', '/v1/chat/completions'), false, 'no grant on the Internet')
    // A pool may declare it, beside z.ai: opencode's.
    assert.deepEqual(baseProfiles('zai,xiaomi'), { profiles: ['zai', 'xiaomi'], refused: null })
  })

  it('zai opens the whole z.ai API host, and nothing of Anthropic', () => {
    const grants = compileProfile('zai')
    assert.deepEqual(grants, [{ host: 'api.z.ai' }])
    assert.equal(allowed(grants, 'api.z.ai', 'POST', '/api/paas/v4/chat/completions'), true)
    assert.equal(allowed(grants, 'api.z.ai', 'POST', '/api/anthropic/v1/messages'), true)
    assert.equal(allowed(grants, 'api.anthropic.com', 'POST', '/v1/messages'), false)
  })

  it('internet opens every host without a route of its own, and none of those with a credential', () => {
    const grants = compileProfile('internet')
    assert.deepEqual(grants, [{ host: '*' }])
    assert.equal(allowedOnline(grants, 'GET', '/'), true)
    assert.equal(allowedOnline(grants, 'POST', '/v1/anything?x=1'), true)
    for (const [host, path] of [['api.anthropic.com', '/v1/models'], ['api.z.ai', '/api/paas/v4/models'], ['chatgpt.com', '/backend-api/codex/models'], ['api.github.com', '/repos/octo/app'], ['github.com', '/octo/app.git/info/refs?service=git-upload-pack']] as const) {
      assert.equal(allowed(grants, host, 'GET', path), false, host)
    }
    // Without it, the hosts with no route of their own stay closed, whatever else is granted.
    assert.equal(allowedOnline(compileProfiles(['anthropic', 'zai', 'chatgpt', 'github:octo/app:write']), 'GET', '/'), false)
  })

  it('internet reads GitHub as the public does, through its public routes: never a write, a push or GraphQL', () => {
    const cases: [string[], string, string, string, boolean][] = [
      [['internet'], 'api.github.com', 'GET', '/repos/octo/other', true],
      [['internet'], 'api.github.com', 'HEAD', '/repos/octo/other/contents/README.md?ref=main', true],
      [['internet'], 'api.github.com', 'GET', '/search/code?q=repo:octo/other+x', true],
      [['internet'], 'github.com', 'GET', '/octo/other.git/info/refs?service=git-upload-pack', true],
      [['internet'], 'github.com', 'POST', '/octo/other.git/git-upload-pack', true],
      [['internet'], 'github.com', 'GET', '/octo/other.git/info/refs?service=git-receive-pack', false],
      [['internet'], 'github.com', 'POST', '/octo/other.git/git-receive-pack', false],
      [['internet'], 'api.github.com', 'POST', '/repos/octo/other/issues', false],
      [['internet'], 'api.github.com', 'PATCH', '/repos/octo/other', false],
      [['internet'], 'api.github.com', 'DELETE', '/repos/octo/other/git/refs/heads/main', false],
      [['internet'], 'api.github.com', 'POST', '/graphql', false],
      // A repository granted read: its writes stay closed, the Internet adds none.
      [['internet', 'github:octo/app:read'], 'api.github.com', 'PUT', '/repos/octo/app/contents/a.txt', false],
      [['internet', 'github:octo/app:read'], 'github.com', 'GET', '/octo/app.git/info/refs?service=git-receive-pack', false],
      [['internet', 'github:octo/app:write'], 'github.com', 'POST', '/octo/app.git/git-receive-pack', true],
      // Without the Internet, only what is granted.
      [['github:octo/app:read'], 'api.github.com', 'GET', '/repos/octo/other', false],
      [['anthropic'], 'github.com', 'GET', '/octo/other.git/info/refs?service=git-upload-pack', false],
    ]
    for (const [profiles, host, method, path, expected] of cases) {
      assert.equal(allowedOnGitHub(compileProfiles(profiles), host, method, path), expected, `${profiles.join(',')}: ${method} ${host}${path}`)
    }
  })

  it('C67 review opens a repository as the reviewer: every REST method, clone and fetch, never a push; read and write act as the contributor', () => {
    assert.deepEqual(compileProfile('github:octo/app:review'), [
      { host: 'api.github.com', path: '^/repos/octo/app(/[^?]*)?(\\?.*)?$', identity: 'reviewer' },
      { host: 'github.com', path: '^/octo/app(\\.git)?/(info/refs\\?service=git-upload-pack|git-upload-pack)$', identity: 'reviewer' },
    ])
    for (const level of ['read', 'write']) assert.ok(compileProfile(`github:octo/app:${level}`).filter((g) => g.host.endsWith('github.com')).every((g) => g.identity === 'contributor'), level)
    const cases: [string[], string, string, string, string][] = [
      [['github:octo/app:review'], 'api.github.com', 'GET', '/repos/octo/app/pulls/7', 'reviewer'],
      [['github:octo/app:review'], 'api.github.com', 'POST', '/repos/octo/app/pulls/7/reviews', 'reviewer'],
      [['github:octo/app:review'], 'api.github.com', 'POST', '/repos/octo/app/issues/7/comments', 'reviewer'],
      [['github:octo/app:review'], 'github.com', 'POST', '/octo/app.git/git-upload-pack', 'reviewer'],
      [['github:octo/app:review'], 'github.com', 'GET', '/octo/app.git/info/refs?service=git-receive-pack', 'refused'],
      [['github:octo/app:review'], 'api.github.com', 'GET', '/repos/octo/other', 'refused'],
      [['github:octo/app:review'], 'api.github.com', 'POST', '/graphql', 'refused'],
      [['github:octo/app:write'], 'api.github.com', 'POST', '/repos/octo/app/pulls', 'contributor'],
      [['github:octo/app:read'], 'api.github.com', 'GET', '/repos/octo/app', 'contributor'],
      // Both on one repository: the contributor wins, review adds nothing to write.
      [['github:octo/app:write', 'github:octo/app:review'], 'api.github.com', 'POST', '/repos/octo/app/pulls/7/reviews', 'contributor'],
      [['github:octo/app:review', 'github:octo/app:write'], 'github.com', 'POST', '/octo/app.git/git-receive-pack', 'contributor'],
      // Read and review: the reads as the contributor, the review as the reviewer.
      [['github:octo/app:read', 'github:octo/app:review'], 'api.github.com', 'GET', '/repos/octo/app', 'contributor'],
      [['github:octo/app:read', 'github:octo/app:review'], 'api.github.com', 'POST', '/repos/octo/app/pulls/7/reviews', 'reviewer'],
      // Write on one repository, review on another: each its own.
      [['github:octo/app:write', 'github:octo/infra:review'], 'api.github.com', 'POST', '/repos/octo/app/pulls', 'contributor'],
      [['github:octo/app:write', 'github:octo/infra:review'], 'api.github.com', 'POST', '/repos/octo/infra/pulls/3/reviews', 'reviewer'],
      [['github:octo/app:write', 'github:octo/infra:review', 'internet'], 'api.github.com', 'GET', '/repos/octo/other', 'public'],
    ]
    for (const [profiles, host, method, path, expected] of cases) {
      assert.equal(identityOnGitHub(compileProfiles(profiles), host, method, path), expected, `${profiles.join(',')}: ${method} ${host}${path}`)
    }
  })

  it('composes write on one repo and read on another of the same host, without mixing them', () => {
    const grants = compileProfiles(['anthropic', 'github:octo/app:write', 'github:octo/docs.site:read'])
    const cases: [string, string, string, boolean][] = [
      ['api.github.com', 'GET', '/repos/octo/app', true],
      ['api.github.com', 'PUT', '/repos/octo/app/contents/a.txt', true],
      ['api.github.com', 'GET', '/repos/octo/docs.site/contents/README.md?ref=main', true],
      ['api.github.com', 'PUT', '/repos/octo/docs.site/contents/a.txt', false],
      ['api.github.com', 'GET', '/repos/octo/docsXsite', false],
      ['api.github.com', 'GET', '/repos/octo/app2', false],
      ['api.github.com', 'GET', '/repos/octo/other', false],
      ['api.github.com', 'POST', '/graphql', false],
      ['github.com', 'GET', '/octo/docs.site.git/info/refs?service=git-upload-pack', true],
      ['github.com', 'POST', '/octo/docs.site.git/git-upload-pack', true],
      ['github.com', 'GET', '/octo/docs.site.git/info/refs?service=git-receive-pack', false],
      ['github.com', 'POST', '/octo/docs.site.git/git-receive-pack', false],
      ['github.com', 'GET', '/octo/app.git/info/refs?service=git-receive-pack', true],
      ['github.com', 'POST', '/octo/app.git/git-receive-pack', true],
      ['api.anthropic.com', 'POST', '/v1/messages', true],
      ['api.openai.com', 'POST', '/v1/responses', false],
      ['api.z.ai', 'POST', '/api/paas/v4/chat/completions', false],
    ]
    for (const [host, method, path, expected] of cases) assert.equal(allowed(grants, host, method, path), expected, `${method} ${host}${path}`)
  })

  it('C71 antigravity opens Cloud Code’s internal API and the account’s user info, nothing else of Google; it is a base profile', () => {
    const grants = compileProfile('antigravity')
    assert.equal(ANTIGRAVITY_HOST, 'daily-cloudcode-pa.googleapis.com')
    const cases: [string, string, string, boolean][] = [
      // What agy 1.5.13 sent, measured against a stand-in for Google.
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:streamGenerateContent?alt=sse', true],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:loadCodeAssist', true],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:fetchAvailableModels', true],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:retrieveUserQuotaSummary', true],
      ['www.googleapis.com', 'GET', '/oauth2/v2/userinfo', true],
      // Neighbours on the same hosts.
      [ANTIGRAVITY_HOST, 'POST', '/v1internal', false],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:', false],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:loadCodeAssist/x', false],
      [ANTIGRAVITY_HOST, 'GET', '/v1/projects', false],
      [ANTIGRAVITY_HOST, 'GET', '/', false],
      ['www.googleapis.com', 'POST', '/oauth2/v2/userinfo', false],
      ['www.googleapis.com', 'GET', '/oauth2/v2/userinfo?alt=json', false],
      ['www.googleapis.com', 'GET', '/oauth2/v3/tokeninfo', false],
      ['www.googleapis.com', 'GET', '/drive/v3/files', false],
      // The token endpoint, telemetry, Cloud Code's other endpoint and the Gemini API: no grant.
      ['oauth2.googleapis.com', 'POST', '/token', false],
      ['play.googleapis.com', 'POST', '/log', false],
      ['cloudcode-pa.googleapis.com', 'POST', '/v1internal:loadCodeAssist', false],
      ['generativelanguage.googleapis.com', 'POST', '/v1beta/models/gemini:generateContent', false],
    ]
    for (const [host, method, path, expected] of cases) assert.equal(allowed(grants, host, method, path), expected, `${method} ${host}${path}`)
    assert.equal(allowedOnline(grants, 'POST', '/token'), false, 'no grant on the Internet')
    assert.equal(BASE_PROFILES.has('antigravity'), true)
    assert.deepEqual(baseProfiles('antigravity'), { profiles: ['antigravity'], refused: null })
    assert.equal(grants.every((g) => g.tools === undefined && g.identity === undefined && g.hostPattern === undefined), true)
  })

  it('C83 limits opens of Google three POSTs on Cloud Code, loadCodeAssist, the quota summary and the per-model quota, exactly; nothing else', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'grants-limits-'))
    writeFileSync(join(dir, 'key.pem'), generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }))
    const signer = new GrantSigner({ proxy: 'gateway.test:3000', keyFile: join(dir, 'key.pem'), keyId: 'test', issuer: 'agora', audience: 'agora-gateway' })
    const { token } = await signer.mint({ label: 'limits', ttlSeconds: 300, profiles: ['limits'], address: '10.244.0.9' })
    const grants = (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { grants: Grant[] }).grants
    const google = grants.filter((g) => g.host.endsWith('.googleapis.com'))
    assert.deepEqual(google, [
      { host: ANTIGRAVITY_HOST, path: '^/v1internal:loadCodeAssist$', methods: ['POST'] },
      { host: ANTIGRAVITY_HOST, path: '^/v1internal:retrieveUserQuotaSummary$', methods: ['POST'] },
      { host: ANTIGRAVITY_HOST, path: '^/v1internal:retrieveUserQuota$', methods: ['POST'] },
    ])
    const cases: [string, string, string, boolean][] = [
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:retrieveUserQuotaSummary', true],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:loadCodeAssist', true],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:retrieveUserQuota', true],
      // The same paths with another method, a query or a suffix; agy's other calls; inference.
      [ANTIGRAVITY_HOST, 'GET', '/v1internal:retrieveUserQuotaSummary', false],
      [ANTIGRAVITY_HOST, 'PUT', '/v1internal:loadCodeAssist', false],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:retrieveUserQuotaSummary?alt=json', false],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:retrieveUserQuotaSummaryX', false],
      [ANTIGRAVITY_HOST, 'GET', '/v1internal:retrieveUserQuota', false],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:retrieveUserQuota?alt=json', false],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:retrieveUserQuota/x', false],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:retrieveUser', false],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:retrieveUserQuotas', false],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:fetchAvailableModels', false],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:onboardUser', false],
      [ANTIGRAVITY_HOST, 'POST', '/v1internal:streamGenerateContent?alt=sse', false],
      // Google's other hosts.
      ['cloudcode-pa.googleapis.com', 'POST', '/v1internal:retrieveUserQuotaSummary', false],
      ['cloudcode-pa.googleapis.com', 'POST', '/v1internal:retrieveUserQuota', false],
      ['www.googleapis.com', 'GET', '/oauth2/v2/userinfo', false],
      ['oauth2.googleapis.com', 'POST', '/token', false],
    ]
    for (const [host, method, path, expected] of cases) assert.equal(allowed(grants, host, method, path), expected, `${method} ${host}${path}`)
    assert.equal(grants.filter((g) => g.methods?.includes('POST')).every((g) => g.host === ANTIGRAVITY_HOST), true, 'no other POST')
    assert.equal(allowedOnline(grants, 'POST', '/v1internal:loadCodeAssist'), false, 'no grant on the Internet')
  })

  it('C55 previews opens the hosts pr-<n>-<app>.preview.bretagne.dev and nothing else; it is not a base profile', () => {
    const grants = compileProfile('previews')
    const cases: [string, boolean][] = [
      ['pr-42-rss.preview.bretagne.dev', true],
      ['pr-7-preview-demo.preview.bretagne.dev', true],
      ['pr-1234-a.preview.bretagne.dev', true],
      // Neighbours: another label shape, a second label, another zone, a suffix, a lookalike.
      ['preview.bretagne.dev', false],
      ['x.preview.bretagne.dev', false],
      ['pr-42.preview.bretagne.dev', false],
      ['pr-0-rss.preview.bretagne.dev', false],
      ['pr-42-rss-.preview.bretagne.dev', false],
      ['pr-42-RSS.preview.bretagne.dev', false],
      ['a.b.preview.bretagne.dev', false],
      ['pr-42-rss.x.preview.bretagne.dev', false],
      ['x.pr-42-rss.preview.bretagne.dev', false],
      ['x.bretagne.dev', false],
      ['vault.bretagne.dev', false],
      ['preview.bretagne.dev.evil.com', false],
      ['pr-42-rss.preview.bretagne.dev.evil.com', false],
      ['pr-42-rss.preview-bretagne.dev', false],
      ['pr-42-rss.preview.bretagne.dev:8443', false],
    ]
    for (const [host, expected] of cases) {
      assert.equal(allowedOnPreviews(grants, host, 'GET', '/'), expected, host)
      // Every method and path of a covered host.
      if (expected) for (const method of ['POST', 'PUT', 'DELETE']) assert.equal(allowedOnPreviews(grants, host, method, '/api/items?x=1'), true, `${method} ${host}`)
      // No other route's rule covers it: its `host` is the wildcard, which no request's host equals.
      assert.equal(allowed(grants, host, 'GET', '/'), false, host)
    }
    assert.equal(allowedOnline(grants, 'GET', '/'), false)
    assert.equal(BASE_PROFILES.has('previews'), false)
    assert.deepEqual(baseProfiles('anthropic,previews'), { profiles: [], refused: 'previews' })
    // Nothing else opens a preview: the Internet's grant has no pattern.
    assert.equal(allowedOnPreviews(compileProfiles(['anthropic', 'internet', 'github:octo/app:write']), 'pr-42-rss.preview.bretagne.dev', 'GET', '/'), false)
    for (const profile of ['preview', 'previews:read', 'previews:pr-42-rss']) assert.throws(() => compileProfile(profile), /unknown profile/, profile)
  })

  it('C86 limits opens of Xiaomi MiMo one GET on the Token Plan\'s credits, exactly; nothing else on its host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'grants-xiaomi-'))
    writeFileSync(join(dir, 'key.pem'), generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }))
    const signer = new GrantSigner({ proxy: 'gateway.test:3000', keyFile: join(dir, 'key.pem'), keyId: 'test', issuer: 'agora', audience: 'agora-gateway' })
    const { token } = await signer.mint({ label: 'limits', ttlSeconds: 300, profiles: ['limits'], address: '10.244.0.9' })
    const grants = (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { grants: Grant[] }).grants
    const host = 'token-plan-ams.xiaomimimo.com'
    assert.deepEqual(grants.filter((g) => g.host.endsWith('xiaomimimo.com')), [{ host, path: '^/v1/platform/token_plan$', methods: ['GET'] }])
    const cases: [string, string, string, boolean][] = [
      [host, 'GET', '/v1/platform/token_plan', true],
      // The same path with another method, a query or a suffix; inference and the other platform paths.
      [host, 'POST', '/v1/platform/token_plan', false],
      [host, 'DELETE', '/v1/platform/token_plan', false],
      [host, 'GET', '/v1/platform/token_plan?x=1', false],
      [host, 'GET', '/v1/platform/token_plan/usage', false],
      [host, 'GET', '/v1/platform/token_planX', false],
      [host, 'GET', '/v1/models', false],
      [host, 'POST', '/v1/chat/completions', false],
      [host, 'POST', '/anthropic/v1/messages', false],
      // Xiaomi's other regions and hosts.
      ['token-plan-cn.xiaomimimo.com', 'GET', '/v1/platform/token_plan', false],
      ['token-plan-sgp.xiaomimimo.com', 'GET', '/v1/platform/token_plan', false],
      ['api.xiaomimimo.com', 'GET', '/v1/platform/token_plan', false],
      ['platform.xiaomimimo.com', 'GET', '/api/v1/balance', false],
    ]
    for (const [h, method, path, expected] of cases) assert.equal(allowed(grants, h, method, path), expected, `${method} ${h}${path}`)
    assert.equal(allowedOnline(grants, 'GET', '/v1/platform/token_plan'), false, 'no grant on the Internet')
    // Never an execution's: the base profile `xiaomi` does not open it, and `limits` is none.
    assert.equal(allowed(compileProfile('xiaomi'), host, 'GET', '/v1/platform/token_plan'), false)
    assert.throws(() => compileProfile('limits'), ProfileRefused)
  })

  it('C41 vault:read and vault:write open the vault’s MCP endpoint on vault.bretagne.dev and nothing else; neither is a base profile', () => {
    for (const profile of ['vault:read', 'vault:write']) {
      const grants = compileProfile(profile)
      assert.deepEqual(new Set(grants.map((g) => g.host)), new Set(['vault.bretagne.dev']), profile)
      const cases: [string, string, string, boolean][] = [
        ['vault.bretagne.dev', 'POST', '/mcp', true],
        ['vault.bretagne.dev', 'GET', '/mcp', true],
        ['vault.bretagne.dev', 'DELETE', '/mcp', true],
        ['vault.bretagne.dev', 'PUT', '/mcp', false],
        ['vault.bretagne.dev', 'POST', '/mcp?x=1', false],
        ['vault.bretagne.dev', 'POST', '/mcp/other', false],
        ['vault.bretagne.dev', 'POST', '/sse', false],
        ['vault.bretagne.dev', 'GET', '/.well-known/oauth-protected-resource', false],
        ['vault.bretagne.dev', 'GET', '/health', false],
        ['id.bretagne.dev', 'POST', '/api/oidc/token', false],
        ['api.anthropic.com', 'POST', '/v1/messages', false],
        ['api.github.com', 'GET', '/repos/octo/app', false],
      ]
      for (const [host, method, path, expected] of cases) assert.equal(allowed(grants, host, method, path), expected, `${profile}: ${method} ${host}${path}`)
      // Never the Internet's: no grant on `*`.
      assert.equal(allowedOnline(grants, 'POST', '/mcp'), false, profile)
      assert.equal(BASE_PROFILES.has(profile), false, profile)
      assert.deepEqual(baseProfiles(`anthropic,${profile}`), { profiles: [], refused: profile })
    }
    // The Internet opens nothing of the vault: the route compares hosts.
    assert.equal(vaultAllows(compileProfiles(['internet']), 'vault.bretagne.dev', { tool: 'read_note' }), false)
    for (const profile of ['vault', 'vault:admin', 'vault:read:write', 'vault:']) assert.throws(() => compileProfile(profile), /unknown profile/, profile)
  })

  it('C63 agora:read opens Agora’s MCP endpoint on mcp.agora.internal and nothing else; not a base profile', () => {
    const grants = compileProfile('agora:read')
    assert.deepEqual(new Set(grants.map((g) => g.host)), new Set([AGORA_MCP_HOST]))
    const cases: [string, string, string, boolean][] = [
      [AGORA_MCP_HOST, 'POST', '/mcp', true],
      [AGORA_MCP_HOST, 'GET', '/mcp', true],
      [AGORA_MCP_HOST, 'DELETE', '/mcp', true],
      [AGORA_MCP_HOST, 'PUT', '/mcp', false],
      [AGORA_MCP_HOST, 'POST', '/mcp?x=1', false],
      [AGORA_MCP_HOST, 'POST', '/mcp/other', false],
      [AGORA_MCP_HOST, 'GET', '/api/workstreams', false],
      ['agora.bretagne.dev', 'POST', '/mcp', false],
      [KUBERNETES_HOST, 'GET', '/api', false],
    ]
    for (const [host, method, path, expected] of cases) assert.equal(allowed(grants, host, method, path), expected, `${method} ${host}${path}`)
    // Never the Internet's: no grant on `*`; and the Internet's grant opens nothing of it.
    assert.equal(allowedOnline(grants, 'POST', '/mcp'), false)
    assert.equal(allowed(compileProfiles(['internet']), AGORA_MCP_HOST, 'POST', '/mcp'), false)
    assert.equal(BASE_PROFILES.has('agora:read'), false)
    assert.deepEqual(baseProfiles('anthropic,agora:read'), { profiles: [], refused: 'agora:read' })
    for (const profile of ['agora', 'agora:write', 'agora:read:all', 'agora:']) assert.throws(() => compileProfile(profile), /unknown profile/, profile)
  })

  it('C64 agora:delegate and agora:submit open what agora:read opens, and nothing else; neither a base profile', () => {
    for (const profile of ['agora:delegate', 'agora:submit']) {
      assert.deepEqual(compileProfile(profile), compileProfile('agora:read'), profile)
      assert.equal(BASE_PROFILES.has(profile), false, profile)
    }
  })

  it('C42 a vault:read grant covers a call of a read tool, never of a write tool; vault:write covers both', () => {
    const read = compileProfile('vault:read')
    const write = compileProfile('vault:write')
    const host = 'vault.bretagne.dev'
    for (const tool of VAULT_READ_TOOLS) {
      assert.equal(vaultAllows(read, host, { tool }), true, `read: ${tool}`)
      assert.equal(vaultAllows(write, host, { tool }), true, `write: ${tool}`)
    }
    for (const tool of VAULT_WRITE_TOOLS) {
      assert.equal(vaultAllows(read, host, { tool }), false, `read: ${tool}`)
      assert.equal(vaultAllows(write, host, { tool }), true, `write: ${tool}`)
    }
    // The prompt clip-to-vault, which leads to clip_url: write only.
    assert.equal(vaultAllows(read, host, { prompt: 'clip-to-vault' }), false)
    assert.equal(vaultAllows(write, host, { prompt: 'clip-to-vault' }), true)
    // Read and write together: write, as with GitHub.
    assert.equal(vaultAllows(compileProfiles(['vault:read', 'vault:write']), host, { tool: 'delete_note' }), true)
    // A tool the server would add: closed to read, open to write, which is the whole server.
    assert.equal(vaultAllows(read, host, { tool: 'run_command' }), false)
    assert.equal(vaultAllows(write, host, { tool: 'run_command' }), true)
    // Another host: nothing.
    assert.equal(vaultAllows(write, 'vault.example', { tool: 'read_note' }), false)
    // tools/list, filtered by the same rule.
    const listed = [...VAULT_READ_TOOLS, ...VAULT_WRITE_TOOLS]
    assert.deepEqual(listed.filter((tool) => vaultAllows(read, host, { tool })), [...VAULT_READ_TOOLS])
    assert.deepEqual(listed.filter((tool) => vaultAllows(write, host, { tool })), listed)
    // The two lists are the server's twelve tools, each in one list; no other profile names a tool.
    assert.equal(new Set(listed).size, 12)
    assert.ok(compileProfiles(['anthropic', 'zai', 'chatgpt', 'internet', 'github:octo/app:write']).every((g) => g.tools === undefined))
  })

  it('C46 vault:read and vault:write in one token, in either order: the prompt, a write tool and a read tool let through', () => {
    const host = 'vault.bretagne.dev'
    for (const order of [['vault:read', 'vault:write'], ['vault:write', 'vault:read']]) {
      const grants = compileProfiles(order)
      for (const target of [{ prompt: 'clip-to-vault' }, { tool: 'clip_url' }, { tool: 'delete_note' }, { tool: 'read_note' }]) {
        assert.equal(vaultAllows(grants, host, target), true, `${order.join(',')}: ${JSON.stringify(target)}`)
      }
      // Read alone still refuses the prompt and the write tools.
      assert.equal(vaultAllows(compileProfiles([order.find((p) => p === 'vault:read')!]), host, { prompt: 'clip-to-vault' }), false)
    }
    // Control: without has(mcp.tool), the read grant first fails on the prompt and refuses it, as measured on the
    // gateway; the write grant first lets it through. The replay tells the two rules apart.
    assert.equal(vaultAllows(compileProfiles(['vault:read', 'vault:write']), host, { prompt: 'clip-to-vault' }, UNGUARDED_RULE), false)
    assert.equal(vaultAllows(compileProfiles(['vault:write', 'vault:read']), host, { prompt: 'clip-to-vault' }, UNGUARDED_RULE), true)
  })

  it('opens the vault’s MCP server for session/new once, with no secret, and none without a vault profile', () => {
    const vault = { type: 'http', name: 'vault', url: 'https://vault.bretagne.dev/mcp', headers: [] }
    assert.deepEqual(mcpServers(['anthropic', 'vault:read']), [vault])
    assert.deepEqual(mcpServers(['vault:write']), [vault])
    assert.deepEqual(mcpServers(['vault:read', 'vault:write']), [vault])
    assert.deepEqual(mcpServers(['anthropic', 'internet', 'github:octo/app:read']), [])
    assert.deepEqual(mcpServers([]), [])
  })

  it('C49 kubernetes:read opens GET and HEAD on the API of kubernetes.agora.internal, nothing else; it is not a base profile', () => {
    const grants = compileProfile('kubernetes:read')
    assert.equal(KUBERNETES_HOST, 'kubernetes.agora.internal')
    assert.deepEqual(new Set(grants.map((g) => g.host)), new Set([KUBERNETES_HOST]))
    const h = KUBERNETES_HOST
    const cases: [string, string, string, boolean][] = [
      [h, 'GET', '/api', true],
      [h, 'GET', '/apis', true],
      [h, 'GET', '/version?timeout=32s', true],
      [h, 'GET', '/openapi/v3', true],
      [h, 'GET', '/api/v1/namespaces/agora/pods?limit=500', true],
      [h, 'HEAD', '/api/v1/nodes', true],
      // A watch is a GET.
      [h, 'GET', '/api/v1/namespaces/agora/pods?watch=true&resourceVersion=12', true],
      [h, 'GET', '/apis/apps/v1/namespaces/agora/deployments/server', true],
      [h, 'POST', '/api/v1/namespaces/agora/pods', false],
      [h, 'PUT', '/api/v1/namespaces/agora/configmaps/c', false],
      [h, 'PATCH', '/apis/apps/v1/namespaces/agora/deployments/server', false],
      [h, 'DELETE', '/api/v1/namespaces/agora/pods/p', false],
      [h, 'POST', '/api/v1/namespaces/agora/pods/p/exec?command=sh', false],
      [h, 'POST', '/api/v1/namespaces/agora/serviceaccounts/default/token', false],
      [h, 'OPTIONS', '/api', false],
      // The API's paths only: not the server's health or logs, nor the root.
      [h, 'GET', '/', false],
      [h, 'GET', '/healthz', false],
      [h, 'GET', '/logs/kube-apiserver.log', false],
      [h, 'GET', '/apiz', false],
      ['kubernetes.default.svc', 'GET', '/api', false],
      ['api.github.com', 'GET', '/repos/octo/app', false],
    ]
    for (const [host, method, path, expected] of cases) assert.equal(allowed(grants, host, method, path), expected, `${method} ${host}${path}`)
    assert.equal(allowedOnline(grants, 'GET', '/api'), false)
    // Not a base profile: a pool declaring it gets no warm token.
    assert.equal(BASE_PROFILES.has('kubernetes:read'), false)
    assert.deepEqual(baseProfiles('anthropic,kubernetes:read'), { profiles: [], refused: 'kubernetes:read' })
    // The Internet never opens it: the route compares hosts.
    assert.equal(allowed(compileProfile('internet'), h, 'GET', '/api'), false)
    for (const profile of ['kubernetes', 'kubernetes:write', 'kubernetes:admin', 'kubernetes:read:all']) assert.throws(() => compileProfile(profile), /unknown profile/, profile)
  })

  it('refuses what it does not know, and names that could escape the pattern', () => {
    for (const profile of ['github:octo/app:admin', 'github:octo/app:reviewer', 'github:octo:read', 'github:octo/..:read', 'github:octo/a b:read', 'openai', '']) {
      assert.throws(() => compileProfile(profile), /unknown profile|invalid repo/, profile)
    }
    assert.throws(() => compileProfiles([]), /no profile/)
  })
})

describe('GrantSigner', () => {
  it('signs a short EdDSA JWT the gateway can verify with Agora’s public key', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const keyFile = join(mkdtempSync(join(tmpdir(), 'grants-')), 'key.pem')
    writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }))
    const signer = new GrantSigner({ proxy: 'gateway:3000', keyFile, keyId: 'k1', issuer: 'agora', audience: 'agora-gateway' })
    const credentials = await signer.mint({ label: 'agora sbx-0123456789', ttlSeconds: 600, profiles: ['anthropic'], address: '10.244.0.228' })
    assert.equal(credentials.proxy, 'gateway:3000')
    const [header, payload, signature] = credentials.token.split('.') as [string, string, string]
    assert.ok(verify(null, Buffer.from(`${header}.${payload}`), createPublicKey(publicKey.export({ format: 'pem', type: 'spki' })), Buffer.from(signature, 'base64url')))
    assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'EdDSA', typ: 'JWT', kid: 'k1' })
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Record<string, unknown>
    assert.equal(claims.iss, 'agora')
    assert.equal(claims.aud, 'agora-gateway')
    assert.equal(claims.sub, 'agora sbx-0123456789')
    assert.deepEqual(claims.grants, [{ host: 'api.anthropic.com' }])
    // Bound to the Pod's address: the gateway takes the token from there only.
    assert.equal(claims.ip, '10.244.0.228')
    assert.equal((claims.exp as number) - (claims.iat as number), 600)
    assert.equal(credentials.expiresAt, new Date((claims.exp as number) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'))
    // No profile: a token with no grant, which withdraws the one before it.
    const none = await signer.mint({ label: 'x', ttlSeconds: 600, profiles: [], address: '10.244.0.228' })
    assert.deepEqual(JSON.parse(Buffer.from(none.token.split('.')[1]!, 'base64url').toString()).grants, [])
    await assert.rejects(signer.mint({ label: 'x', ttlSeconds: 10, profiles: ['anthropic'], address: '10.244.0.228' }), /out of bounds/)
    // No token without the address it is bound to.
    for (const address of ['', 'claude-code-0345a542ca56-9frmh', '10.244.0']) {
      await assert.rejects(signer.mint({ label: 'x', ttlSeconds: 600, profiles: ['anthropic'], address }), /invalid address/, address)
    }
  })

  it('reads the offered profiles, and what they let a Create or a Scope name', () => {
    assert.deepEqual(offeredProfiles(' github:o/a:write, github:o/b:read,kubernetes:read,github:o/a:write,internet '), ['github:o/a:write', 'github:o/b:read', 'kubernetes:read', 'internet'])
    assert.deepEqual(offeredProfiles(undefined), [])
    assert.throws(() => offeredProfiles('github:o/a:admin'), /unknown profile/)
    const offered = ['github:o/a:write', 'github:o/b:read', 'kubernetes:read', 'internet']
    const cases: [string, boolean][] = [
      ['github:o/a:write', true],
      ['github:o/a:read', true],
      ['github:o/b:read', true],
      ['github:o/b:write', false],
      ['github:o/c:read', false],
      ['kubernetes:read', true],
      ['internet', true],
      ['anthropic', false],
    ]
    for (const [profile, expected] of cases) assert.equal(offers(offered, profile), expected, profile)
    const keyFile = join(mkdtempSync(join(tmpdir(), 'grants-')), 'key.pem')
    assert.throws(() => new GrantSigner({ proxy: 'g:1', keyFile, keyId: 'k', issuer: 'i', audience: 'a', offered: ['dropbox'] }), /unknown profile/)
    assert.deepEqual(new GrantSigner({ proxy: 'g:1', keyFile, keyId: 'k', issuer: 'i', audience: 'a', offered }).describe().offered, offered)
  })

  it('C79 a base profile is never offered: OFFERED_PROFILES and the signer refuse each, as an unknown profile; offers says false, even listed; the others offered as before', () => {
    assert.deepEqual([...BASE_PROFILES], ['anthropic', 'zai', 'xiaomi', 'chatgpt', 'antigravity'])
    const keyFile = join(mkdtempSync(join(tmpdir(), 'grants-')), 'key.pem')
    const signer = (offered: string[]) => new GrantSigner({ proxy: 'g:1', keyFile, keyId: 'k', issuer: 'i', audience: 'a', offered })
    // Positive control: the same offer without them is read, and offers what it lists.
    const others = offeredProfiles('github:o/a:write,internet,kubernetes:read')
    assert.deepEqual(others, ['github:o/a:write', 'internet', 'kubernetes:read'])
    assert.deepEqual(signer(others).describe().offered, others)
    for (const profile of others) assert.equal(offers(others, profile), true, profile)
    // An unknown profile stops the start; a base one, the same way.
    assert.throws(() => offeredProfiles('github:o/a:write,dropbox'), ProfileRefused)
    assert.throws(() => signer(['dropbox']), ProfileRefused)
    for (const profile of BASE_PROFILES) {
      // Known to the catalogue, which compiles it for a pool's tokens: refused here as a base profile alone.
      assert.ok(compileProfile(profile).length > 0, profile)
      for (const listed of [profile, `github:o/a:write,${profile},internet`, ` ${profile} `]) {
        assert.throws(() => offeredProfiles(listed), { name: 'Error', message: `base profile, a pool's alone, never offered: ${profile}` }, listed)
      }
      assert.throws(() => signer([profile]), ProfileRefused, profile)
      assert.throws(() => signer(['github:o/a:write', profile]), ProfileRefused, profile)
      // Never offered, whatever the list says: listed, beside others, or with nothing offered.
      for (const offered of [[profile], ['github:o/a:write', profile, 'internet'], [...BASE_PROFILES], []]) assert.equal(offers(offered, profile), false, `${offered.join(',')}: ${profile}`)
    }
  })

  it('C75 agora:read and previews, listed in the offer or not: never offered, always nameable; the other profiles as before', () => {
    assert.deepEqual(DEFAULT_PROFILES, ['agora:read', 'previews'])
    const keyFile = join(mkdtempSync(join(tmpdir(), 'grants-')), 'key.pem')
    const signer = (offered: string[]) => new GrantSigner({ proxy: 'g:1', keyFile, keyId: 'k', issuer: 'i', audience: 'a', offered })
    // As production's OFFERED_PROFILES lists them, and without them: the same offer.
    for (const offered of [offeredProfiles('github:o/a:write,previews,internet,agora:read'), offeredProfiles('github:o/a:write,internet')]) {
      assert.deepEqual(signer(offered).describe().offered, ['github:o/a:write', 'internet'], offered.join(','))
      for (const profile of DEFAULT_PROFILES) assert.equal(offers(offered, profile), true, profile)
      for (const profile of ['github:o/a:read', 'internet']) assert.equal(offers(offered, profile), true, profile)
      for (const profile of ['github:o/b:read', 'kubernetes:read', 'agora:delegate', 'vault:read', 'anthropic']) assert.equal(offers(offered, profile), false, profile)
    }
    // Listed alone, they leave nothing offered, and the list still restricts: it is not empty.
    assert.deepEqual(signer(['previews', 'agora:read']).describe().offered, [])
    assert.deepEqual(signer(['previews', 'agora:read']).offered, ['previews', 'agora:read'])
    // A Create's profiles: the defaults it does not name, after its own, each once.
    assert.deepEqual(withDefaults(['internet']), ['internet', 'agora:read', 'previews'])
    assert.deepEqual(withDefaults([]), ['agora:read', 'previews'])
    assert.deepEqual(withDefaults(['previews', 'github:o/a:read']), ['previews', 'github:o/a:read', 'agora:read'])
  })

  it('C68 a repository’s write offered lets a Create or a Scope name its review, and its review its read; never a write under a review', () => {
    const cases: [string[], string, boolean][] = [
      [['github:o/a:write'], 'github:o/a:review', true],
      [['github:o/a:review'], 'github:o/a:review', true],
      [['github:o/a:review'], 'github:o/a:read', true],
      [['github:o/a:review'], 'github:o/a:write', false],
      [['github:o/a:read'], 'github:o/a:review', false],
      [['github:o/b:write'], 'github:o/a:review', false],
      [['vault:write'], 'github:o/a:review', false],
    ]
    for (const [offered, profile, expected] of cases) assert.equal(offers(offered, profile), expected, `${offered.join(',')}: ${profile}`)
  })

  it('C47 vault:write offered lets a Create or a Scope name vault:read, as a repository’s write does; vault:read offered, never vault:write', () => {
    const cases: [string[], string, boolean][] = [
      [['vault:write'], 'vault:write', true],
      [['vault:write'], 'vault:read', true],
      [['vault:read'], 'vault:read', true],
      [['vault:read'], 'vault:write', false],
      [['github:o/a:write'], 'vault:read', false],
      [['anthropic'], 'vault:read', false],
    ]
    for (const [offered, profile, expected] of cases) assert.equal(offers(offered, profile), expected, `${offered.join(',')}: ${profile}`)
  })

  it('reads a pool\'s base profiles: services only, never a repository nor the Internet', () => {
    assert.deepEqual(baseProfiles('anthropic,zai,chatgpt'), { profiles: ['anthropic', 'zai', 'chatgpt'], refused: null })
    assert.deepEqual(baseProfiles('anthropic'), { profiles: ['anthropic'], refused: null })
    assert.deepEqual(baseProfiles(' anthropic , '), { profiles: ['anthropic'], refused: null })
    assert.deepEqual(baseProfiles(undefined), { profiles: [], refused: null })
    assert.deepEqual(baseProfiles('anthropic,github:o/r:read'), { profiles: [], refused: 'github:o/r:read' })
    assert.deepEqual(baseProfiles('anthropic,internet'), { profiles: [], refused: 'internet' })
  })
})
