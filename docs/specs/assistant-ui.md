# The client

Contract to implement — `@assistant-ui/react` **0.15.23** (`@assistant-ui/core` 0.3.22), React
19, pinned exactly. The objects it reads are the log's views (`log.md`, "Views"); the choice of
assistant-ui and the options studied before it are in the interface ADR.

**Agora owns the thread and the commands. The client displays what the thread holds and turns the
user's actions into commands.**

## Who does what

| Part | Role |
| --- | --- |
| The server (`apps/server`) | Serves the client at `/` and the API under `/api` (`log.md`, "HTTP"), behind the identity proxy. Projects the log into the objects the client reads, and applies the commands. |
| The client (`apps/web`) | Holds the objects of the Workstream on screen and the Workstream list, converts them into assistant-ui messages, and sends the commands. |
| assistant-ui | `useExternalStoreRuntime`, the primitives, and the registry components. |

Registry components are copied into `apps/web` (`npx assistant-ui add <name>`, shadcn model) and
modified freely. Only `@assistant-ui/react` and `@assistant-ui/react-markdown` are dependencies. Mermaid diagrams
are drawn by Pele (`pele`), not mermaid.js ("Diagrams").

The client invents no state: a message the user writes appears once the server has saved it, the
one that starts an execution included ("Sending"). A command's effect is read in the thread, never
in the answer to the command.

One operator: the server sits behind the identity proxy (Pocket-ID), and the list shows every
Workstream.

## The exchanges

| Exchange | Route | Content |
| --- | --- | --- |
| Workstreams | `GET /api/workstreams/list?after=C` | The signed-in identity's list (`log.md`, "The list"): its 50 most recently changed rows, then each change as it happens, read as the thread is — never fetched again whole. With `parent`, a Workstream's sub-streams, read while it is unfolded. Without the proxy, the list of the owner the client creates with. |
| Older Workstreams | `GET /api/workstreams/page?before=B` | The next 50 older rows, when the end of the list comes into view. |
| A search | `GET /api/workstreams/page?title=T`, `GET /api/search?pattern=P` | The search box's text, as typed and ignoring case: the rows whose title holds it, from every page, and the Workstreams whose exchanges hold it, each with its latest matching line (`search.md`). |
| A sub-stream's parents | `GET /api/workstreams/{id}/row` | The rows of an open sub-stream's parents, one by one up to its root, when the list has not loaded them: for the header. |
| The account | `GET /api/account` | Once the page opens: the identity the proxy passes (`log.md`, "HTTP"). |
| Roles | `GET /api/config` | Once the page opens, with what Agora offers: the roles a Workstream may start as, each with its summary, harness, model, effort and access ("Roles"; `roles.md`, "Cards"). |
| Harnesses | `GET /api/pools` | The catalogue: pool, harness, ready replicas (`executions.md`), and the settings and commands the pool's last Session gave (`log.md`, "HTTP"). The choice offered for a new execution. |
| A new Workstream | `POST /api/workstreams` | On its first message, never before. Its id, chosen by the client; the owner is the identity the proxy passes. |
| A Workstream's thread | `GET /api/workstreams/{id}/thread?after=C` | Server-sent events: `snapshot` rows, `snapshot-end`, then `live` rows (`log.md`, "The thread"). |
| Commands | `POST /api/workstreams/{id}/commands` | Below. |

| Thread rule | Detail |
| --- | --- |
| Reading | With `EventSource`, closed at its first error: the client opens it again itself, since left alone it would reopen from the address it began with. Not with `fetch`: WebKit holds a streamed `fetch` body's small events back, and on an iPhone `snapshot-end` never arrived. |
| Parsing | Each event's data is parsed losslessly; a position is a decimal string, compared as an integer. |
| Cursor | Advances at `snapshot-end`, then with each `live` row applied; stored in the browser with the objects it belongs to, and reused only with them. An empty browser starts at zero. |
| Snapshot | Rows replace or remove whole objects. A `reset` clears the objects before the complete state is applied. A snapshot cut before its end is read again from the same cursor. |
| Reconnection | On an error or a close, the stream is opened again from the last cursor, after 1 s, then doubling up to 10 s. Opening, reloading and reconnecting give the same objects, with no change skipped or applied twice. |
| Commands | Disabled until `snapshot-end`. |

## The objects

What the client reads of each view object. Every object also carries `id`, `firstPosition` and
`lastPosition`.

| Kind | Fields read |
| --- | --- |
| `workstream` | `title`, `state`, `pool`, `harness`, `execution`, `session`, `anchor`, `settings`, `commands`, `configuring`, `exchanges`, `continuation`, `question`, `request`, `native`, `subagent` |
| a list row | `title`, `state`, `harness`, `question`, `request`, `delegation`, `subagent`, `below`, `changedAt` |
| `turn` | `status`, `session`, `requestPosition`, `stopReason`, `failure` |
| `element` | `type`, `turn`, `session`, and per type below |
| `notice` | `type`, `reason`, `origin`, `harness` |

## Commands

Each command carries an id chosen by the client, kept when the same action is retried after a
network failure: replayed, it runs once. The answer is *accepted*, or *refused* with a reason
(`log.md`, "Commands"), shown where the action was made; the thread is not touched.

| Command | Target | Body | Offered |
| --- | --- | --- | --- |
| Create | — | `pool`, from the catalogue; `settings`, the model and effort picked; `profiles`, the access picked; `prompt`, the message that starts it, as a Write's. Never an anchor: the server finds the one it continues from (`log.md`, "Continuing"). | With a message sent while no execution runs ("Sending"). |
| Configure | `execution`, `session` | `configId`, `value` | When sending is open and no turn runs, from the model picker ("Settings and commands"). |
| Scope | `execution` | `profiles`: the whole access picked | When no turn runs, from the access picker ("Access"). |
| Write | `execution`, `session` | `prompt`: one `text` block; `mayWait`: true | When sending is open (below). |
| Retract | `message`: the waiting message's position | — | For a message waiting ("Messages during a turn"). |
| Cancel | `execution`, `turn` | — | For the turn in progress or uncertain. |
| RespondPermission | `execution`, `session`, `requestPosition` | `requestId`, and `outcome`: `selected` with the `optionId` | For the pending permission, from its card ("Answering"). |
| RespondElicitation | `execution`, `session`, `requestPosition` | `requestId`, and `action`: `accept` with `content`, or `decline` | For the pending form, from its box ("Forms"). |
| Answer | `question`: the pending question's position | `optionId`, and `note` when the question allows one and the person wrote it | For the pending question — an approval, a merge card included —, from its card ("Answering"). |
| Stop | `execution` | — | For an execution neither stopped nor ended. |

In a native sub-stream (`log.md`, "Native sub-agents") the client offers its host's commands, sent to its
host, `native.host`: RespondPermission and RespondElicitation, for a request asked there; Cancel, for its
turn in progress, while `native.cancel` is true. It offers no other.

## The Workstream's state

The view's `state` (`log.md`, "The Workstream view") decides what the screen offers. Its label shows
in the header, after the harness.

| `state` | Label | Composer |
| --- | --- | --- |
| `none` | — | Open: sending starts an execution. |
| `starting` | starting | Closed: "Starting the sandbox…" |
| `ready` | ready | Open, unless a turn or a permission holds it (below). |
| `interrupted` | reconnecting | Closed: "Reconnecting to the sandbox…" |
| `stopped` | stopped | Closed: "Stopped. The sandbox ends at its deadline." |
| `lost` | lost | Closed: "The sandbox was lost. It ends at its deadline; then a new one can start." |
| `failed` | failed | Open: sending starts a new execution. |
| `ended` | ended | Open: sending starts a new execution, which continues the Workstream. |
| `native` | Its `subagent`: "working", "waiting for you", "idle", "failed", "cancelled" | None; in its place: "Read-only: a sub-agent of “<its parent's title>” takes no message." |

In `ready`, sending is open when the snapshot is complete, no turn is uncertain, no permission is
pending, and no setting is being changed. Otherwise the reason shows
above the composer: the state's, then "Answer the permission request above.", then "Applying the
settings…", then the uncertain turn's banner. A pending question closes sending in every state,
starting an execution included, before any other reason: "Answer the question above." A pending
approval leaves sending open, a turn running included: what is sent refuses it (`delegation.md`,
"Approval"), the composer saying "Write to refuse, or to ask for a change".

## Sending

A new Workstream is a draft at `/`, with no id and nothing on the server. Sending is open at once,
and, as in `none`, `failed` and `ended`, it starts an execution:

| Step | What happens |
| --- | --- |
| The harness | Picked inside the composer, among the catalogue's pools but those kept for the tests (`testing`). Offered first: the one picked in this Workstream; else the Workstream's own pool, or one of its harness once that pool is gone with an older image; else, in a draft, the one picked last, remembered in the browser; else the first. A harness with an anchor in the Workstream (`continuation`) is noted "continues its saved session". |
| The Workstream | A draft gets its id and `POST /api/workstreams`, then its address `/w/{id}`. |
| What the agent will be given | Above the composer, when the Workstream has exchanges (`exchanges`) and the harness picked has no anchor holding them all: "{Harness} resumes its saved session; the {n} exchanges since then go to it as text.", from its `continuation`; with none, "No saved {Harness} session: the {n} exchanges above go to the agent as text." One exchange: "the 1 exchange … goes". Nothing when its anchor holds them all. |
| Create | `pool`; `settings`: the model and effort picked, if any; `profiles`: the access picked, if any ("Access"); `prompt`: the message, its text then its attachments ("Attachments"). One command: accepted, the log holds the message, and sends it once the Session is open (`log.md`, "Messages during a turn"). |
| The message | Read in the thread, as any other. While the execution starts, each `waiting` element whose `first` is that execution is shown where its turn will be: the message, noted "waiting for the sandbox", the response "starting {harness}"; it is not listed above the composer. Once sent it is its turn. Leaving the Workstream, reloading or closing the page changes nothing to it. |
| A failure | A refused Create: the message goes back into the composer, with its reason. An execution that did not start: the log gives the message back (`log.md`, "Messages during a turn"), and each `returned` element whose `first` is the Workstream's execution goes back into that Workstream's composer, text and attachments — an image kept in R2 read again from `GET /api/files/{sha256}` —, with "The sandbox could not start. Your message is back in the composer." Once per page: after a reload too, until that Workstream's next Create. |

In the composer, as in every state:

