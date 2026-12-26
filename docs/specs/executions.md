# Executions

Contract to implement — Agent Sandbox **v1.0.3**, **Kata** runtime.

**Agora requests a sandbox, talks ACP with it and sets its deadline.
Agent Sandbox allocates the resources and destroys them.**

The contract of an execution: the interface with Agent Sandbox, the image, what Agora does, and
the acceptance cases. How it fits together is explained in `architecture/executions.md`; why, in
the executions ADR.

## Ground rules

- Agora creates no sandbox and never deletes anything: Agent Sandbox allocates and destroys.
- The ACP adapter and the bridge's WebSocket server start in the pool, before any claim. Each
  assignment triggers its replenishment; a used sandbox is never returned to the pool.
- No persistent storage in a sandbox. Whatever the agent wants to keep, it pushes itself: code, a
  note. What Agora keeps is the anchor.

## Agent Sandbox

### The four operations

| Operation | Agora sends to Kubernetes | Agora gets back |
| --- | --- | --- |
| **Obtain** | POST of a `SandboxClaim`: pool via `spec.warmPoolRef.name`, deadline via `spec.lifecycle.shutdownTime`. | The claim's identity. Warm allocation or cold creation. |
| **Observe** | LIST / WATCH of the claims. | `Ready` / `Finished` conditions, `status.sandbox.name` and `status.sandbox.serviceFQDN`. |
| **Renew** | PATCH of `spec.lifecycle.shutdownTime`. | Accepted deadline, absolute, in UTC. |
| **Stop** | Nothing: Agora stops renewing. | Deletion by the infrastructure at the deadline. |

Claims use `spec.lifecycle.shutdownPolicy: DeleteForeground`.
Templates enable `service: true`; the WS port and path are defined with the pool.
After `Ready=True`, the backend reaches the Service and establishes ACP with the required
authorizations. **The claim precedes the WS connection; Ready alone does not prove that ACP is runnable.**

The UI shows startup, then availability or the error. On stop, Agora closes
access and stops renewing; the sandbox disappears at the deadline, without the user waiting.

The claim name comes from the execution: `sbx-` + the first 10 hexadecimal characters
of the SHA-256 of the execution id.

### A 10-minute lease, a 6-hour ceiling

| Parameter | Value |
| --- | --- |
| Lease duration | **10 minutes** |
| Renewal, while a turn runs or work the agent started still runs | **Every minute** |
| Ceiling | **6 hours** since the last prompt |

