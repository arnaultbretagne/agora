# mock-agent

The lab's ACP agent: no model, a behaviour chosen by the prompt text, and a real native file
under `$HOME/.mock-agent/sessions/`, read back at `session/resume` and `session/load`.

| Prompt | Behaviour |
| --- | --- |
| free text | Numbered echo, with the previous message. |
| `/sleep N` | One chunk per second for N seconds. |
| `/chunks N B64 …` | Each base64 piece decoded and said as one chunk, N seconds after the one before: a message still streaming. |
| `/silence N` | Nothing for N seconds, then an answer. |
| `/permission` | Asks for a permission and waits for the answer. |
| `/withdraw N` | Asks for a permission, withdraws it N seconds on by `$/cancel_request`, then says the answer it still gets. |
| `/question [one\|multi\|several\|mcp\|ticket\|bounds]` | Asks a form as Claude Code does (`src/forms.ts`, after claude-agent-acp 0.106.0): AskUserQuestion — its tool line, then one question of options, one of several options, or two —, each with its "Other" field; `mcp`, an MCP server's form of an integer and a yes/no; `ticket`, a pattern and an email; `bounds`, lists and texts with and without their bounds. Waits, then says `Elicitation:`, the action and the content it got. |
| `/form [one\|text\|secret\|several\|auto]` | Asks a form as Codex does (after codex-acp 2.6.0): request_user_input — one question of options with "None of the above" and its note, one text, one secret, or two —, every question required. `auto`: withdrawn after a second by `$/cancel_request`, as Codex does past its `autoResolutionMs`. Then as `/question`. |
| `/background N NAME` | A command left running once the turn is over, as Claude Code moves one to the background: its tool line closed at once, a shell of its own process group, still its child, that writes `Ran N s in the background.` to NAME in the workspace after N seconds (`background.txt` by default). |
| `/read NAME` | Says the workspace file NAME's text, or that there is no such file. |
| `/tool` | A tool call with a diff. |
| `/tool-open N [failed] [M]` | A tool call `pending`, then `in_progress` for N seconds, then closed, then the turn goes on M seconds (1 by default). |
| `/tool-permission` | A tool call open, a permission asked, the tool closing while it is pending; the turn goes on 2 s once answered. |
| `/tool-run N` | Tools in a row: two, a text, two more, one asking a permission, one running N seconds once it is answered, a text. |
| `/steering ANSWER N` | A turn of N seconds answering `_session/steering` with ANSWER: `promptRequired`, `failed`, `error`, `silent` (no answer), `late` (`injected`, 2.5 s later). |
| `/late` | Answers the prompt, then speaks and calls a tool half a second after, as an agent whose background task ended. |
| `/stubborn N` | A turn of N seconds that ends `end_turn`, cancelled or not. |
| `/die N` | Exits with code 3 after N seconds of a turn. |
| `/big N` | N KiB of text. |
| `/recall` | Recalls everything said in the session. |
| `/usage USED/SIZE` | Reports its context, a `usage_update` with these tokens in use and this size, a cost beside them. |
| `/fail` | Answers the prompt with an internal error (-32603) and keeps running, as an adapter whose agent process died. |
| `/crash` | Exits with code 3. |
| `/raw BASE64` | Writes the decoded lines byte for byte, invalid UTF-8 included, then answers: what the log must keep or refuse (`docs/specs/log.md`). |
| `/invalid-then-valid` | Answers the prompt with an invalid body, then with a valid one a second later. |
| `/answer-twice` | Answers the prompt twice. |
| `/fetch [METHOD] URL [BODY]` | A request through `HTTPS_PROXY`, like a real harness (`docs/specs/credentials.md`); answers with what came back. GET by default. |
| `/words N` | One message of N characters. |
| `/turn-error` | Answers the prompt with an error of its own (-32000) and keeps running. |
| `/sub {json}` | Sub-agents of its own, reported as an adapter implementing ACP's "Subagent Sessions" reports them (`docs/specs/log.md`, "Native sub-agents"): each announced on its parent's stream, its task, text, tool and permission under a session id of its own, its state on its parent's stream. `n` seconds of work, `count` side by side, `permission`, `form` (a form, as Claude Code's AskUserQuestion, under its own session id), `nested`, `task: false` (no task, as Codex), `cancel: false`, `background`, `again`, `error`, `silent` (never idle), `settings` (settings, commands, usage and a title of its own). A `session/cancel` naming one stops it alone. |
| `/spawn_agent {json}`, `/send_message {json}`, `/stop_agent {json}`, `/list_agents`, `/answer_agent {json}` | A call to that tool of Agora's MCP server at `AGORA_MOCK_MCP`, like a real harness (`docs/specs/delegation.md`): its tool line, the call — the execution named by the `sub` of `~/.agora/access.json`, in `x-agora-execution`, to the lab's stand-in for the gateway, which forwards it with the execution's grant —, then its answer on the line and in a message. |

During a turn it takes `_session/steering`, answers `injected`, and says what it heard the next time it
speaks; with no turn running it answers `promptRequired`. `AGORA_MOCK_NO_STEERING=1`: as opencode, it does
not say `_meta.steering.supported`, and knows no such method.

It accepts images and embedded resources in a prompt, not audio. Before its behaviour, it says what
it received of them: an image's type, its width × height for a PNG or a JPEG, and its bytes; a
resource's `uri`, type and characters.

For tests, `AGORA_MOCK_INITIALIZE_DELAY_MS` delays the answer to `initialize`, and
`AGORA_MOCK_INITIALIZE_INVALID=1` makes it invalid. `AGORA_MOCK_EFFORT_ID` names its effort setting:
`reasoning_effort`, as Codex names its own.