| Element | Rule |
| --- | --- |
| The keys | By the pointer, as assistant-ui tells a touch screen alone (`unstable_insertNewlineOnTouchEnter`: `(pointer: coarse) and (not (any-pointer: fine))`). With a mouse or a trackpad (`any-pointer: fine`), a touch screen with one too — an iPad with a Magic Keyboard —: Enter sends, as **Send** does; Shift+Enter starts a new line. On a touch screen alone — a phone, a tablet with no trackpad, a keyboard paired with it or not —: Enter starts a new line; **Send** sends. Ctrl+Enter, or ⌘+Enter, sends on both. Never sent by Enter: an empty composer; the Enter that confirms an IME conversion: `isComposing`, or keyCode 229 as Safari sends it once the composition has ended. With the commands listed, Enter and Tab choose one instead ("Settings and commands"). |
| A text not sent | Each Workstream, and the draft, keeps its own, its attachments with it: moving to another, or to the draft with **New workstream**, puts it away and shows the other's, empty if it has none; coming back shows it again, the attachments added again as when first attached. Kept in the page only: gone after a reload. |
| A message given back | A draft's Workstream refused, a refused Create or Write, or a message given back by the log ("Sending"): the message goes back into the composer of its own Workstream — of the draft for the first —, with the reason above it, shown there when that Workstream is, never in another's. Several waiting there: all of them, one after the other, a blank line between their texts. A reason is said until that Workstream's next command, or until it is left. |

## Messages during a turn

Sending stays open while a turn runs: one gesture, and Agora decides whether the message goes into
the turn or after it (`log.md`, "Messages during a turn").

| Element | Rule |
| --- | --- |
| Send | **Cancel** while a turn runs; **Send** beside it once the composer holds something. The keys send as between turns ("Sending"). |
| Waiting | Above the composer, oldest first, each message that waits as the thread gives it: its text on one line, cut, then its attachments counted, and when it is not the person's, who wrote it; a cross sends **Retract**. Gone once sent or retracted. |
| Sent into the turn | The person's in the thread at its place, as a user's message; the agent's response goes on under it. Another's — a delegate's, Agora's — a line of the response at its place ("Messages"). |
| Held | While messages wait with no turn running and sending open, as after a Cancel or with no execution running, above them: "These go with your next message." |
| Refused | The reason above the composer, the text and attachments back in it. |

## The pickers

Inside the composer, after the paperclip: the harness, the model, the role and the access, as light as
the composer itself. No arrow beside any; the same wide and on a phone.

| Picker | Its trigger | Its accessible name and tooltip |
| --- | --- | --- |
| Harness | Its mark alone: Claude Code's, Codex's, OpenCode's or Antigravity's, from @lobehub/icons-static-svg 1.95.1; a robot for any other. Once the Workstream has an execution, the same mark, not a button. | `Harness:` and the harness's name; the name alone in its tooltip. |
| Model | The model's full name, ` · `, the effort ("Opus 5.5 · High"); the name alone when no effort is offered or picked; "Model" while the agent has given no current one. | `Model:` and what it shows. |
| Role | A person alone, coral once a role is picked. | `Role:` and the role's name, or **No role**; the same alone in its tooltip. |
| Access | A key alone, coral once anything is granted; no text and no count. | `Access:` and what is granted ("Access"). |

| Element | Rule |
| --- | --- |
| Where a list opens | Below its trigger, from its start. Upward only where it does not fit below, as from the composer at the foot of the screen. Never wider than the screen, nor taller than the room it has, which it scrolls. |
| Its names | Each value by its name in its list; the harness list shows the marks too. |

## Settings and commands

