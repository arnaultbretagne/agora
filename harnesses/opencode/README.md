# opencode

Image `agora-harness-opencode`: the bridge in front of opencode's own ACP server (`opencode acp`),
opencode 1.19.5, on Xiaomi MiMo's Token Plan, Europe (`xiaomi-token-plan-ams`, mimo-v2.6-pro by
default), and z.ai's Coding Plan (`zai-coding-plan`). No credential in the image: `XIAOMI_API_KEY`
and `ZHIPU_API_KEY` are markers the gateway replaces, for the pool's base profiles `xiaomi` and
`zai` (`docs/specs/credentials.md`).

| File | Role |
| --- | --- |
| `Dockerfile` | The image. Everything opencode reads is fixed there: catalogue, configuration, database path. |
| `start.sh` | The adapter's command: links `~/.config/opencode`, where opencode reads its global configuration, to the image's read-only `/etc/agora/opencode/config`, then runs `opencode acp`. `XDG_CONFIG_HOME` stays unset, so what opencode starts — a shell, agent-browser and its Chromium — keeps its own configuration under `~/.config`, which is writable. |
| `opencode.json` | The configuration, in a read-only directory (`/etc/agora/opencode/config`, linked as `~/.config/opencode`; a writable one makes opencode install `@opencode-ai/plugin` from npm at every start): default and small model, and full access (`docs/specs/assistant-ui.md`, "The mode and other settings"). The three rules opencode asks by default — a directory outside the workspace, a repeated tool call, a `.env` file read — set to `allow`, for every agent: opencode's ACP server sends Agora only the main session's asks and drops a sub-agent's (`task`), which then waits until the turn's cap. |
| `models.json` | Two entries of opencode's model catalogue (`models.opencode.ai/api.json`): `zai-coding-plan` (2026-11-23) and `xiaomi-token-plan-ams` (2026-12-26). MiMo's differs from the catalogue's in two ways: no `mimo-v2.6-pro-ultraspeed`, which the operator's Lite plan does not include; and `reasoning_options` empty, or opencode offers low, medium and high and sends `reasoning_effort`, which Xiaomi's chat API does not document — MiMo's reasoning is on by default, with no level. Without it opencode fetches the catalogue at start; it bundles none. |

Native directory saved: `$HOME/.local/share/opencode/agora/`, the SQLite database (`OPENCODE_DB`).
opencode opens it when it starts, so the image declares `BRIDGE_RESTART_ON_ANCHOR`: placing an
anchor restarts it (`docs/specs/executions.md`).

git is in the image, for the agent's repositories: it reaches GitHub through the gateway, whose
root it trusts by `GIT_SSL_CAINFO`, which the template sets.

`docker build -f harnesses/opencode/Dockerfile .` from the root.
