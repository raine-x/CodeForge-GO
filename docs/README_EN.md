# CodeForge-Go Documentation

[Overview](../README.md) · [简体中文](README_ZH.md) · [API Reference](../API.md) · [Releases](https://github.com/raine-x/CodeForge-GO/releases)

CodeForge-Go is a self-hosted local coding agent with an embedded browser workbench, running on Windows x64, Linux x64, and Android ARM64 (Termux).

![CodeForge-Go workbench screenshot](media/codeforge-demo.png)

## Contents

- [Features](#features)
- [Quick Start](#quick-start)
- [CLI Options](#cli-options)
- [Deployment](#deployment)
- [Configuration and Keys](#configuration-and-keys)
- [Development and Tests](#development-and-tests)
- [License](#license)

---

## Features

### Workbench and Runtime
- One executable serves the browser workbench directly, without a desktop environment or frontend build chain. Local desktops, headless servers over SSH, containers, and Android Termux share the same UI.
- The right-hand inspector consolidates file diffs, checkpoint rollback, terminal output, task plans, and context usage. The header tracks live work duration and persists the last run's elapsed time across reloads and restarts.
- Consecutive read-only exploration calls group and fold automatically; command runs fold per turn. Static `svg` fences and single-series `chart` JSON (`bar` / `line` / `pie`) render inline as sandboxed images.

### Permissions, Approvals, and Rollback
- Four runtime permission modes: `readonly`, `ask` (default), `accept_edits` (auto-approves workspace edits while keeping delete and shell commands gated), and `auto` (dangerous-command blacklist still enforced).
- Pending file edits display a diff preview before approval. Approvals live on the server so page reloads or multiple tabs do not drop them, and timeouts are distinguished from rejections.
- Writes enforce workspace boundaries and read-before-write checks. Each edit records a file checkpoint for step-level or full-session rollback.

### Models, Thinking Levels, and Context
- Manage providers and models in Settings with OpenAI-compatible and Anthropic protocols, connectivity tests, live context-window probing, per-model RPM limits, and tri-state image/video capability flags.
- Bind models per session independently of the global default, pin frequently used models for quick switching, and switch mid-session without breaking conversation history.
- Customize thinking levels across 8 options (`Disable`, `Minimal`, `Low`, `Medium`, `High`, `Xhigh`, `Max`, `Ultra`). Global defaults enable `Disable / Low / Medium / High / Xhigh / Max`, with optional per-model overrides.
- Context size is calibrated per model and summarized automatically when needed while keeping full history intact. Oversized tool output spills to disk for chunked read-back. Settings include system self-checks and per-model token/cache usage statistics.

### Execution Control
- Multiple sessions run concurrently inside the active workspace with isolated read records and undo state; cross-workspace switches are blocked while tasks are running so edits cannot land in the wrong project.
- Steer mid-run, interrupt, resume unfinished turns without truncating history, or edit an earlier prompt and rerun with optional file rollback.
- Repeated-failure loop guard detects consecutive identical tool failures within a turn (including non-zero shell exit codes), nudges on failures 2 and 3, and halts on failure 5 (`agent.disable_loop_guard: true` to disable).
- Completed first turns silently generate a short session title in the background without overwriting manual renames.

### Extensibility
- **Built-in plugins**: Toggle and configure in Settings — `skill_creator`, `multi_agent` (parallel subagents inheriting the active step model and returning text-only summaries), `plan` (`@plan`, read-only constraint), `goal_mode` (`@goal_mode`, requires `goal_verify` before finishing), `vulnerability_research` (`@vuln_hunt`), and `reverse_analysis` (`@reverse_analysis`).
- **Skills**: Four-tier loading (`builtin < global < compat < workspace`) with full create/edit/toggle/delete and `.zip` import/export in Settings, plus on-demand resource reads.
- **External plugins**: Hot-load MCP stdio, MCP Streamable HTTP, HTTP Webhook, and WASM plugins.

---

## Quick Start

Download a prebuilt binary from [Releases](https://github.com/raine-x/CodeForge-GO/releases) or build from source with Go 1.25+:

```powershell
# Windows (PowerShell)
$env:CGO_ENABLED = '0'
go build -trimpath -ldflags '-s -w' -o bin/codeforge.exe ./cmd/agent
```

```bash
# Linux / Android Termux
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o bin/codeforge ./cmd/agent
```

Provide your API key via an environment variable (the server does not read `.env` files) and start:

```bash
export CODEFORGE_API_KEY="sk-..."
./bin/codeforge -config /path/to/config -workdir /path/to/project
```

Open `http://127.0.0.1:8420/`, choose a project directory, and configure a provider/model under Settings.

---

## CLI Options

```text
codeforge [start]  [-config DIR] [-workdir DIR] [-no-open] [-continue] [-resume TARGET]
codeforge stop     [-config DIR]
codeforge restart  [-config DIR] [-workdir DIR] [-no-open] [-continue] [-resume TARGET]
```

- `-config DIR`: Configuration directory (default `config`).
- `-workdir DIR`: Initial workspace absolute path (default current directory).
- `-no-open`: Do not open a browser automatically (recommended for headless hosts and Termux).
- `-continue`: Resume the most recent session in the workspace.
- `-resume TARGET`: Resume a session by ID, prefix, title, or `last`.

---

## Deployment

By default the server binds `127.0.0.1:8420`. On headless hosts, use SSH port forwarding:

```bash
./codeforge-linux-amd64 -no-open -config /srv/codeforge/config -workdir /srv/myproject
# Locally:
ssh -L 8420:127.0.0.1:8420 user@server
```

To allow LAN access, change `server.host` to `0.0.0.0` in `config/default.yaml` (protected by random access token and HttpOnly cookies; use only on trusted networks).

On Android Termux:

```bash
chmod +x codeforge-android-arm64
termux-setup-storage
./codeforge-android-arm64 -no-open
```

Open `http://127.0.0.1:8420/` in your mobile browser.

---

## Configuration and Keys

- `config/default.yaml`: Default settings shipped with the repository.
- `config/local.yaml`: Local manual overrides (gitignored).
- `config/providers.yaml` & `config/models.yaml`: Provider and model libraries managed from Settings (gitignored).
- `~/.codeforge/state.yaml` & `~/.codeforge/data.db`: Runtime state projection and SQLite database.

YAML config files expand `${VAR}` references in memory at load time. Fallback key lookup order: `CODEFORGE_API_KEY` → `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` → `LLM_API_KEY`.

---

## Development and Tests

```bash
gofmt -l .
go vet ./...
go test ./...
make test-web
```

See [API.md](../API.md) for the complete HTTP, WebSocket, CLI, and plugin specification, and [AGENTS.md](../AGENTS.md) for repository conventions.

---

## License

**GPL-3.0 with additional restrictions (no commercial use; commercial use requires written permission).**

Non-standard SPDX license — see sections 2 and 6 of [LICENSE](../LICENSE).