What an agent offers to change, and the commands it runs, come from its Session (`log.md`, "The
Workstream view": `settings`, `commands`). A draft has no Session: it shows what the pool's last
Session gave (`GET /api/pools`).

| Element | Rule |
| --- | --- |
| The model | A picker beside the harness: the options of the setting in category `model`, without the value `default`, by their full names as the agent gives them ("Opus 5.5"), nothing more; the current one shown. In a draft, the choice goes into the Create's `settings`. In an open Session, between turns, choosing one sends **Configure**; sending waits for its answer. |
| The effort | In the same picker, under the model: the options of the setting in category `thought_level`, without `default`. Chosen like the model. |
| The mode and other settings | Not offered: each pool starts its Sessions in the mode it declares (`executions.md`, "The API"), full access; antigravity's declares none, its image starts agy in full access. |
| Commands | `/` at the start of the composer lists the commands — name, description, its input's hint — filtered by what follows it; arrows move, Enter or Tab chooses, Escape hides. Choosing one puts `/{name} ` in the composer. Sent as the prompt's text: that is how ACP runs a command. |

## Access

What the agent may reach beyond its harness's own service: the profiles Agora offers
(`GET /api/config`, `credentials.offered`; `credentials.md`, "Offered profiles"). Its own grants
are the execution's (`log.md`, "The Workstream view": `profiles`). A harness's own service — its
base profile, `anthropic`, `zai`, `xiaomi`, `chatgpt` or `antigravity` — is its pool's, never offered and never
in the picker (`credentials.md`, "Base profiles").

| Element | Rule |
| --- | --- |
| The picker | After the role, when anything is offered: the key ("The pickers"), and its menu, one line per right, each ticked on or off where it is; the menu stays open from one to the next. No line per repository and no level to pick. |
| Its entries | Folded, a write giving the read, from what is offered, in this order: the one service, `internet`, as "Internet"; **GitHub**, every offered repository at the widest level it is offered, their `owner/repo` under it, a level below write named after its repository ("o/b (read)"); **vault**, `vault:write`, else `vault:read` when only the read is offered; **k8s**, `kubernetes:read`; **agora**, `agora:delegate`; then any other offered profile — `agora:read`, `previews` among them, MCP servers as they come — by its own name. |
| On and off | An entry on gives what it folds; off, it takes back every profile it covers, each level up to the one offered. Partly granted — a role's card or an earlier execution gave a part of it, one repository or a narrower level — it shows a dash; ticked, it gives the whole entry. Granted profiles no entry covers are kept. The set sent is in the order offered, each profile with its repository's or the vault's, then the others. |
| The key's name | "No access", or the entries granted in the menu's order, "(partly)" after one partly granted ("Internet, GitHub (partly)"); the same in its tooltip. |
| Delegation | Not folded: the menu is the person's alone. An agent delegating names any single profile it may give (`delegation.md`), one repository at one level among them. |
| Before an execution | The choice goes into the Create's `profiles`. In a draft, and in a Workstream that has had no execution, it starts with `internet` when offered, nothing else; when sending continues an ended or failed execution, from that execution's `profiles`. |
| During an execution | Each choice sends **Scope** with the whole set; shown at once, until the view has it, or back as it was if refused. Closed while a turn runs or is uncertain, and once the execution is stopped or lost. |

## Roles

Who the agent is to be: one of Agora's roles (`roles.md`), picked before a Workstream's first
execution and kept.

| Element | Rule |
| --- | --- |
| The role picker | In a draft, and in a Workstream that has had no execution, after the model picker and before the access picker, when `GET /api/config` gives roles: **No role** first, then each role by its name, its summary under it. A draft starts with no role: the choice is not remembered, where the harness, the model and the access picked in a draft are the next draft's too, as the person's own. |
| Picking a role | Its card's values are defaults, never set over what the person picked. The harness, the model with its effort, and the access each take the card's only while the person has not chosen theirs in that draft; one the person has chosen stays as they left it, whatever role is picked after — a model they chose keeps its harness with it, a model or an effort changed while a card's show makes both theirs, and a card's model and effort go with the card's own harness alone. The access takes the draft's own start — `internet` when offered — and the card's `access`, each when offered. Back to **No role**: what a card had set returns to the draft's own. |
| Sending | The Create carries `role`, with the settings and the profiles picked. Refused `unknown_role`: the message back in the composer with the reason. |
| Once started | No role picker: the header names the role before the harness ("lead · Claude Code · ready"); sending again, in the same execution or a later one, names none, and a later execution's model and effort are picked as any Workstream's, the card's not applied again. |

## Accounts

Who the person is (`log.md`, "HTTP").

| Element | Rule |
| --- | --- |
| The account | At the foot of the sidebar, as assistant-ui's own demo has it: the person's e-mail, its initial on a plate. Without the proxy's identity, "Account" on a person's silhouette: the theme stays within reach. On a phone, in the list's drawer. |
| Opened | Upwards: the theme's switch, named after the theme it switches to — **Dark theme** on the light page, **Light theme** on the dark one —, closing the menu on the page in it ("The screen"); **Notifications**, on or off (`notifications.md`, "The client"); **Sign out**, to `/oauth2/sign_out?rd=%2F`, with the proxy's identity alone. |

## Context and limits

What bounds the agent besides its access: the context its Session has used (`log.md`, "The
Workstream view": `usage`), in the composer; and the limits of every subscription (`GET /api/limits`;
`credentials.md`, "Limits"), in the header, whatever the pool of the Workstream shown.

| Element | Rule |
| --- | --- |
| The ring | Beside **Send**, once the open Session has said how much of its context it uses: `ContextDisplay`'s ring and the percentage. Without a context — a draft, a Session that has said nothing, an ended one — nothing. |
| The ring opened | By a click or a touch: a popover, not a tooltip, which a touch does not open. The context's percentage, its tokens in use and its size ("150k / 200k"), and a bar; nothing else. |
| The gauge | In the header's top-right corner, in a draft as in any Workstream: a gauge, when at least one account `GET /api/limits` gives has windows or a reason; nothing when none has. On a phone's screen it keeps its place without cutting the title. |
| The gauge opened | By a click or a touch: a popover, within the screen, with a section for each of those accounts, in the order `GET /api/limits` gives them: named after its provider — Claude for `anthropic`, Gemini for `antigravity`, ChatGPT for `chatgpt`, Xiaomi MiMo for `xiaomi`, z.ai for `zai`, the base profile itself otherwise —, the plan when the provider names it, and each window — "5-hour", "Weekly", "Billing period" — with its percentage, the time until it starts again ("resets in 2h 10m") and a bar. |
| Colours | Below 65 % the text's; from 65 % amber; above 85 % the destructive colour: the ring, the bars, the percentages; and the gauge from 65 %, after the fullest window of every account. |
| Freshness | The limits are read when the page opens and each time the gauge's popover opens; the server answers from a read of the last 5 minutes. A read that failed dims that account's windows and says since when they stand ("Not updated since 14:05."), or that none could be read ("The limits couldn't be read."). |
| The cost | Not shown: an agent's `usage_update` may carry one, priced as the API would, which a subscription does not pay. |

## Attachments

What the user gives the agent besides the text — photos and other images, and text files — as ACP
prompt blocks the agent reads itself. Only what the agent accepts is offered (`log.md`, "The
Workstream view": `promptCapabilities`): the open or last execution's; in a draft, or when sending
starts an execution, the pool's last Session's (`GET /api/pools`). PDFs and other binary files are
not offered: the harnesses do not read them from a prompt alike.

| Element | Rule |
| --- | --- |
| The button | A paperclip at the composer's start, before the pickers, when the agent accepts images or embedded resources; none when it accepts neither or nothing is known. It opens the device's file picker, several files at once; on a phone that picker offers the camera and the photo library. |
| An image | A file of type `image/…`, when the agent accepts images. Sent as an `image` block, `uri` the file's name: a JPEG, PNG, GIF or WebP whose longer side is at most 2048 px and whose size is at most 1 MiB as it is; any other re-encoded as JPEG, quality 0.85, its longer side at most 2048 px. |
| A text file | Any other file whose content is UTF-8 without a NUL character, at most 256 KiB, when the agent accepts embedded resources. Sent as a `resource` block: `uri` the file's name, `mimeType` its type or `text/plain`, `text` its content. |
| Refused | Any other file, an image the browser cannot read, a text file over 256 KiB, a kind the agent does not accept, or attachments beyond 12 MiB in all: not attached; above the composer, "{name} can't be attached: {why}." until the next command. |
| In the composer | Above the text, a tile for each attachment: an image's thumbnail, its name as its title; a file's icon and name; a cross to remove it. Sending is open with attachments and no text. |
| Sent | **Write**'s prompt: a text block when there is text, then the attachments in the order they were added. The message that starts an execution carries them in its Create's `prompt`; given back, they return to the composer with its text. |
| In the thread | Above the user's bubble, a tile for each block of its prompt that is not text: an image's thumbnail, titled by its `uri`, which opens whole — read from `GET /api/files/{sha256}` with its `mimeType` when its `data` is a reference (`files.md`); an embedded resource or a link by its `uri`; another block by its type. A message of attachments alone has no bubble. |

## The connection point: `useExternalStoreRuntime`

The only point of contact between Agora's objects and assistant-ui.

| Property | Fed by |
| --- | --- |
| `messages` + `convertMessage` | The turns and notices, in position order (below), then the messages waiting for the Session of the execution they start ("Sending"). |
| `isRunning` | The last turn is saved or in progress, or a message waits for the Session of the execution it starts. |
| `isSendDisabled` | Sending is not open. |
| `onNew` | **Write**, with the composer's text and attachments ("Attachments"); with no execution running, **Create** carrying them, by the steps of "Sending". |
| `queue` | `items`: the `waiting` elements still waiting, but those shown in the thread while their execution starts ("Sending"), in position order, each by its id with its text blocks as `parts`; `steerItems`: none; `enqueue` and `steer`: as `onNew`; `remove`: **Retract**; `move` and `edit`: nothing. |
| `adapters.attachments` | Agora's: what the agent accepts, prepared in the browser ("Attachments"). |
| `onCancel` | **Cancel**, targeting the turn in progress or uncertain. |
| `onRespondToToolApproval` | The answer a card gave its part's approval ("Answering"): **RespondPermission** with its `optionId`, for a permission — a native sub-stream's sent to its host —; **RespondElicitation**, for a form answered as an approval, its content made of the `optionId` and the `text`, `decline` when not `approved` ("Forms"); **Answer** with its `optionId`, its `text` as the `note`, for a question. |
| `onResumeToolCall` | A form's part's `resume` ("Forms"): its payload, `accept` with the content or `decline`, sent as **RespondElicitation** for the form the part's `toolCallId` names — a native sub-stream's to its host. |

The Workstream list is the client's own: it calls the server without the runtime.

Not provided, so absent from the interface: `onEdit`, `onReload`, `onDelete`, `setMessages`,
`suggestions`, the thread list adapter, and the `feedback`, `speech`, `dictation` adapters.

## Messages

| From | Message | Placed at |
| --- | --- | --- |
| A turn | A `user` message, id `{turn}:user`, from the text blocks of its `user` element, its other blocks as attachments; then an `assistant` message, id `{turn}:assistant`, from its other elements in position order. Opened by a message received (below): no `user` message, that message the first part of the `assistant` one. | The turn's `requestPosition`. |
| A message sent into a turn | The person's `steered` `user` element: a `user` message, id `{turn}:user:{position}`, its `firstPosition`, with no turn's note, among its turn's messages; the `assistant` message split around it, the part after it id `{turn}:assistant:{position}`. A part with nothing to show is left out, but the last; each part `complete`, but the last, which has the turn's `status`. A message received sent into a turn splits nothing. | Within its turn. |
| A notice | A `system` message, id the notice's. | Its `firstPosition`. |
| A native sub-stream's turn | As a turn, its task, the `user` element from its parent, a message received; without one, its `assistant` message alone. | The turn's `requestPosition`. |
| A message received | What an agent receives from another than the person: a `user` element with `from` or `as` — a delegate's, its delegator's, its parent's, Agora's (`as` `agora`) —, or an earlier delegation's `report` element, Agora's. A `tool-call` part of its turn's response at its place, named `message` ("Parts of a response"), whether it opens the turn or was sent into it: never a message of its own, so that it folds with the agent's tools ("Folded tools"). Drawn only: for the agent it stays a message, the log, the delegation and what its harness receives unchanged. | Its position, within its turn. |
| A question | An `assistant` message, id `{question}:question`: a `text` part, its title in bold then its text, as Markdown; then a `tool-call` part named `question`, its `artifact` the title, its `approval` the options ("Answering"); `requires-action` while pending, `complete` once answered. | Its `position`. |

Elements with no turn, `waiting` elements, `user_message_chunk` elements and `acp` elements are not
shown as messages. What an agent says after its turn's answer shows in that turn's response. A message
received is its writer's, not the person's: Agora, or that Workstream by its title, a link to it; its text as
Markdown, whole. The thread's bubbles are what the person and the agent say to each other.

### A turn's states

| `status` | User message | Assistant message `status` |
| --- | --- | --- |
| `saved` | "queued" note | `running`, nothing of the agent's in it: a "working" line |
| `in_progress` | — | `running` |
| `done` | — | `complete` |
| `cancelled` | "cancelled" note | `incomplete`, reason `cancelled` |
| `failed` | — | `incomplete`, reason `error`, with the failure: the agent's error message, or the closed reason |
| `uncertain` | "uncertain" note | `incomplete`, reason `other`, "The end of this turn could not be confirmed." |

An uncertain turn is never resent. Its banner offers **Cancel** for that turn and **Stop**; it
changes state only on proof. The turn's status travels in the user message's `metadata.custom`;
reloading rebuilds both from the thread.

### Parts of a response

A response's steps follow assistant-ui's trace grammar: one monospace line each, a `>` that turns
when the line opens, a shimmer while it runs, a quiet note on the right.

| Element `type` | Part | Shown as |
| --- | --- | --- |
| `agent_message_chunk` | `text`: its `text` | `MarkdownText` (registry), its ```` ```mermaid ```` blocks drawn ("Diagrams") |
| `agent_thought_chunk` | `reasoning`: its `text`; consecutive ones grouped | a "reasoning" line ("thinking" while it runs), opening onto the text |
| `tool` | `tool-call` (below) | its line (below), opening onto its todo list, its diffs (`DiffViewer`, registry), its output, or else its command or input |
| `permission` | the `approval` of the tool call with the same `toolCallId`; a tool call of its own, from `params.toolCall`, when there is none | while pending, a card under the tool's line: the agent's options, in its order, by its names |
| `elicitation` | the tool call its `params.toolCallId` names — Claude Code's AskUserQuestion —, its `artifact`'s `form`, and its `approval` or its `interrupt` ("Forms"); a tool call of its own, titled "Asking for your input", when there is none | its box, in place of the tool's line |
| `plan` | `data` named `plan`: its `entries` | a "plan" line noted done/total, open, onto the entries |
| `user` with `from` or `as`, `report` | `tool-call` named `message`, a message received: `toolCallId` the element's id, `result` its text, `artifact` `kind` `message` and `message` — `from`, its writer's Workstream, none for Agora's; `as`; `text`; an earlier report's `outcomes`, the delegations it counts | its line (below), opening onto its writer and its text |

| `tool-call` field | From the `tool` element |
| --- | --- |
| `toolCallId` | `toolCallId` |
| `toolName` | `kind`, or `other` |
| `args` | `rawInput`, or nothing |
| `result` | `rawOutput`, or the text of its `content` blocks |
| `isError` | `status` `failed` |
| `artifact` | `title`, `kind`, `status`, `locations`; its `diff` contents, or else those of its permission's `params.toolCall`; `todos`, the entries of `rawInput.todos` that have a `content` |
| running | `status` `pending` or `in_progress` |

| `approval` field | From the `permission` element |
| --- | --- |
| `id` | its id |
| `options` | `params.options`: `optionId` → `id`, `name` → `label`, `kind` with its underscore turned into a dash (`allow_once` → `allow-once`, and likewise `allow-always`, `reject-once`, `reject-always`) |
| `optionId` | `answer.outcome.optionId`, once `answered` |
| `resolution` | `cancelled`, when its `status` is `cancelled`, or Agora answered it `cancelled` (a Cancel sent while it was pending) |

The line of a permission its delegator answered (its element's `as` `delegator`) carries `answeredBy`
`delegator` in its `artifact`.

| A tool's line | Rule |
| --- | --- |
| Label | The tool's title, without the shell an agent wraps a command in (`bash -lc '…'`). A title that is a bare name or a path becomes the action and the file: "Edit fizzbuzz.js" (`read` Read, `edit` Edit, `delete` Delete, `move` Move, `search` Search, `execute` Run, `fetch` Fetch). |
| Tone | Running (`pending`, `in_progress`): shimmer, coral marker. A permission pending: attention. `failed`: red. |
| Note | "waiting for you"; else the answer when it was not a plain allow-once ("allowed for the session", "rejected", "not answered"), or when its delegator gave it ("allowed by its delegator", "rejected by its delegator"); else "failed"; else, for a change, the lines added and removed. |
| Open | At first only while a permission is pending. |
| A delegate's | The line of a `spawn_agent`, or of a `send_message`, a `stop_agent` or an `answer_agent` naming a delegate — a line whose title is that tool's name alone, as a harness gives it (`mcp__agora__spawn_agent`, `mcp.agora.send_message`, `agora_stop_agent`), and whose answer names the delegate —: its label the delegate's title and harness — the harness its row gives; before that row, the one the call names, else the caller's, and none when the call names a role, whose card chose it —, a link to its Workstream; its note the delegation's state, read from the delegate's row: "waiting for you" — a question or a request pending there, or `waiting` —, "working", "idle", "failed", "stopped". A `delegate` line of an earlier contract is drawn the same. A `send_message` to `parent` and a `list_agents` are lines as any tool's. |
| A merge card's | A box of its own at its position (`merge.md`): the pull request's title as a link, `owner/name#number`, its state as the card says it, and one button, Merge, open only when the state is `ready`; then "Merging…", and "Merged" with the sha or "Not merged" with the reason; a card a message cancelled, "Cancelled". |
| An approval's | On the `spawn_agent` line it gates, open: the proposal — the delegate's role when it has one, harness, model, the rights beyond the caller's, the instructions — and one button, Approve; once settled, "Approved", "Refused" and the words, or "Expired before a decision". Matched to no line, the same box at the approval's position. |
| A question's | No line of its own: the whole message is one box — its title and its text, then at its foot, while pending, "waiting for you", a field for the note when the question allows one and the options, in its order, by their names, answered with Answer; once answered, the option and the note. The options answer the whole box. The box's border is coral while pending. No line about an agent. |
| A message's | A message received: "From", its writer — "Agora", or its Workstream's title, "another agent" when no row the thread reads gives it —, " · " and its first line, without the marks of Markdown that open a line or set its words: "From Review the change · All tests pass." Closed at first; opened: its writer, a link to its Workstream — none for Agora —, then its whole text as Markdown. An earlier delegation's report noted "a reminder", or its outcomes counted, "2 outcomes". In a fold as any tool's. |
| A sub-agent's | A `subagent` element (`log.md`, "Native sub-agents"), drawn as a delegate's line is: its label the sub-agent's title, a link to its sub-stream; its note its state: "working", "waiting for you", "idle", "failed", "cancelled". Out of a fold, as a delegate's. What its host refuses of a Cancel or an answer made in its sub-stream shows there, above the read-only line. |

#### Answering

Every card answers through assistant-ui: its button calls the part's `respondToApproval`, which checks
the answer against the part's `approval` and hands it to the runtime's `onRespondToToolApproval` ("The
connection point"). assistant-ui 0.15.23 draws no approval of its own (it gives the types and
`toolApprovalAcceptsText`): the cards are Agora's, as above.

| Card | Its part's `approval` | Settled |
| --- | --- | --- |
| A permission | As above, from the `permission` element. | The option chosen; `cancelled`. |
| A question | Its `options`, by dashed kind; `allowFreeform` true when the question takes a note. | `optionId` and `approved`; `text`, the note. |
| An approval, on its line or at its place | One option, Approve, `allow-once`. Matched to a line, it is that line's `approval`, over a permission of the harness's. | `approved` and `optionId` once answered; `approved` false once refused by a message; `resolution` `expired`. |
| A merge card | One option, Merge, `allow-once`. | `approved` and `optionId` once answered; `resolution` `cancelled`. |

#### Forms

A form an agent asks (`log.md`, "Requests") is one box: who asks, its message, its questions, and at its foot
the answer's controls, then its receipt. Its questions are its fields, each "Other" field folded into the
question it goes with — Claude Code's `question_<n>_custom`, a field Codex marks `_meta.codex.questionId` —,
in their order. What it holds decides how it is answered, on assistant-ui's two seams: an `approval`
where `display` can say it, else an `interrupt` that `resume` answers, as assistant-ui's `ToolApprovalDisplay`
says of a request its modes cannot express. The questions are drawn by assistant-ui's `OptionList` and
`QuestionFlow` (its registry's elements, Tool UI's Option List and Question Flow; copied into the client,
adapted: an "Other" field per question, a field for a text or a number, Decline, the text in the receipt).

| The form | Seam | Drawn | Its answer |
| --- | --- | --- | --- |
| One question of options, an "Other" field or not | `approval`, `display` `select`: its options, kind `_option`; `allowFreeform` with an "Other" field; `dismissible` | An `OptionList`, one choice, the "Other" field under it; Answer and Decline | `{ approved: true, optionId, text }`: the option and the text, as its fields' values; dismissed, `decline` |
| One text | `approval`, `display` `text`, `dismissible` | A field, Send and Decline | `{ text }`: its value |
| No field | `approval`, `display` `decision`, `dismissible` | Accept and Decline | `accept` with nothing; `decline` |
| One question of several options | `interrupt` `{ type: human }`; the message `requires-action`, reason `interrupt` | An `OptionList`, several choices, the "Other" field; Answer and Decline | `resume` with `accept` and the content, or `decline` |
| Several questions, a number, a yes/no | The same | A `QuestionFlow`, one step a question — a field for a text, a number held back until it fits its bounds, Yes and No for true or false —; Back, Next, Answer; Decline | The same |
| Declined by Agora (`declined`) | None | Why: a secret, which Agora's log would keep in clear; a question Codex asks without waiting; not a form | — |

| Settled | Shown |
| --- | --- |
| Accepted | The same component as a receipt — the options chosen, the text given, each question with its answer —, "answered", "answered by its delegator" when its delegator gave it. The `approval`: `approved`, the `optionId`, the `text`. |
| Declined | "declined", "declined by its delegator"; the `approval` `approved` false. |
| Cancelled — Agora's `cancel`, or the request `cancelled` | "not answered"; the `approval`'s `resolution` `cancelled`. |

| Bounds | Rule |
| --- | --- |
| A list | Its `minItems` and `maxItems`, exactly; required with no minimum, answered empty: `[]`. |
| A text | Its length in code points within `minLength` and `maxLength`; required and empty where its minimum allows it: `""`; optional and empty, left out. Its `format` and `pattern` are checked by Agora (`log.md`, "Requests"): the browser runs no pattern of an agent's. |
| A number | Within its `minimum` and `maximum`, an integer when it asks one. |

| Refused, or not delivered | Rule |
| --- | --- |
| The answer | RespondElicitation refused (`invalid_elicitation_content`, `stale_elicitation`…) or not reaching the server: `onRespondToToolApproval` rejects, so the part's `respondToApproval` does; for `resume`, which returns nothing, the box reads the outcome from Agora's context. |
| The box | Its controls back, the reason said under them, Decline and another answer open; no receipt. |
| The receipt | From the log's answer alone, as the projection gives it: `OptionList` and `QuestionFlow` show it from their `choice`, never from what was clicked. |

While a form waits, sending is closed: "Answer the question above."

#### Folded tools

Tool calls in a row fold under one trace line.

| A fold | Rule |
| --- | --- |
| What it holds | Adjacent tool calls, a message received among them, with the reasoning between them; at least two tool calls, a tool call alone keeping its own line. A text or a plan ends it. |
| What stays out | A tool call whose permission is pending, until it is answered; a delegate's line; a question; a form. |
| Open | Closed at first; only the person opens or closes it, whatever its tools do. Opened: each tool's own line, in order. |
| Label | Its tool calls counted by kind, in the order the kinds first appear: "3 commands, 2 reads". `read` read, `edit` edit, `delete` deletion, `move` move, `search` search, `execute` command, `fetch` fetch, a message received message, any other "other tool". |
| While it runs | A tool in it running, or its response running with nothing after it: shimmer, coral marker; its label the running tool's, or else its last tool's; its note its number of tool calls, "5 tools", then of messages received: "3 tools, 1 message". |
| Note | How many failed, then the lines added and removed: "1 failed · +12 −3"; nothing when there are neither. |

| Plan entry `status` | Shown |
| --- | --- |
| `pending` | an empty circle |
| `in_progress` | a turning circle |
| `completed` | a check, the text struck through |

### Diagrams

A fenced block whose language is `mermaid` is drawn as a diagram wherever the client shows Markdown: an agent's
text (`MarkdownText`) and the rest (`Markdown`: a message received, a delegate's text or a report, an approval's proposal). The
drawing is Pele's — `pele`, Obsidian's renderer of Mermaid's syntax, MIT, with no dependency —, through its lazy
entry: each diagram type's code is fetched the first time a block of that type is shown.

| Element | Rule |
| --- | --- |
| Drawn | An SVG in place of the code block: in an agent's text under the block's header, `mermaid` and Copy, which copies its source; elsewhere alone, in a frame. As wide as its column at most, drawn again when the column's width changes. No zoom, no export, no editing. |
| Not drawn | The block stays a code block while its closing fence has not come — a message still streaming —, while its type's code loads, and when Pele refuses its text: no type it knows, a syntax error, one of its limits (50,000 characters of source). Nothing says why, and nothing goes to the console. Whole and valid, it is drawn, the message still streaming or not: whether its fence is closed is a property of its code element (`data-fence`), which the renderers' memo compares, never its position alone. |
| Colours | The theme's, through Pele's variables (`--pele-*`) set from the theme's own: nodes `muted`, text `foreground`, lines `muted-foreground`, highlights `primary`, borders a mix of the foreground. Switching the theme recolours it without drawing it again. Colours the diagram sets itself (`style`, `classDef`) stay its own. |
| Safety | As the rest of the Markdown, which renders no raw HTML: a label is text, markup in it never an element; a `click` that calls a function is ignored; a link keeps Pele's schemes alone — `http`, `https`, `mailto`, `tel` —, never `javascript:`, `data:` nor `vbscript:`. Its SVG holds no script and no event handler. |

### Notices

A notice is a quiet line between the messages, red for a loss or a failure. No reason code reaches
the screen.

| `type` | Text |
| --- | --- |
| `session.opened`, `origin` `new`, the Workstream's first | "Session started with {harness}." |
| `session.opened`, `origin` `new`, after another | "New session with {harness}: the agent does not know the history above." |
| `session.opened`, `origin` an anchor | "Session restored with {harness}: the agent remembers the history above." |
| `session.opened`, `origin` an anchor, `catchUp` n | "Session restored with {harness}. The {n} exchanges since its last save go to the agent with your next message." |
| `session.opened`, `origin` `new`, `catchUp` n | "New session with {harness}. The {n} exchanges above go to the agent with your next message." With `catchUp` 0, after another: "New session with {harness}." Either count of one: "the 1 exchange … goes". With `omitted` m, before the final stop: " (the {m} exchanges before them left out for length)". |
| `session.ended`, reason `replaced` | "Another session replaced this one." Any other reason is not shown: the execution's own notice says it. |
| `execution.break` | "The connection to the sandbox was interrupted." Not shown when the next notice of the same execution is its loss or its end, which explains it. |
| `request.failed` | `response_timeout` "The agent did not answer in time.", `deadline_refused` "The sandbox's deadline could not be extended.", `transport_error` "A message could not reach the sandbox.", else "A request to the agent failed." |
| `execution.lost` | `adapter_exited` "The agent's process exited", "… exited with code {exitCode}" or "… was killed by {signal}" when the notice gives them, `agent_failed` "The agent stopped on an internal error", `claim_missing` "The sandbox disappeared", `claim_conflict` and `instance_changed` "The sandbox was replaced", else "The sandbox was lost"; then ". The history is kept." |
| `execution.failed` | `startup_failed` "The sandbox could not start", `restore_failed` "The saved session could not be restored", `anchor_missing` "The saved session was not found", `credentials_refused` "The agent's credentials were refused", else "The execution could not start"; then "." |
| `execution.ended` | "The sandbox has ended", then its cause (`executions.md`, "How an execution ended"): `bound_reached` ": it reached its time bound during the turn"; `lease_expired` ": its lease expired after the turn", `turn` `running` "… during the turn, not renewed", `none` "… before any turn"; `adapter_exited` ": the agent's process had exited with code {exitCode}", "… had been killed by {signal}", or "… had exited"; `agent_failed` ": the agent had stopped on an internal error"; `oom_killed` ": its Pod was killed for lack of memory (OOMKilled)"; `pod_gone` ": its Pod was gone before its deadline", its `pod` in brackets when given; `stopped` ": it was stopped"; `not_obtained` ": it was never obtained"; `unobserved` ": its claim was gone before Agora could see why"; no cause, or one unknown, nothing; then "." |

Harnesses are named as people name them: `claude-code` Claude Code, `codex` Codex, `opencode`
OpenCode, `antigravity` Antigravity, `mock` Mock agent; another by its own name.

## The screen

The elements follow assistant-ui's base skin, as its home page shows it: a 3rem bar across, a 16rem
sidebar, a thread column of 42rem, hairline borders, no shadows, 13 px controls and 15 px messages.
The colours are the first Agora's: cream, coral and a warm near-black, with its dark mapping. The
theme follows the system until the user toggles it, from the account's menu ("Accounts"); the choice is
remembered in the browser.

| Area | Element | Component |
| --- | --- | --- |
| Sidebar | The brand: the first Agora's mark, a coral colonnade, thinner in the dark; "Agora" in Newsreader | **ours** |
| Sidebar | **New workstream**: the draft at `/`; **Search**: 250 ms after the last key, the Workstreams whose title or exchanges hold the text — sub-streams included —, the most recently changed first, each a row of the list with the latest matching line of its exchanges under its title — from the word before the text, the text marked —, replace the list until the box is empty | **ours** |
| Sidebar | The account, at its foot ("Accounts") | **ours**, the account after assistant-ui's demo `SidebarAccount` |
| Sidebar | The list: roots only, Today, Yesterday, Previous 7 days, Older, by `changedAt`, which counts what happens under a root; the next 50 older rows when its end comes into view; a root with sub-streams has a chevron and is folded at first — folded, "waiting for you" while anything under it waits, else how many have an execution, else how many it holds; unfolded, its sub-streams below it, indented, each a row of the list, folded in turn; the line of the open Workstream unfolds by itself; a Workstream in `none` left out unless open, a parent of the one open, or a question or a request of its or under it waits; a dot for `starting` (coral, pulsing), `ready` (green), `interrupted` (amber), `lost` and `failed` (red); "waiting for you", in coral, in place of the dot while a question or a request of its waits (`log.md`, "The Workstream view") | **ours** |
| Header | Title; in a sub-stream, its parents before it, each opening its Workstream; its role, when it has one, then harness · state label; **Stop** while an execution runs and is not stopped; "reconnecting to the server" while the stream is offline; in the top-right corner, the limits' gauge, opened: every subscription's windows | **ours** (Radix popover) |
| Sidebar, header, composer | A native sub-stream: in the sidebar, a row among its parent's sub-streams, its title after a small "sub-agent" mark, a coral, pulsing dot while `working`, "waiting for you" while `waiting`, a red dot for `failed`, none otherwise; in the header, its parents, its title, its harness · its state label, **Cancel** while its turn is in progress and `native.cancel` is true, never **Stop**; no composer and no picker, the read-only line in their place | **ours** |
| Thread | Container, scrolling, scroll to the bottom | `ThreadPrimitive` |
| Thread | A draft: the mark, and "What shall we work on?" in Newsreader, over the composer | **ours** |
| Thread | User message, on the right in a bubble, with its turn's note | `MessagePrimitive` (**ours**) |
| Thread | A user message's attachments, above its bubble; an image opened whole | `Attachment` (registry), adapted: a Radix dialog, no avatar |
| Thread | Response, bare on the page, its parts grouped by `MessagePrimitive.GroupedParts` — tools in a row folded, consecutive reasoning together —, the turn's failure under it; Copy under the last, and on hover under an earlier one, floating in the gap below it: nothing moves | `MessagePrimitive` (**ours**) |
| Thread | Notice, for `system` messages | **ours** |
| Composer | Input, Send, Cancel; a spinner while a message waits for the Session of the execution it starts | `ComposerPrimitive` |
| Composer | Above it, the messages waiting, each with its cross | `ComposerPrimitive.Queue`, `QueueItemPrimitive` |
| Composer | The paperclip, and the attachments' tiles above the text | `Attachment` (registry), adapted |
| Composer | The harness picker, inside, when sending starts an execution; else the harness's name | **ours** (Radix menu) |
| Composer | The model picker, with the effort, beside it | **ours** (Radix menu) |
| Composer | The role picker, after the model, while the Workstream has had no execution | **ours** (Radix menu) |
| Composer | The access picker, after the model | **ours** (Radix menu) |
| Composer | The context's ring beside Send; opened, the context alone | `ContextDisplay` (registry), adapted: a popover |
| Composer | The commands, over the composer while it starts with `/` | **ours** |
| Composer | Above it: a refusal; the uncertain turn's banner (**Cancel the turn**, **Stop the sandbox**); why sending is closed | **ours** |

A Workstream opens on its last message, as **Scroll to the bottom** leaves it, whether from the list,
from another Workstream or by its address. It stays there while it catches up, unless the user scrolls; it
has caught up once the messages the catch-up brought are shown, however late a slow device shows them.

Registry components kept: `MarkdownText`, `DiffViewer`, `ContextDisplay`, `Attachment`, and the `surfaces` helpers. Every string is
in English.

## On a phone

The client installs on a phone's home screen: a manifest and a 180 px icon name it Agora and open it
at `/` in a window of its own. It asks iOS for an opaque status bar (`default`), coloured like the
page — the toggled theme's, even against the system's — so that nothing of the page passes under it;
a translucent bar would have iOS 26 blur the page's top. iOS reads these tags once, when the icon is
added: an icon added before them keeps its old frame until it is removed and added again.

iOS 26 colours its status bar and Safari's bars after the page, not the `theme-color`: the fixed or
sticky element it finds at each edge, whose background it reads again as it changes, except one that
covers the whole screen, whose first colour it keeps for good. The screen's frame covers it, and so
does the open list of Workstreams; each edge therefore has an element of its own, in the page's colour:
the header at the top, and on a phone a strip at the bottom, under the home indicator. The theme is set
before the first paint, so the first colour is already the theme's.

The screen covers the whole display and keeps clear of its edges: the composer stays above the home
indicator. A phone's keyboard covers the page without resizing it, so the screen follows the visual
viewport: it fills what the keyboard leaves, and the composer rests on the keyboard, the home
indicator's margin dropped while it is up.

The composer's pickers are the same as on a wide screen ("The pickers"): three marks and the model's
name, which fit at 390 px; each value stays in its list, its tooltip and its accessible name.

Below 40rem the header keeps the title and the state, not the role nor the harness, and **Stop** is its icon. On a
touch screen the composer's controls are 36 px high, and the search field's text is 16 px, under
which iOS zooms the page in to type.

A touch screen's keyboard comes up with the focus, over half the thread. There the composer waits to be
touched: it never takes the focus itself, whether on opening, on **Scroll to the bottom** or as a turn
starts. With a mouse or a trackpad, it does.

## Outside this contract, already available

| Future need | Existing component |
| --- | --- |
| Switch model or mode | `ModelSelector` (registry) |
| Slash commands (ACP `available_commands_update`) | `ComposerTriggerPopover` (registry) |

What each registry element can receive from ACP is in `assistant-ui-elements.md`.

## Acceptance cases

| ID | Case | Expected |
| --- | --- | --- |
| U1 | A Workstream's objects read from zero, then again from its cursor | The same messages, in position order; commands disabled before `snapshot-end`. |
| U2 | A turn saved, in progress, then done | A "queued" note and an empty running response; then running; then complete, its text and reasoning in order. |
| U3 | An uncertain turn | The "uncertain" note; the response incomplete with its explanation; sending closed; Cancel targeting that turn and Stop offered. |
| U4 | A permission pending, answered; another pending when its turn is cancelled | The approval on its tool call, its options with dashed kinds; sending closed, "Answer the permission request above."; then the option answered; then `resolution` `cancelled`. |
| U5 | A tool through its updates, an edit with a diff, a plan | One tool call, merged, with its title, result and error; the diff; the plan's statuses mapped. |
| U6 | A `reset` in the stream | The objects cleared, the complete state applied, no message twice. |
| U7 | A command refused | Its reason shown; the objects unchanged. |
| U8 | The stream cut, then back | Opened again from the last cursor; no change skipped or applied twice. |
| U9 | An execution ended with an anchor, then a message | Create with the pool alone; the view's `continuation` names the anchor; nothing said before sending in its harness, every exchange as text in another; the restored Session's notice follows. |
| U10 | Each notice type | Its text, with its harness; a Session's end not shown unless replaced, nor a break its execution's loss follows; no reason code. |
| U121 | An execution's end with each cause; a loss `adapter_exited` with an exit code, a signal, neither; an end with no cause, or one unknown | Each cause's words after "The sandbox has ended: "; "The agent's process exited with code 3.", "… was killed by SIGKILL.", "… exited.", each then "The history is kept."; "The sandbox has ended." for the last two. |
| U11 | Each Workstream state | Its label, whether sending is open and starts an execution, and why it is not. |
| U12 | A real claude-code history: files written and edited, each after a permission | Each change's line labelled with its action and file, its diff taken from its permission, the lines added and removed; each permission answered. |
| U13 | Real codex and opencode histories: shell commands, some failing, a todo list, reasoning | Commands without their shell; the failures marked; the todo list as entries; the reasoning kept. |
| U14 | Workstreams changed today, yesterday, this week, before, and two with no entry; one of them read twice, by the stream and by a page | Grouped by day; those with no entry left out unless open; a search keeps the titles that contain it; the one read twice listed once, as last changed. |
| U15 | `waiting` elements, one `first` the Workstream's execution in `starting`, one of another execution; then that execution `ready`; then one `returned`, `first` the Workstream's execution, and one `first` an earlier execution | The first in the thread, "waiting for the sandbox" and a running response, not above the composer; the other above the composer; `ready`: both above the composer. The `returned` one of the Workstream's execution given back, its text and blocks; the earlier one not. |
| U16 | In a browser, **New workstream** from an open Workstream, then Back | The draft at `/`, the greeting, no message of the other; Back: that Workstream and its messages. |
| U17 | In a browser, two Workstreams switched in the list | Each shows its own messages only; the open one marked in the list. |
| U18 | In a browser, a first message from the draft | Nothing on the server before it; then one Create carrying the message and no Write; the message at once, "waiting for the sandbox"; the address `/w/{id}`, the agent's answer, the Workstream in the list. |
| U19 | In a browser, a permission | The card with the agent's options; sending closed with its reason; Allow: the agent goes on, the card gone, sending open again. |
| U20 | In a browser, a reload on a Workstream | The same messages, each once. |
| U21 | In a browser, **Stop** | The state `stopped`, **Stop** gone, sending closed with its reason. |
| U22 | In a browser, the theme toggled from the account's menu, the page reloaded, then another browser | No theme button in the header; without the proxy's identity, the account "Account", opened: the item **Dark theme** on the light page, no **Light theme**, no **Sign out**; dark once picked, still dark after the reload, the item then **Light theme**; light in the other. |
| U23 | In a browser, a Workstream whose execution ended, then a message | Its harness noted "continues its saved session"; the restored Session's notice; the agent recalls the earlier message. |
| U24 | In a browser, a tool with a diff | Its line labelled with its action and file, noted with the lines added and removed; opened, the diff. |
| U25 | A Session's settings: claude-code's, codex's and opencode's | The model's options without `default`, by name, the current one marked; the effort's likewise; no mode offered. |
| U26 | Commands, then `/re` typed | All listed, then those whose name starts with `re`; choosing one gives `/{name} `. |
| U27 | In a browser, a model and an effort picked in the draft, then a first message | The Create carries them; the picker shows them once the Session is ready. |
| U28 | In a browser, another model picked in an open Workstream | Configure sent; the picker shows the new model once answered. |
| U29 | In a browser, `/` typed in the composer | The Session's commands listed; one chosen with Tab, one with Enter: `/{name} ` in the composer, the list gone, nothing sent; sent: the agent receives it. |
| U30 | A catalogue with a pool kept for the tests; an ended Workstream of that pool; one whose pool is gone with an older image | The pool not offered; the ended Workstream's harness offered first is another; the other's, a pool of its harness. |
| U31 | Offered `github:o/a:write`, `github:o/b:read`, `vault:write`, `internet`, `kubernetes:read`, `agora:delegate`, `github:o/c:review`, `agora:read` and `previews`; GitHub's states with none, all, `o/b` alone, a narrower level; the key's name; `vault:read` alone offered; nothing offered | Internet, GitHub giving `github:o/a:write`, `github:o/b:read`, `github:o/c:review`, "o/a, o/b (read), o/c (review)" under it, covering each level up to the one offered; vault giving `vault:write`, covering its read; k8s; agora; `agora:read`; `previews`. GitHub off, on, partly, partly. "No access", "Internet", "Internet, GitHub, agora", "GitHub (partly), vault". vault giving `vault:read`. No entry. |
| U32 | Offered two repositories, `internet` and `vault:write`: GitHub on, then off, with `internet` granted; GitHub on with `github:o/a:read` granted; vault on with `vault:read` and `github:x/y:read`; the Internet off with `agora:delegate` | The whole set each time: both repositories and `internet`, then `internet`; both repositories at their widest and `internet`; `vault:write`, then `github:x/y:read` kept; `agora:delegate`. |
| U33 | An ended Workstream whose execution had profiles, a message sent; one whose execution had none; a draft, `internet` offered or not | The Create carries its `profiles`; another chosen before sending: those instead. The one without: none, `internet` not added. The draft: `internet` when offered, nothing when not, nothing once turned off. |
| U34 | In a browser, `internet` offered with two repositories and `agora:delegate`, GitHub ticked in the draft, then a first message | "Access: Internet" on the key, the Internet on in the menu; GitHub one line, "owner/a, owner/b (read)" under it, off, no level anywhere; ticked: "Access: Internet, GitHub"; the Create carries `github:owner/a:write`, `github:owner/b:read` and `internet`; the key names them once the Session is ready. |
| U35 | In a browser, GitHub then agora ticked in an open Workstream | A Scope for each, with the whole set — both repositories and `internet`, then `agora:delegate` too —, the menu open between them; the key names them at once, and still once the view has them. |
| U36 | In a browser, a Workstream whose Pod ended without its anchor, then a message | Before sending, "No saved Mock agent session: the 1 exchange above goes to the agent as text."; sent, the new Session's notice says so; the prompt carries the exchange, then the message; the user's message shows the message alone. |
| U37 | In a browser on a phone's screen (390 × 844, touch, a 34 px home indicator), a draft whose pool offers models and efforts, the Internet switched off, GitHub ticked; then the same draft on a wide screen | Narrow and wide alike: the harness's mark, "mock-large · high", a person and the key, no text beside the marks, no arrow, no picker cut; the key coral with the Internet on by default, not once it is off, coral again with GitHub; each list opened below its trigger; the composer 34 px above the bottom. |
| U38 | In a browser, the page's home-screen tags and files; then the theme toggled from the account's menu against the system's | The manifest (Agora, standalone, from `/`) and the 180 px icon served; an opaque status bar asked; the page covering the display; the status bar's colour the page's, then the toggled theme's. |
| U39 | In a browser on a phone's screen, a draft, then a Workstream opened from the list, the theme toggled in each from the account's menu in the list's drawer, the drawer closed after; then the page loaded without its client | No theme button in the header; at the top and the bottom, the edge element as WebKit finds it is not one covering the screen and has the page's colour, the toggled theme's each time; the list open, the one covering it; the page without its client already in the theme picked. |
| U40 | In a browser on a phone's screen, two Workstreams taller than it: one opened from the list, the other from it, the first by its address; scrolled up, then **Scroll to the bottom**; on another phone, nothing kept and the network slow, the first from the list; then on a wide screen with a mouse | Each opened on its last message, the composer not focused; nor after the button. Wide: the composer focused on opening. |
| U41 | In a browser, a Workstream answered, then reloaded | Kept in the browser once read whole; reloaded, read with `EventSource` from that cursor, not from zero. |
| U42 | A view with the agent's context, malformed ones; accounts read, failed, never read with a reason, with neither, of a profile without a provider's name, with a billing period alone, not read yet; windows starting again in minutes, hours, days, or past | The context, or none; every account with windows or a reason, in order, named Claude, Gemini, ChatGPT, Xiaomi MiMo, z.ai or its profile, a billing period alone shown, none with neither nor before the read; the fullest window of them all, a billing period's too, 0 without any; "5-hour", "Weekly", "Billing period"; "45m", "2h", "2h 10m", "3d", "3d 4h", nothing. |
| U43 | In a browser, `GET /api/limits` giving Claude's account 72 % used in its 5-hour window, ChatGPT's, `pro`, 40 % in its week, z.ai's failed after a read, an account with neither, and the pool drawing from none of them: a draft, the page opened; the gauge clicked, then a Workstream whose agent reports 150k of a 200k context; then nothing but an account with neither; then a phone's screen | Read once on opening, again at each opening of the gauge; the gauge in the header's corner, amber, in the draft and in the Workstream; opened: Claude, ChatGPT `pro`, z.ai, each window's name, percentage, "resets in …" and bar, z.ai's dimmed with "Not updated since HH:MM", no fourth section; nothing beside Send in the draft. In the Workstream, the ring at 75 % beside Send, opened: "75% of the context", "150k / 200k", no account. With no account worth showing: no gauge. On the phone: the gauge in the header, the title whole beside it; opened by a touch, the popover within the screen. |
| U44 | In a browser, `internet` offered: a draft; the Internet switched off, GitHub ticked, a first message; then the Internet switched on in the open Workstream, and a message | The menu lists Internet, GitHub, agora; the Internet on, then off, the menu still open; the Create without `internet`; switched on: shown at once, **Scope** with the repositories and `internet`; "Internet, GitHub" once the view has it. |
| U45 | Files for an agent accepting images and embedded resources: an image, a UTF-8 text file, one with a NUL, one over 256 KiB, one not UTF-8; then images alone, nothing, or not known; a prompt of text and two attachments; a `user` element of text, an image, an embedded resource, a resource link and an audio block | The image an image; the text file a resource with its name, type and text; the others refused with why; images alone: the text file refused; nothing or not known: no paperclip. The prompt: the text block, then the attachments in order. The message: its text, and four attachments — the image's, the resource and the link by their `uri`, the audio by its type. |
| U46 | In a browser, a draft whose agent accepts images and embedded resources: a 3000 × 2000 PNG and a Markdown file attached, then a binary file; a first message sent; the page reloaded | The paperclip; two tiles; the binary refused, "{name} can't be attached: …"; the Write's prompt: the text, a JPEG 2048 px wide, the Markdown as a resource with its name and text; the agent saying it received them; reloaded, their two tiles above the bubble, the image opening whole. |
| U47 | A question pending, then answered with an option and a note | An `assistant` message at its position, `requires-action`: the title in bold and the text; the `question` part, its approval the options, none chosen. Answered: `complete`, the approval its option, the line's note the option and the note. |
| U48 | A question pending on a Workstream with no execution, then answered | Sending closed, no execution offered, "Answer the question above."; once answered, sending open and starting an execution. |
| U49 | The list with a Workstream in `none` whose question is pending | Listed, though not open; once answered, left out again. |
| U50 | In a browser, a question pending on a Workstream opened by its address; a note written, an option chosen | One box holding the title, the text, "waiting for you", the note's field and the options; "waiting for you" in the list; "Answer the question above."; chosen: Answer sent with the option and the note, the field and options gone, the box's foot noting them, sending open. |
| U52 | In a browser, the proxy's identity: a Workstream of the person's, one of someone else's; the account opened | The person's e-mail at the sidebar's foot; opened, **Dark theme** and **Sign out** alone, the latter to `/oauth2/sign_out?rd=%2F`; the list the person's one Workstream. |
| U53 | In a browser, 60 Workstreams; the end of the list scrolled into view | The 50 most recent first; then the 10 older below them. |
| U54 | In a browser, a Workstream of the list changed by another client; the network watched for 15 seconds | It moves to the top without a reload; no request fetches the list again whole. |
| U55 | In a browser, the title of a Workstream not loaded typed in Search, in another case; then the box emptied | That Workstream listed; emptied, the list as before. |
| U56 | In a browser, a root with sub-streams, one two levels down waiting for the person; the root unfolded, then the first sub-stream | Folded: a chevron and "waiting for you"; unfolded: its sub-streams indented below it; the first's own sub-stream behind its chevron, then below it. |
| U57 | A sub-stream under a folded root asks a question, from another client | The root moves to the top and shows "waiting for you", without a reload. |
| U58 | A sub-stream two levels down opened by its address | Its line unfolds in the list; the header shows its two parents before its title, each opening its Workstream. |
| U88 | In a browser, a Workstream whose agent announced two sub-agents, one working, one asking a permission; its root folded, then unfolded | Folded: "waiting for you"; unfolded: both rows under it, each after its "sub-agent" mark, the first with the working dot, the second "waiting for you". |
| U89 | In a browser, that Workstream's thread | One line for each sub-agent at its announcement, with its title, a link to its sub-stream and its state; none of their text or tools; the model picker and the context's ring the Workstream's own. |
| U90 | In a browser, a native sub-stream opened: working, `cancel` advertised; then idle; one that advertises none; one with no task | Its parents in the header, its task a line "From" its parent's title, its text and its tools; no composer, "Read-only: a sub-agent of …"; **Cancel**, which sends Cancel to its host for its turn; then "idle", no **Cancel**; never a **Cancel**; its response alone. No **Stop** and no picker in any. |
| U91 | In a browser, a permission pending in a native sub-stream; an option chosen | Its card in the sub-stream's thread; RespondPermission sent to its host with that request; the option answered. |
| U92 | In a browser, roles offered: a draft nothing was picked in, a role of another harness picked; a draft whose harness and model the person picked, then a role picked; then **No role** | The first: the card's harness, model and effort on their pickers, its `access` granted beside the Internet. The second: the person's harness and model as they left them, the card's `access` granted. **No role**: what the card had set back to the draft's own, the person's choices kept. |
| U93 | In a browser, `lead` picked in a draft, a first message sent | The Create carries `role`, the card's settings and the profiles shown; the Workstream opens with no role picker, its header naming the role before the harness. |
| U94 | In a browser, a Workstream started with a role: a second message; its execution ended, then a message | Neither Create nor Write names a role; the header names it still. |
| U95 | In a browser, no role offered; a Create refused `unknown_role` | No role picker; the message back in the composer with the reason. |
| U96 | In a browser on a phone's screen, roles offered, one picked; then wide | A person alone, coral once picked, narrow and wide; the role's name in its menu, its tooltip and its accessible name ("Role: lead"); the card's model · effort on the model picker; no picker cut. |
| U97 | In a browser, a model picked in a draft, a role with it, a first message sent, then New workstream; a role picked there; in a draft nothing was picked in, an effort changed while a card's model and effort show, then **No role** | The model as the person left it on the new draft, **No role** on its role picker; the role picked: its card's model not set over the person's. The model with its effort the person's from the change on, kept with **No role**. |
| U59 | In a browser, a word said only in an exchange of a Workstream not loaded, and far into a long one of a sub-stream's, typed in Search; then the box emptied | Both listed, each with the line that holds the word under its title, from the word before it, the word marked; emptied, the list as before. |
| U61 | An approval pending on that line; Approve | The proposal and one button; the list's row "waiting for you"; after Approve, "Approved" and the delegate working. |
| U62 | An approval pending; the person writes "use the read-only rights" | Sending open while the turn runs, the composer saying "Write to refuse, or to ask for a change"; once sent, "Refused" and the words on the line; no new turn. |
| U63 | An approval left unanswered | "Expired before a decision" on its line. |
| U64 | A delegate's Workstream opened | Its first message no bubble of the person's: a line of its response, "From" its delegator's title; opened, a link to the delegator. |
| U65 | In a browser, an agent's `spawn_agent` within its rights, its delegate working, then its last message of 10,000 characters | The line names the delegate and links to its Workstream; "working", then "idle"; the message a line "From" the delegate's title, closed, then the agent's answer; opened, whole. |
| U67 | A turn saved, then in progress; then uncertain; a permission pending | Sending open and the turn running, the model and access pickers closed; then sending closed, as U3 and U4. |
| U68 | A turn with a `steered` `user` element between an agent's text and its next; one with that element before any text | `user`, `assistant`, `user`, `assistant`, by their ids, the first `assistant` `complete`, the last with the turn's status, no note under the second `user`; the other: no empty `assistant` before it. |
| U69 | `waiting` elements: two waiting, one sent, one retracted | Two queue items, in position order, with their text; removing one sends **Retract** with its position; `enqueue` and `steer` send **Write** with `mayWait`. |
| U70 | In a browser, an agent taking messages into its turn, a turn running: a text typed, then sent with Ctrl+Enter or ⌘+Enter | **Cancel** alone, then **Send** beside it once typed; the message in the thread above the rest of the response; nothing left waiting; **Cancel** still offered until the turn ends. |
| U71 | In a browser, an agent that does not, a turn running: two messages sent, the first retracted | Both above the composer, oldest first; the cross takes the first away, never sent; at the turn's end the second's turn. |
| U72 | In a browser, an agent that takes no message into its turn, as opencode: a message waiting, then **Cancel** | "These go with your next message."; nothing goes; a next message sent: the first's turn, then its own. |
| U73 | In a browser, a Write refused during a turn; a first message whose Create is refused | Its reason above the composer; the text back in the composer; likewise. |
| U74 | In a browser, a turn running: `/` typed, Escape; then Escape again | The commands hidden, the turn going on; then the turn cancelled. |
| U75 | In a browser, a message with an attachment sent during a turn, then taken back | One line above the composer, its attachment counted; no message of it in the thread; taken back, gone, and never sent. |
| U76 | A delegate's message sent into its delegator's running turn; one of Agora's; one waiting | Each a line of the response at its place, the first "From" the delegate's title, the second "From Agora", the response not split and going on under them; the third above the composer, saying who wrote it. |
| U77 | The real histories of the three harnesses; a permission pending, then answered; a `spawn_agent` line, an approval, a question | Each run of tools between two texts, the reasoning in it, one fold, with its count, its label by kind and its note, its failures counted; the permission out of its fold until answered; the `spawn_agent` line, the approval and the question out. |
| U78 | In a browser, a turn with tools in a row, a text between them, one asking a permission, one running; then a tool alone | While the permission is pending: two folds, closed, each with its label and note, the texts between them, the tool that asks outside them with its card. Answered: in its fold; while the last tool runs, the fold says its label and "4 tools", closed. Once done: the label and note of the whole; opened, each tool's line in order, one opening onto its diff. The tool alone: its own line, no fold. |
| U79 | In a browser, a `user` element of text and a JPEG whose `data` is a file reference; the image opened | One tile, its image read from `/api/files/<sha256>?type=image/jpeg`; the same address opened whole; no base64 in the thread received. |
| U80 | In a browser with a mouse or a trackpad (`any-pointer: fine`), an open Workstream: a line typed, Shift+Enter, another line, then Enter; a line, then Ctrl+Enter; another, then ⌘+Enter | Shift+Enter: both lines in the composer, nothing sent; Enter: one message of the two lines, the agent's answer, the composer empty. Ctrl+Enter, then ⌘+Enter: each sent, the agent's answer, the composer empty. |
| U81 | In a browser with a mouse, two exchanges: the first response hovered, then its Copy, then neither | Copy under the last response; none under the first until hovered; hovered: its Copy in the gap below it, above the next message, which has not moved; on Copy, still shown; left, gone; the next message never moved. |
| U82 | In a browser, two Workstreams: a file attached and a text typed in one, the other opened from the list, a text typed, **New workstream**, a text typed; then each opened again; then the draft's text sent; then the first's sent; then the other reloaded | The other and the draft opened with an empty composer and no attachment, the other still none once its view is known; coming back, each with its own text: the first's with its attachment, the other's, the draft's. The draft's sent: the new Workstream's composer empty, and the draft's after **New workstream**. The first's sent: its prompt holds the file. Reloaded: the composer empty, no attachment. |
| U83 | In a browser, two Workstreams: a message sent in one, refused once the other has been opened from the list; then the first opened again | In the other: its composer empty, the reason not said. The first: the message in its composer, the reason above it. |
| U84 | A thread holding a `send_message` and a `stop_agent` naming a delegate, a `send_message` to `parent`, a `list_agents`, a `delegate` line of an earlier contract, and a command whose text names `spawn_agent` and whose output quotes its answer | The first two and the earlier one as a delegate's line, each with its title, its link and its state; the others as any tool's line. |
| U85 | In a browser, a first message sent from the draft, its Workstream left before its Session opens for one whose execution has ended, a message sent there | One Create each, carrying its message, and no Write; the first one's message goes while the other Workstream is on screen; both answered, each in its own. |
| U86 | In a browser, a first message, the page reloaded while its execution starts | The message in the thread again, "waiting for the sandbox", the response "starting {harness}", a spinner in place of Send; then the agent's answer. |
| U87 | In a browser, a first message with a text file attached, its Pod never starting, its execution ended at its deadline; the page reloaded; sent again | "The sandbox could not start. Your message is back in the composer."; the text and the file's tile back in the composer, the message no longer in the thread; after the reload, the same; sent again: one `session/prompt` holding the text and the file. |
| U99 | The messages of a question taking a note, an approval at its place and on the `spawn_agent` line it gates, a merge card, each pending then settled; the line of a permission its delegator answered | Each part's `approval`: the question's options by dashed kind and `allowFreeform` true, none for a question taking no note; answered, its option, `approved` and the note as its `text`. The approval's one option `approve`, `allow-once`; answered, `approved` and `approve`; refused, `approved` false; expired, `resolution` `expired`; on its line, the line's `approval` its own. The merge card's one option `merge`; answered, `merge`; cancelled, `resolution` `cancelled`. The permission's line: `answeredBy` `delegator`, its option. |
| U100 | A Workstream's view with a `request`; a row in `none` with one, then with none | The view's `request`; listed, then left out. |
| U101 | In a browser, a delegate whose agent asks a permission, its delegator's Workstream open | The delegate's line "waiting for you"; Agora's message, a line "From Agora", opened saying the request's number, the tool call and its kind, each option and `answer_agent`; the delegator's row "waiting for you"; unfolded, the delegate's row "waiting for you"; opened, its card. |
| U102 | In a browser, the delegator's agent calling `answer_agent` on that request | Its line naming the delegate, neither line of it "waiting for you"; in the delegate's thread no card, the agent's answer, its line "allowed by its delegator", folded with its task, "1 message, 1 edit". |
| U103 | The forms of the real adapters, as the mock agent sends them: Claude Code's one question, its multi-select, its two questions, an MCP server's integer and yes/no; Codex's one question, its text, its two questions, its secret; then settled | One question: on its tool line, `approval` `select`, options `_option`, `allowFreeform`, `dismissible`, `requires-action` `tool-calls`; its answers' contents, its dismissal `decline`. Codex's: its question, required, "None of the above", its note folded. The text: `approval` `text`. The others: `interrupt` `human`, `requires-action` `interrupt`; their questions in order, each with its "Other" field; their contents, a number checked against its bounds. Accepted: `approved`, `optionId`, `text`; declined: `approved` false; cancelled: `resolution` `cancelled`. The secret: `declined` `secret`, no interrupt, no question waiting. The part's form by its `toolCallId`; "Answer the question above." |
| U104 | In a browser, Claude Code's AskUserQuestion with one question; an option chosen and a note typed, then Answer | One box: "Mock agent asks you.", "waiting for you", the question, its options with their descriptions, "Other", Answer and Decline; "Answer the question above.". The agent given that option and that note; the box a receipt: "answered", the option, "Other: " and the note, no button. |
| U105 | In a browser, Claude Code's AskUserQuestion with two questions; the first answered by an option, the second by two and a typed answer | A Question Flow, "1 of 2" then "2 of 2", Next then Answer; the agent given each; its receipt, each question with its answer. |
| U106 | In a browser, one multi-select question; an MCP server's form of an integer from 1 to 5 and a yes/no, 9 then 3 typed; Codex's one text | An Option List, its option checked, then Answer: the agent given it. A Question Flow: Next held back at 9, open at 3; Yes; the agent given `3` and `true`. A field and Send: the agent given the text. |
| U107 | In a browser, Codex's form with a secret field | Its box: "Agora declined it:" and why; no field, no button; the agent told `decline`. |
| U108 | In a browser, Codex's question with options, then Decline | Answer held back until an option is chosen; Decline: the agent told `decline`; its box "declined". |
| U109 | In a browser, a delegate's agent asking a form, its delegator's Workstream open; the delegator's `answer_agent` with its content | Agora's message: `a form.`, `Asked:`, each field with its kind and options, `answer_agent`. Answered: in the delegate's thread, the agent given that content, the box a receipt, "answered by its delegator". |
| U110 | The bounds of a list, a text and an empty answer: a list of `minItems` 2, `maxItems` 3; a required list with no minimum; a required text with no minimum, one of `minLength` 2 and `maxLength` 3 counted in code points, an optional one | The list's step held back at one option chosen, open at two, never a fourth; the required list answered empty, `[]`; `""` for the required text left empty; a two-emoji text fits, one of four letters does not; the optional text left out. |
| U111 | In a browser, RespondElicitation answered 503 once, for a select, then for a Question Flow; then answered again | Each time: the reason said in the box, its controls back — Answer, Decline —, no receipt; then accepted: the agent given the answer, the receipt. |
| U112 | A delegator's turn running a command, a delegate's last message and one of Agora's sent into it, then the agent's text; turns opened by a delegate's last message, by one of Agora's, by an earlier delegation's report; a delegate's task from its delegator; a native sub-stream's task; one of Agora's beside a `spawn_agent` line; the person's message sent into a turn | Each message received a `tool-call` part named `message` at its place in its turn's `assistant` message — its writer, `as`, its text whole; Agora's no writer; the report its outcomes —, no `user` or `system` message of its own, the response not split; its line "From" its writer, " · " and its first line without the marks of Markdown; the command and the two messages one fold, "1 command, 2 messages", "1 tool, 2 messages" while it runs, the text after it out of it; alone, or beside the `spawn_agent` line, its own line. The person's message a `user` message splitting the response, as in U68. |
| U113 | In a browser, a delegator running a command while a delegate's turn ends and the person stops another delegate | Both waiting above the composer while the command runs, which keeps its own line. Once it ends, both after it in one fold, closed: while the response runs on, the last one's line and "1 tool, 2 messages"; once done, "1 command, 2 messages"; opened: the command's line, then "From" the first delegate's title and its first line, and "From Agora" and its first line, each closed; the first opened: a link to that delegate and its text. The agent's text after the fold, outside it. |
| U114 | In a browser, a delegate's last message written in Markdown, its delegator idle | No fold: its own line, closed, "From" the delegate's title and its first line; opened, a link to the delegate and its text as Markdown — bold, code —; then the agent's answer. |
| U115 | In a browser on a phone's screen, a touch screen alone (`(pointer: coarse) and (not (any-pointer: fine))`), an open Workstream: a line typed, Enter, another line, then **Send**; a line, then Ctrl+Enter; another, then ⌘+Enter | Enter: both lines in the composer, nothing sent; **Send**: one message of the two lines, the agent's answer, the composer empty. Ctrl+Enter, then ⌘+Enter: each sent. |
| U116 | In a browser on a touch screen with a fine pointer too (`any-pointer: fine`), as an iPad with a Magic Keyboard: a line typed, then Enter | Sent, as with a mouse: the message, the agent's answer, the composer empty. |
| U117 | In a browser with a mouse or a trackpad, a text typed: Enter during an IME composition (`isComposing`); Enter as Safari sends the one that confirms it, `isComposing` false and keyCode 229; then a plain Enter; then Enter on the empty composer | The first two send nothing, the text kept; the plain Enter sends it, the agent's answer, the composer empty; on the empty composer, nothing sent. |
| U118 | In a browser at 1280 × 800, then on a phone's screen (390 × 844, touch): an open Workstream's model and access pickers opened in turn, then a draft's harness, model, role and access pickers | Each list's top below its trigger's bottom; or, only where the room between its trigger's bottom and the screen's is less than the list's height, the whole list above its trigger. Each list's position, height and room below told in the run's output. Once started, the harness a mark that opens nothing, and no role picker. |
| U119 | The harnesses `claude-code`, `codex`, `opencode`, `antigravity`, `mock` and another | Named Claude Code, Codex, OpenCode, Antigravity, Mock agent, and the other by its own name; a mark each for the first four, all different, none for the mock nor the other, which get the robot. |
| U120 | Offered `github:o/a:write`, `anthropic`, `zai`, `xiaomi`, `chatgpt`, `antigravity` and `internet` — an offer no server makes, a base profile never offered (`credentials.md`, "Base profiles") —; then `internet` alone | Internet first, the one service named; GitHub; each base profile by its own name, as any other profile offered, never "Anthropic", "z.ai", "ChatGPT" nor "Antigravity". Then Internet alone. |
| U122 | In a browser, an agent's message holding a flowchart and a sequence diagram, each its ```` ```mermaid ```` block | Each an SVG of Pele's, `pele pele-flowchart` and `pele pele-sequence`, in place of its code block, under its header `mermaid`; the flowchart's labels, the sequence diagram's participants and messages, in its text; no code block holding their source. |
| U123 | In a browser, the same blocks in a delegate's last message, opened in its delegator's thread (`Markdown`) | The same two diagrams, their labels in their text; no code block holding their source. |
| U124 | A mermaid block whose fence is open — at its last line, after a newline, after an empty line, its closing fence half written, in a list, in a quote —, the same closed, and texts Pele cannot parse; in a browser, an agent's message with an invalid block, then a flowchart streamed with its fence open for 4 s, then closed, the message going on 4 s more | Open: not drawn; closed: drawn once its type's code is loaded, not before; invalid: not drawn. In the browser, the invalid one a code block, the text after it shown; the streamed one a code block while its fence is open, then a diagram, its labels, before the message ends; no error in the console, none thrown; the composer open after. |
| U125 | In a browser, a diagram drawn in the light theme; the theme switched to dark from the account's menu, then back to light | Its nodes, labels and lines in each theme's `muted`, `foreground` and `muted-foreground`, its borders changed; back in light, the light colours again; the same SVG, never drawn again, the page never reloaded. |
| U126 | In a browser, a flowchart whose `click` statements go to `javascript:`, call a function and go to `https://example.org/`, its labels holding a `<script>` and an `<img>` with `onerror` | Drawn, its labels as text; no script, image, frame or `foreignObject` in the SVG, no `on…` attribute, its one link the https one; its nodes clicked: nothing executed, no dialog, the page where it was, no error in the console. |

**To be specified:** pagination of long threads; several operators, and who may read and write a
Workstream; showing protocol elements (`acp`); model selection and slash commands; elements
outside a turn (a `session/load` replay).

References: [ExternalStoreAdapter](https://github.com/assistant-ui/assistant-ui/blob/main/packages/core/src/runtimes/external-store/external-store-adapter.ts),
[component registry](https://r.assistant-ui.com/registry.json).
