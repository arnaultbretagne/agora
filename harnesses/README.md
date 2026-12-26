# harnesses

The harness images Agent Sandbox starts in its pools: each puts the bridge
(`packages/harness-bridge`) in front of an ACP adapter. Each folder produces its own image, built
from the root. A folder holding a Dockerfile is a harness for CI: it builds, tries and publishes its
image as `agora-harness-<folder>` with nothing to add to a workflow. Its name is lowercase letters,
digits and dashes.

What differs between harnesses is declared by the image, not coded in the bridge: the adapter
(`BRIDGE_ADAPTER`), the native directory an anchor saves (`BRIDGE_NATIVE_DIR`), and whether the
adapter opens it at start and must be restarted to receive an anchor (`BRIDGE_RESTART_ON_ANCHOR`).
claude-code, opencode, codex and antigravity are built on the toolbelt (`toolbelt/`), the shared base image
that holds what an agent's sandbox carries besides its harness: git, kubectl 1.36.5 for `kubernetes:read` (its
configuration is the bridge's, `KUBECONFIG`), the CLIs, the C, Rust and Python toolchains, PostgreSQL 17, Chromium and
agent-browser. Such a harness starts `FROM ${TOOLBELT_IMAGE}`, the argument the CI gives, and installs its global npm
packages with `NPM_CONFIG_PREFIX=/usr/local`: the toolbelt points npm's prefix at HOME. The mock stays on
`node:24-bookworm-slim`: the lab needs none of it.

| Folder | Image | Harness |
| --- | --- | --- |
| `mock/` | `agora-harness-mock` | The lab's mock agent. |
| `claude-code/` | `agora-harness-claude-code` | claude-code 2.1.322 and claude-agent-acp 0.106.0, no credential in the image. |
| `opencode/` | `agora-harness-opencode` | opencode 1.19.5 and its own ACP server, on Xiaomi MiMo's Token Plan and z.ai's Coding Plan; no credential in the image. |
| `codex/` | `agora-harness-codex` | codex 0.166.0 and codex-acp 2.6.0, on the ChatGPT subscription; a placeholder login in the image. |
| `antigravity/` | `agora-harness-antigravity` | agy 1.5.13 and its own ACP server, on the cluster's own Google login; a placeholder login in the image. |