The sandbox lives as long as its agent is in a turn, or work it started still runs in the sandbox,
and never beyond the ceiling. How the deadline moves is in "The deadline" (On Agora's side). The
turn stays open until the final response to `session/prompt`. Renewal continues during a silent
tool or with the browser closed, and once the turn is over, while a process the agent started
since its first prompt still runs under its adapter (`GET /info`, "What still runs"). No turn has
a maximum duration of its own. The last prompt — a turn's start, or a message the agent took into
its running turn — is in the log, kept across restarts; nothing else pushes back the ceiling:
neither ACP events, nor reconnections, nor an approval waiting.

At the ceiling, the infrastructure triggers destruction with the Kubernetes template's
termination delay, with no additional ACP grace period.

**Between two turns:** once a turn has ended and nothing the agent started runs any more, grant
10 minutes without renewal. A new prompt restarts the lease if the sandbox is still usable.

### Edge cases

- **Retry:** keep the request's claim name and check its UID before any mutation.
- **Stop or expiry:** no late renewal may cancel them.
- **ACP disconnection:** recovery bounded by the granted deadline, without automatically resending the prompt.
- **Cleanup:** expiry does not prove immediate physical stop.
- **Warm or cold:** `warm` means taken from the pool, even if that Sandbox is still
  starting. `cold` only happens when the pool has nothing left.
- **Kata VM network:** the Cilium DNS proxy's responses do not reach it. No
  FQDN rules for sandboxes: plain DNS, and address ranges.
- **Kata VM clock:** the guest image runs chrony against Ubuntu's NTS servers
  (TCP 4460), which the network policy rejects in a loop. Sync disabled
  (`systemd.mask=chrony.service` in Kata's kernel parameters): time comes from
  kvm-clock, which follows the host.

## The image

### Startup, in the pool

1. Create the fixed workspace `/home/harness/work`, with the agent's instructions in it
   (`AGENTS.md`, below), and the native directory the image declares.
2. Trust the gateway's root beyond Node: `SSL_CERT_FILE` in the adapter's environment when the
   template does not set it, and, when the image carries certutil (the toolbelt), Chromium's NSS
   database `~/.pki/nssdb`, created and given the root. Nothing without the root or certutil.
3. Start the outbound proxy on loopback, closed until Agora attaches a token: a warm one, if the
   pool declares base profiles (`credentials.md`).
4. Launch the adapter through its *bin* entry, stdio over pipes, `HTTPS_PROXY` pointing at the
   outbound proxy.
5. Listen immediately after spawning the adapter; answer ready on `/healthz` while it runs.

All of this happens before the claim, with no user; the only token is the warm one, for the
pool's base profiles. The bridge sends no ACP.
Agora sends `initialize` on its first connection, with `fs` and `terminal` set to *no*,
`subagents` declared (`log.md`, "Native sub-agents") and `elicitation.form` (`log.md`, "Requests"), and keeps the answer. codex refuses a second `initialize`: Agora never resends it to the same instance.

### The bridge's routes

Port **8080**. Every route except `/healthz` requires Agora's token.

| Route | Role |
| --- | --- |
| `GET /healthz` | 200 while the adapter runs and the Pod is not ending, 503 otherwise. This is the Pod's readiness. |
| `GET /info` | Instance, Pod, workspace, start time, adapter state (alive, exit code, signal), ending, the way out (`outbound`), what still runs (`processes`). |
| `GET /acp` | WebSocket: the ACP relay. |
| `PUT /anchor` | Restores an anchor, before `initialize`. |
| `PUT /credentials` | Attaches the credential through which the adapter goes out (`credentials.md`). |

The token is signed by Agora with **Ed25519**, names the target sandbox and expires after
**60 seconds**. The bridge verifies it with Agora's public key and compares the name with
its own Pod's: the sandbox holds no secret. In addition, the NetworkPolicy
only admits ingress from Agora.

### What still runs

`GET /info` lists, in `processes`, the processes the agent's work runs in, oldest first: for each,
its `pid`, its `parent`, its name as the kernel gives it (`command`) and its start (`startedAt`, to
the hundredth of a second). The bridge decides nothing with them; Agora reads them between turns
("The deadline").

| Rule | Detail |
| --- | --- |
| Which | Every process descending from the adapter, read from `/proc`. Not the adapter itself, nor a zombie. |
| Orphans | A process whose parent ended comes to the Pod's first process. The bridge, when it is that process (PID 1, as in the image), also lists what came to it: its own descendants but the adapter. A bridge sharing its process with others, as the preview's, lists only what runs under its adapter. |
| Nowhere to read | Without `/proc`, the list is empty: nothing is known to run. |

### The relay

| Rule | Detail |
| --- | --- |
| A single client | The most recent connection wins; the old one is closed (4000). Every ACP connection numbers its requests from 0: two clients would steal each other's responses. |
| Instance | The WebSocket upgrade response carries `agora-bridge-instance`. No bridge-generated message is sent. |
| Both ways | One WebSocket text message per ACP line, without its newline; stdin receives that line followed by a newline. Contents are never parsed or rewritten. Binary or multiline messages are refused. |
| From the adapter | Read only while a connection is open, and await each send callback and an empty `bufferedAmount` before reading further. There is no ring, numbering or replay; `after` has no meaning here. |
| While Agora is away | Stop reading stdout. The pipe and its bounded stream buffer hold unread bytes; the adapter waits when they fill. The bridge retains only the partial line being assembled and the remainder of one pipe read. |
| To the adapter | Pause the WebSocket while stdin is full; resume on `drain`. A superseded socket can no longer write to stdin. |
| Maximum line | 16 MiB, measured in UTF-8 bytes without the newline. Exceeding it stops the adapter and makes the execution lost. |

If the adapter dies, the current connection closes with 1011 and `/healthz` switches to 503.
The bridge stays alive: `/info` gives the exit code, and the anchor leaves with the Pod.
At SIGTERM the connection closes with 1001, reason "Pod ending", before stopping the adapter.
A crash or network drop can lose lines already sent into the failed connection; unread lines
continue in order on the next connection. No delivery or replay guarantee applies to lines in flight.

### The end of the Pod and the anchor

At the deadline, Agent Sandbox deletes the claim, then its Sandbox and its Pod. The bridge
receives SIGTERM and has the template's termination delay, **30 seconds**, to:

1. close the relay and refuse any new connection;
2. stop the adapter: SIGTERM, then SIGKILL after 5 seconds;
3. read the harness's native files as a whole, stable across two reads 250 ms apart;
4. push them to Agora, three attempts at most;
5. exit.

Agora pulls nothing and does not watch for the Pod's death. With no native file (no
session opened), the bridge pushes an empty anchor.

The anchor keeps what the previous implementation measured: the harness's native files and
nothing else — no `.claude.json`, no authentication file, no global setting
(`harnesses/claude-code/src/driver.ts`, `docs/field-findings.md` §2.2 on `main`).

Each image declares its native directory (`BRIDGE_NATIVE_DIR`), and whether its adapter opens it
when it starts (`BRIDGE_RESTART_ON_ANCHOR`): the bridge has no list of harnesses.

| Harness | Native directory, saved as a whole | Opened at start | Resume |
| --- | --- | --- | --- |
| claude-code | `$HOME/.claude/projects/<workspace slug>/` | No | `session/resume` |
| opencode | `$HOME/.local/share/opencode/agora/`: its SQLite database (`OPENCODE_DB`) | Yes | `session/resume` |
| codex | `$HOME/.codex/sessions/`: its rollouts; `auth.json` stays outside | No | `session/resume` |
| antigravity | `$HOME/.gemini/antigravity-cli/conversations/`: one SQLite file per conversation; the token file stays outside | No | `session/resume` |
| mock (tests) | `$HOME/.mock-agent/sessions/<workspace slug>/` | No | `session/resume` or `session/load` |

antigravity's, measured on 2026-11-20 on agy 1.5.13 behind a stand-in for Google: a conversation's file
copied alone into the empty `conversations/` of a running agy is listed at once and resumed by
`session/resume`, the model's next request carrying the earlier exchange.

The slug is claude-code's: every character outside `[A-Za-z0-9-]` becomes `-`.
That is why the workspace is the same path in every image.

| Action | Rule |
| --- | --- |
| **Push** | `POST` to `AGORA_ANCHOR_URL`. The body lists each file: path relative to the native directory, sha256 checksum, content. 32 MiB at most. |
| **Pod identity** | `Authorization: Bearer` + the ServiceAccount token projected by the kubelet (audience `agora-anchors`, 10 minutes, renewed all the way into the Kata VM), re-read on each push. |
| **Restoring** | `PUT /anchor` with the same body. Each file is written alongside, read back, compared, then renamed. An adapter that reads its files at `session/resume` receives them while it runs. One that opens them at start is stopped first (SIGTERM, then SIGKILL after 5 seconds), the directory replaced as a whole, and the adapter started again; refused (409) once a line has gone to or come from the adapter. |

### What the agent is told

| Element | Rule |
| --- | --- |
| `AGENTS.md` | Written into the workspace by the bridge as it starts, before the adapter: the text of `packages/harness-bridge/src/agent-instructions.md`, the same for every harness. claude-code, opencode and codex load it as project instructions, with no setting. agy 1.5.13 was not seen to (`credentials.md`, "Antigravity"). |
| What it says | The workspace starts empty; the conversation outlives the Pod, files do not, so work is pushed before a task is called done and cloned again into an empty workspace. Everything goes out through the gateway; what its 403 and 404 mean. Where the agent's access is written and how each profile reads. Its tools: Node and git, git's identity. |
| `~/.agora/access.json` | The claims of the token the agent goes out with (`credentials.md`). |

### What the template provides

| Item | Value |
| --- | --- |
| `runtimeClassName` | `kata` |
| `service` | `true` |
| `restartPolicy` | `Never` |
| `terminationGracePeriodSeconds` | 30 |
| `POD_NAME` | downward API, `metadata.name`: the name expected in Agora's token |
| `BRIDGE_PUBLIC_KEY` | Agora's public key, from the `agora-bridge-key` ConfigMap |
| `AGORA_ANCHOR_URL` | Agora's route for receiving anchors |
| Projected token | `serviceAccountToken` volume, audience `agora-anchors`, mounted on `/var/run/agora/token` |
| Readiness | `GET /healthz` on port 8080 |
| Resources | 50m CPU and 512 MiB reserved, 1 CPU and 4 GiB at most: an idle sandbox uses ~1m, and the node has only 6 cores. Kata sizes the VM at the memory limit, so the limit is all the RAM the agent has: at 1 GiB, three sub-agents and 25 processes started at once ran it out. |
| `HOME` | `emptyDir` mounted on `/home/harness` |
| User | 10001, read-only root, no capabilities |
| Egress | Through the gateway only, and its TLS trust (`credentials.md`) |
| git identity | `GIT_AUTHOR_NAME` and `GIT_COMMITTER_NAME` `agora-contributor[bot]`, `GIT_AUTHOR_EMAIL` and `GIT_COMMITTER_EMAIL` its noreply address: a commit shows the GitHub App that pushes it, never the operator (`credentials.md`, "GitHub identities"). The same for every execution. |

One template and one pool per image, named after its digest. Changing the image means a
new template and a new pool, never an in-place modification.

## On Agora's side

Two parts share the work. The **execution mechanics** (`@agora/executions`) handle the claims, the
bridge connections, the deadlines and the anchors' authentication; they keep no history and decide
nothing about ACP. The **log** (`log.md`) decides: it accepts the commands, writes every line
before acting on it, names the executions to run and asks the mechanics for every effect.

### The mechanics

| Operation | What the mechanics do |
| --- | --- |
| Run | Follow an execution the log names — its claim name and pool — until its claim disappears. |
| Claims | LIST and WATCH the claims labelled `app.kubernetes.io/managed-by=agora`; report each change, and the disappearance, to the log. |
| Create the claim | With the name, pool and deadline the log recorded; a claim already there under that name is taken as is. |
| Renew | PATCH `shutdownTime`, with the claim's UID as precondition. |
| Connect | Once the claim is Ready and not being deleted, to its bridge with a fresh token. The upgrade's `agora-bridge-instance` goes to the log, which accepts the connection or closes it. After a close, reconnect in 2 s — never after 1011 (adapter dead) or 1001 (Pod ending). |
| Receive | Hand each received line to the log, with its connection and receive ordinal, and read nothing more until the log has committed it. |
| Send | A line, on the connection the log names, only when asked; the write's callback settles the request. |
| Hold | No new connection, the open one terminated: an execution lost or failed. |
| Pods | While no connection to a claim's bridge is open, the claim neither being deleted nor past its `shutdownTime`: GET its Pod every 2 s, and at once after a close other than 1000 or 1011. A container `terminated` with reason `OOMKilled` counts whenever a read sees it, the claim still the same: the deadline's deletion ends a Pod by SIGTERM, never by the kernel's OOM killer. Anything else a read sees — no Pod, a deletion, another reason — counts only when, as it completes, the claim is still the same, not being deleted, and still more than 5 s from its deadline: closer, Agent Sandbox may already be deleting the Pod for that deadline before the watch says so. Keep, with when it was seen, what made the Pod end before its time — its container's `terminated.reason` and exit code, else the Pod's own `reason` (`Evicted`), else `Deleted` once it has a `deletionTimestamp`, or no Pod at all — and stop looking once one is known. Keep the last claim seen once it has disappeared. Both go to the log when it ends the execution ("How an execution ended"). |
| Warm | Every 5 seconds, list the pools' Sandboxes; hand each ready one a warm token, and renew it, until a claim binds it (`credentials.md`). |
| Bridge routes | `GET /info`, `PUT /anchor`, `PUT /credentials`, on the log's request. |
| Anchors | Verify a Pod's projected token, and find the claim bound to that Pod. |

### The API

| Route | Role |
| --- | --- |
| `GET /api/pools` | The catalogue: the `SandboxWarmPool`s carrying the `agora.bretagne.dev/harness` label, with their base profiles and their Session settings: the annotation `agora.bretagne.dev/session-config`, `id=value` pairs separated by commas, in order (a malformed pair is left out). Each Session of the pool starts with them (`log.md`, "Sessions"). A pool annotated `agora.bretagne.dev/purpose: testing` is listed with `testing`: kept for the tests, it is not offered by the screen. |
| `GET /api/executions` | The executions followed of the caller's Workstreams (`log.md`, "HTTP"): claim, readiness, deadline, Pod, launch type, bridge connection, bytes waiting. |
| `GET /api/events` | SSE stream: the full state at the start, then each changed execution, in full; the caller's alone, as the list. |
| `GET /api/config` | Whether the test routes are open, and the credential profiles on offer. |
| `POST /anchors`, port **8081** | Receive the anchor pushed by a Pod. The only port open to sandboxes. |
| `POST /mcp`, port **8082** | Agora's MCP server (`mcp.md`), open to the gateway alone, each message proving its caller by the grant the gateway forwards. |

The commands — Create, Write, Cancel, Respond to a permission, Stop — and the thread are the log's
(`log.md`, "HTTP"). A Create's settings are bounded: 60 to 600 s for the lease, 30 to 21,600 s for
the ceiling (`leaseSeconds`, `ceilingSeconds`); the server's `LEASE_SECONDS` and `CEILING_SECONDS`
otherwise, 600 and 21,600. Any other key is ignored, `turnCapSeconds` included: no turn has a
maximum duration of its own.

### The deadline

The log decides each move and keeps each turn's start; the mechanics apply it. The **ceiling** is
the last prompt plus the execution's ceiling, 6 hours by default: the last prompt is the start of
its last turn, or, when later, the answer `injected` to a `_session/steering` that took a message
into the running turn (`log.md`, "Messages during a turn"). Every move is bounded by it, and
nothing else pushes it back.

| Moment | `shutdownTime` |
| --- | --- |
| Creation | now + lease |
| Prompt dispatched | Before its first write, a single PATCH: min(now + lease, its start + ceiling); that prompt is now the last. If it fails, the prompt fails (`deadline_refused`) and nothing is sent. The execution's first prompt waits, before that, for the bridge's listing of what runs (`GET /info`), recorded with its dispatch (`acp.dispatching`, `processes`: each pid and start); while the bridge does not answer, it stays unsent, and the next run tries again. |
| Every minute of a turn, while connected to the bridge | min(now + lease, ceiling) |
| End of turn confirmed | min(now + lease, ceiling), once |
| Every minute once the turn is over, while connected to the bridge and work the agent started still runs | min(now + lease, ceiling) |
| The first minute that work is no longer seen running | min(now + lease, ceiling), once, then nothing more until the next prompt |
| Stop requested | Nothing more; `session/cancel` if a turn is in progress |
| Adapter exited, or a prompt answered with an internal error (JSON-RPC `-32603`) | now, once, then nothing more: the execution is lost, and its Pod ends and pushes its anchor without waiting out the lease |
| Instance changed, claim ending | Nothing more |

**Work still running.** Once a turn is over, each time a renewal would be due — at most once a
minute —, Agora asks the bridge what runs (`GET /info`, "What still runs"). Work runs while it
lists a process that its listing at the first prompt's dispatch did not hold — the same pid with a
start within a second is the same process: what ran then is the harness's own — its processes,
the servers it opens with its Session —, not the agent's work. Both listings are the bridge's, on
its clock: no time of the log's is compared with a process's start. An execution whose first
prompt was dispatched with no listing recorded counts what started since that prompt. A bridge that does not answer renews nothing. Which execution had work running is kept in
memory: after a restart of Agora, the work it sees running renews as before, and work that ended
meanwhile ends with the lease already granted.

The ceiling is absolute: an approval waiting (`delegation.md`, "Approval") counts as any other
time.

The execution's token always outlives the deadline it is given: before each move, Agora hands a new
one if needed (`credentials.md`, "Between turns").

### An execution's states

Each state is read from the log, and from the claim for its readiness and its end.

| State | Meaning | What proves it |
| --- | --- | --- |
| **starting** | Claim created, not ready yet. | No `execution.connected`; `Ready` false, the claim's reason, the Pod's waiting reason. |
| **connecting** | Claim ready, `initialize` not answered yet. | `execution.connected`, no answer to `initialize`. |
| **restoring** | Anchor placed, resume in progress. | `session/resume` or `session/load` sent, not answered. |
| **ready** | A Session open, no turn. | `session.opened`, no turn in progress. |
| **in turn** | `session/prompt` dispatched, final response not received yet. | Its `acp.dispatching`, no answer. |
| **uncertain** | The end of the turn could not be seen. | An unclean break or a local failure since the dispatch. Only its answer, or the end of the execution, resolves it. |
| **lost** | The adapter died, the agent answered a prompt with an internal error, the bridge instance changed, or the claim conflicts with the record. | `execution.lost`. |
| **stopped** | Sending closed, no more renewal. | The Stop command. |
| **error** | Startup or restore failed. | `execution.failed`: a claim's terminal reason (for example `WarmPoolNotFound`), an unanswered `initialize`, a failed restore. |
| **ending** | The infrastructure is deleting the claim; the anchor is expected. | `deletionTimestamp` on the claim, or its deadline passed. |

The execution ends with `execution.ended` once its claim has disappeared; the entry names the
anchor received, if any, and the cause.

### How an execution ended

When its claim disappears, the log names why in `execution.ended` (`log.md`, "Entries"): the first
cause below that applies, from its own entries, the last claim the mechanics saw — its `shutdownTime`
and `deletionTimestamp` — and what they saw of its Pod ("The mechanics", Pods). The thread says it
(`assistant-ui.md`, "The exchanges"), and so does the message to a delegate's delegator
(`delegation.md`, "What Agora writes").

| Cause | When | With it |
| --- | --- | --- |
| `adapter_exited` | Its `execution.lost` is `adapter_exited`: the adapter exited, the bridge closed 1011, Agora moved the deadline to now. | `exitCode` and `signal`, as the bridge's `GET /info` gave them when the close came; null when it could not say. |
| `agent_failed` | Its `execution.lost` is `agent_failed` (JSON-RPC `-32603`). | — |
| `oom_killed` | Its Pod was seen with its container `terminated`, reason `OOMKilled`: killed for lack of memory. | — |
| `not_obtained` | No claim of it was seen, and the log holds no claim's UID for it: no claim was ever obtained — its creation refused until its initial deadline, for instance. | — |
| `unobserved` | No claim of it was seen, a UID recorded: the claim was gone before this process saw it — whether Agora was running meanwhile is not known. | — |
| `pod_gone` | Its Pod was seen ending before the deadline — terminated, evicted, deleted, or not found —, or the claim was deleted more than 1.5 s before its `shutdownTime`. | `pod`: the Pod's reason, null when no Pod was found. |
| `stopped` | The person's Stop: the deadline it was left with passed. | — |
| `bound_reached` | The deadline it reached was the ceiling — what "The deadline" caps every move at, its last instruction plus its ceiling, approvals' waits counted —, within 1.5 s: during a turn, while work left running ran, or a lease cut short by it. | — |
| `lease_expired` | Otherwise: the lease ran out, nothing renewing it. | `turn`: `running` (a turn running, no renewal — the bridge not connected), `ended` (after the turn), `none` (no turn dispatched). |

A container `OOMKilled` counts for `oom_killed` whenever it was seen. What else was seen of a Pod counts for `pod_gone` only when seen more than 5 s before the deadline the claim reached: a Pod gone, deleted or ended otherwise within 5 s of its deadline is taken for that deadline's. The bound is the one rule "The deadline" sets: a change of that rule changes what `bound_reached`
compares with, not the cause. After a restart, what the mechanics saw of a Pod before it is not kept:
the cause is then read from the claim alone.

### Receiving an anchor

Agora has the projected token validated by the Kubernetes API (`TokenReview`, audience
`agora-anchors`) and derives the namespace, the Pod and its UID. It finds that Pod's claim, checks
its labels and its UID against the log, and the Pod's UID against the Pod's; the anchor's bytes are
then stored in R2 and its record by the anchor role (`files.md`), and `anchor.received` appended
(`log.md`). A refused token: 401; a Pod of another namespace: 403; a Pod without a claim: 404; a
mismatch: 409; an anchor over 32 MiB: 413; R2 failing: 503; nothing is stored. With no push before
the claim disappears, the execution ends without an anchor.

### What Agora writes on the claim

| Field | Content |
| --- | --- |
| `metadata.name` | `sbx-` + the first 10 hexadecimal characters of the SHA-256 of the execution id |
| label `app.kubernetes.io/managed-by` | `agora`: what Agora lists and watches |
| label `agora.bretagne.dev/pool` | the pool |
| label `agora.bretagne.dev/execution-id` | the execution |
| `spec.warmPoolRef.name` | the pool |
| `spec.lifecycle` | `shutdownTime`, and `shutdownPolicy: DeleteForeground` |

Nothing else: no annotation. What Agora must remember about an execution, and how it recovers
after a restart, is the log's (`log.md`, "An execution's memory").

### Restoring

Create with an anchor, named or found by the log (`log.md`, "Continuing"). Once connected, Agora hands the execution's token, places the anchor
(`PUT /anchor`), sends `initialize`, then `session/resume`, or `session/load` if the agent
advertises only `loadSession`. The anchor goes before the adapter speaks, so an adapter restarted
onto it is the one Agora initializes. A missing anchor, a refused placement, an anchor R2 does not
give back or an agent that can neither resume nor load fails the execution (`anchor_missing`,
`restore_failed`); so does an opening left unanswered.

### Permissions

| Resource (`agora-sandboxes`) | Verbs |
| --- | --- |
| `sandboxclaims` | get, list, watch, create, patch |
| `sandboxwarmpools`, `sandboxtemplates`, `sandboxes`, `pods` | get, list, watch |
| `tokenreviews` (cluster) | create |

A namespace quota bounds the resources; Agora also bounds the number of active executions, since
a pool is not a concurrency limit. A stopped, lost or failed execution counts until its claim has
disappeared.

## The server

The `apps/server` deployable mounts the mechanics and the log, with PostgreSQL, and serves the
client (`assistant-ui.md`) on `agora.bretagne.dev`, behind Pocket-ID (admin group). With its test
routes open (`TEST_ROUTES` `true`), it also serves the test page at `/test/`: a Workstream per
execution, the commands, the thread, credentials, deadlines, anchors and ends. Besides the log's
test routes (`log.md`, "HTTP"), three actions are reserved for tests. The two that name an execution,
by its claim's name or its id, act only on an execution of the caller's Workstreams; another owner's
is answered as one Agora does not know (`log.md`, "HTTP").

| Route | Effect |
| --- | --- |
| `POST /api/test/executions/{name}/drop-bridge` | Agora terminates its connection to the bridge, and reconnects after `pauseSeconds` (0–60) to exercise an absent reader. |
| `POST /api/test/executions/{name}/probe-auth` | Tries the bridge with no token, with an expired token, with one for another sandbox, with one signed by another key. |
| `POST /api/test/restart` | `{"mode": "clean"}` stops the process as a SIGTERM would; `{"mode": "kill"}` ends it on the spot, nothing drained or written, with the status a kill leaves. Kubernetes restarts it. |

The **mock** harness is an ACP agent without a model. Depending on the prompt text, it replies
with a numbered echo, sleeps, stays silent, asks for a permission, produces a tool call or a long
text, recalls the session, writes given lines byte for byte, answers twice or invalidly, sends a
request through its way out, leaves a command running once its turn is over (`/background N NAME`,
writing NAME in the workspace after N seconds), reads a file of its workspace (`/read NAME`), or dies. It writes a real native file and reads it back at
`session/resume`.

## Acceptance cases

| ID | Case | Expected |
| --- | --- | --- |
| E1 | Create from a warm pool | Ready includes Agora's `initialize`; `warm` launch. |
| E2 | Create beyond the warm pool | Ready includes Agora's `initialize`: `cold`, or `warm` on a pool Sandbox still starting. |
| E3 | Create replayed with the same command id | The first answer: one execution, a single claim. |
| E4 | Pool not in the catalogue, quota reached | Refused, with the reason: `unknown_pool`, `quota`. |
| E12 | Deadline during a turn | Moves forward every minute, never beyond the last prompt + the ceiling. |
| E13 | End of turn, nothing left running | Deadline at now + lease, then no more renewal. |
| E14 | Deadline reached between two turns, nothing left running | Destroyed by the infrastructure one lease after the turn; the anchor arrives during the grace period. |
| E16 | Stop | No more renewal, destruction at the deadline, anchor received. |
| E17 | Stop during a turn | Turn cancelled, then as in E16. |
| E18 | Restore an anchor | New execution, same ACP session, the agent remembers. |
| E19 | Dead adapter | *Lost*; the deadline moved to now, then no more renewal; the execution ends at once, the anchor leaving with the Pod. |
| E20 | Bridge with no token, expired, for another sandbox, another key | 401 every time. |
| E21 | Anchor push without a valid projected token | 401, nothing is stored. |
| E22 | Real harness (claude-code) | Real `initialize` and `session/new`; anchor pushed and restored. |
| E27 | Agora away while the adapter writes | Unread output arrives complete, in order; the pipe bounds memory and eventually blocks the writer. |
| E29 | Restore onto an adapter that opens its files at start | Declared by its image: the anchor placed before `initialize`, the adapter restarted onto it, the agent remembers. Refused (409) once a line has reached the adapter; without the declaration, the anchor goes unseen. |
| E30 | Real harness (opencode) | Real `initialize` and `session/new` on a warm Pod; a turn on MiMo, the pool's default, through the gateway, its only way out `token-plan-ams.xiaomimimo.com`; anchor pushed, then restored by a restart, the agent remembers. |
| E31 | Real harness (codex) | Real `initialize` and `session/new` on a warm Pod; a turn on the ChatGPT subscription through the gateway, its only way out `chatgpt.com`; anchor pushed, then restored, the agent remembers. |
| E32 | A Pod starting | `AGENTS.md` in the workspace, byte for byte the bridge's text, there when the adapter starts. |
| E33 | claude-code, opencode and codex, each in a new Session, asked where their access is written | Each answers `~/.agora/access.json` without a tool call: the workspace's `AGENTS.md` was loaded. |
| E34 | Real harness (antigravity) | Real `initialize` and `session/new` on a warm Pod; a turn on the cluster's Google login through the gateway, its only ways out `daily-cloudcode-pa.googleapis.com` and `www.googleapis.com`; anchor pushed, then restored, the agent remembers. |
| E35 | antigravity in a new Session, asked where its access is written | It answers `~/.agora/access.json` without a tool call: the workspace's `AGENTS.md` was loaded. |
| E36 | A delegate's turn running past its ceiling (30 s, `/sleep 120`) | Its last deadline the turn's start + 30 s; `execution.ended` at or after it, cause `bound_reached`; its notice the same; one message to its delegator, `Its turn failed: its sandbox reached its time bound.` |
| E37 | A delegate's turn done, then nothing (lease 60 s) | `execution.ended` at least 59 s after the answer, cause `lease_expired`, `turn` `ended`; its notice the same; its last message reached its delegator, and no message of Agora's. |
| E38 | A delegate's adapter exits with code 3 during a turn (`/die`) | `execution.lost` `adapter_exited`, `exitCode` 3, `signal` null, its notice the same; one message to its delegator, `Its execution was lost: the agent's process exited with code 3.`; then `execution.ended`, cause `adapter_exited` with the same exit. |
| E39 | A delegate's Pod killed for lack of memory during a turn: its container `OOMKilled`, its bridge dead on the spot; then its deadline. The kill reported only 3 s on, within 5 s of a deadline 6 s on; a read begun just before the margin's end, answered within it; an `OOMKilled` and another end, each seen 4 s before a turn's bound | `execution.ended`, cause `oom_killed`, no anchor; its notice the same; one message to its delegator, `Its turn failed: its Pod was killed for lack of memory (OOMKilled).` Reported within the margin: the same, the Pod seen within 5 s of the deadline. The read across the margin's start: kept; a Pod not found within the margin: not. Seen 4 s before the bound: `oom_killed` for the OOM, `bound_reached` for the other end. |
| E40 | A delegate's Pod deleted during a turn, its claim left until its deadline; another's claim deleted before its deadline; a Pod read begun some 80 ms before the 5 s margin, answered "no Pod" 140 ms later, the watch silent; that answer seen within the margin before the deadline reached | Each `execution.ended`, cause `pod_gone`, `pod` null — the second at once, well before its deadline; its notice the same; one message to its delegator, `Its turn failed: its Pod was gone before its deadline.` The read in flight: nothing kept, nor by the reads within the margin after it; the same answer a minute before the deadline kept, with its time. Seen within the margin: `bound_reached` for a turn at its bound; seen 5 s before or earlier: `pod_gone`. |
| E41 | A delegate's claim never obtained: its creation refused until its initial deadline | `execution.failed` `startup_failed`, then `execution.ended` at or after the initial deadline, cause `not_obtained`; its notice the same; no claim of it created; one message to its delegator, `Its execution could not start.` |
| E42 | A turn of 120 s (`/sleep 120`), the Create naming `turnCapSeconds` 30 | The turn ends with its answer, `Slept 120 s.`; its deadline moved on past 30 s and past the lease; the execution `ready`, neither `ending` nor `lost`. |
| E43 | A command the agent leaves running after its turn (`/background`), longer than the lease; a prompt once it has ended | The deadline moves every minute while it runs, the claim still there past the lease the end of the turn granted; once it has ended, now + lease, once, then no more renewal; the prompt reaches the same Pod and reads the command's output file. |
| E44 | Work still running at the ceiling since the last prompt | The deadline reaches the ceiling and never goes beyond; the infrastructure destroys the sandbox there; the execution ends, cause `bound_reached`, its anchor received. |
| E45 | `GET /info` with only the adapter running, while a command it started runs, once that command has ended | No process; then the command's shell and its `sleep`, each with its parent and a start after the prompt, never the adapter; then none. |
| E46 | The Create's own message starts a command at once (`/background`), as the Session opens | The first prompt's dispatch records the bridge's listing, without the command; the command is work: the deadline moves on past the lease while it runs. |
| E47 | A message taken into a running turn (`_session/steering` answered `injected`) after the turn's start, the ceiling 30 s | The deadline moves past the turn's start + ceiling, never past the message's + ceiling; the turn ends with its answer. |

What happens to the ACP lines themselves — relay, turns, cancellation, permissions, Agora's
restarts — is the log's, with its cases (`log.md`).

The cases the log took over keep their IDs, for the runs that showed them before
(`reliability/executions.md`): their Expected no longer holds, and the log's cases say what does.

| ID | Case | Expected |
| --- | --- | --- |
| E5 | Relay: `initialize`, `session/new`, prompt | `initialize` answered by Agora, positions numbered by Agora, turn closed. |
| E6 | Second prompt during a turn | Refused with a JSON-RPC error. |
| E7 | Cancel a turn | Ends `cancelled`, execution ready. |
| E8 | Permission, consumer gone then back | The request is replayed, the answer unblocks the turn. |
| E9 | Consumer disconnected during a turn | The turn continues; resuming returns the missed frames. |
| E10 | Bridge connection cut during a turn | Reconnection without replay; *uncertain* until the final answer; unread lines complete and ordered. |
| E11 | Agora restarted during a turn | Turn found through its annotation, *uncertain*, then closed by lines arriving after reconnection; initialization is never resent. |
| E28 | Restarted Agora initializes an existing adapter | Retained answer reused; the mock, which rejects a second `initialize`, stays ready. Consumer receives `reset`. |

The case the ceiling replaced keeps its ID, for the runs that showed it before
(`reliability/executions.md`): its Expected no longer holds, and E42 and E44 say what does.

| ID | Case | Expected |
| --- | --- | --- |
| E15 | Turn too long | Destroyed at start + maximum duration, an hour at most; the anchor arrives. |

**To be specified:** detached tasks, resuming after the process is lost.
Credentials: `credentials.md`.

Reference: [SandboxClaim v1.0.3](https://github.com/kubernetes-sigs/agent-sandbox/blob/v1.0.3/extensions/api/v1beta1/sandboxclaim_types.go).
