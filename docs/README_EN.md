# CodeForge-Go User Guide

<div align="center">
  <a href="media/codeforge-demo.png">
    <img src="media/codeforge-demo.gif" alt="CodeForge-Go Coding Workflow Demo: Edit Code, Run Go Tests, Inspect Diffs and Render SVG Diagram" width="880">
  </a>
  <p><sub><a href="media/codeforge-demo.png">View Full-Resolution Screenshot (1280×760)</a> · <a href="../README.md">Home</a> · <a href="README_ZH.md">中文文档</a> · <a href="特性.md">Features & Boundaries (ZH)</a> · <a href="../API.md">API Reference (ZH)</a></sub></p>
</div>

---

## 1. Overview & Architecture

**CodeForge-Go** is a self-hosted AI coding agent and interactive browser workbench written in pure Go (`Go 1.25+`) and built with `CGO_ENABLED=0`. One static binary includes the HTTP/WebSocket server, SQLite storage (`modernc.org/sqlite`), embedded Preact 10.26.4 UI (`go:embed`), and embedded OpenRender Core WebAssembly engine (`web/dist/openrender.wasm`).

Key architectural traits:
- **Zero runtime dependencies**: No Node.js, Python, or CGO required at runtime to deploy or serve the workbench.
- **Per-session workspace isolation & concurrency**: Run multiple tasks concurrently in the same workspace or across completely separate repositories over a single WebSocket connection. Each session tracks its own `SessionScope`, model binding, `FS` security scope, undo stack, read fingerprints, and monotonic `event_seq` log.
- **Reversible & auditable execution**: Every tool invocation goes through `Executor.Execute` with configurable policy rules, JSONL audit logging, lock-ordered Compare-And-Swap (CAS) writes, pre-execution unified diffs, and per-step rollback checkpoints.

---

## 2. Workbench Highlights

### Multi-Project Workspace & Session Management
- **Concurrent Multi-Workspace Execution**: Sessions are grouped by workspace root on the left sidebar; run tasks in parallel within the same repo or across different repositories over one WebSocket connection.
- **Organization Helpers**: Pin important projects or tasks, archive completed work cleanly, or use `Ctrl+K` when you need to jump across historical sessions and files.

### Conversation View & Surrounding Context Ring
- **OpenRender WASM + Built-in Visuals**: Real-time Markdown streaming supporting SVG diagrams, single-series charts (`bar`, `line`, `pie` via fenced ```` ```chart ```` blocks), tables, and math rendering; switching active views during parallel runs preserves every background stream buffer cleanly.
- **Context Progress Border Ring (`#composer-ctx-ring`)**: Displays token consumption relative to the session's auto-compression threshold directly around the rounded border of the composer box using `ResizeObserver` geometry—turning warm amber near limit and closing the full loop upon compression without cluttering the bottom toolbar.
- **Turn Duration & Model Attribution**: Each finished reply displays the effective model badge and exact server-calculated runtime directly in its action bar.

### Compact Smooth Inspector (`Ctrl+\`)
- **280px Compact Default + Smooth Slide Animation**: On desktop (`≥1200px`), opens at a compact `280px` width using lockstep `margin-right` layout transitions and lets you drag or keyboard-resize wider up to `640px`.
- **Four Inspector Tabs**:
  - **Changes (`变更`)**: Changed file list, on-demand Unified Diff viewer, pre-flight approval diffs, and one-click checkpoint rollback.
  - **Terminal (`终端`)**: Recorded shell runs with exit code, duration, and output log.
  - **Plan (`计划`)**: Live Todo checklist progress updated by `todo_write`.
  - **Context (`上下文`)**: Effective model window, `(window - reserve) * ratio` budget, prompt cache hit ratio, and manual **Compress Now** trigger.

---

## 3. Quick Start

### Build from Source (Go 1.25+)

```bash
git clone https://github.com/raine-x/CodeForge-GO.git
cd CodeForge-GO

# Inject an API key via OS environment variable (never stored in .env)
export CODEFORGE_API_KEY="sk-your-key"

# Compile static binary & run (default: http://127.0.0.1:8420)
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o bin/codeforge ./cmd/agent
./bin/codeforge -config config
```

```powershell
# Windows PowerShell
$env:CODEFORGE_API_KEY = "sk-your-key"
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o bin/codeforge.exe ./cmd/agent
.\bin\codeforge.exe -config config
```

### Cross-Platform Builds (`Makefile`)

```bash
make all-platforms   # Builds windows-amd64.exe, linux-amd64, and android-arm64 into bin/
```

### CLI Commands & Flags

```text
codeforge [start]  [-config DIR] [-workdir DIR] [-no-open] [-continue] [-resume TARGET]
codeforge stop     [-config DIR]
codeforge restart  [-config DIR] [-workdir DIR] [-no-open] [-continue] [-resume TARGET]
```

| Command / Flag | Default | Purpose |
|---|---|---|
| `start` | default | Starts the web server & workbench; with `-continue`/`-resume`, hands off to an already running instance when applicable |
| `stop` | — | Reads runtime token state and triggers graceful shutdown via `/api/shutdown` |
| `restart` | — | Stops active instance and restarts cleanly |
| `-config DIR` | `config` | Configuration directory (falls back to executable directory when absent) |
| `-workdir DIR` | auto | Sets default workspace root (must be an existing absolute path) |
| `-no-open` | `false` | Suppresses automatic browser launch (ideal for headless servers, containers, Termux) |
| `-continue` | `false` | Resumes the most recently updated session in the workspace (alias of `-resume last`) |
| `-resume TARGET` | `""` | Resumes a session by `last`, session ID / unique prefix, or exact unique title |

---

## 4. Capabilities at a Glance

- **Permission Modes**: `readonly`, `ask` (default), `accept_edits` (auto-allows scoped file edits while still asking for commands/deletes), and `auto`, backed by fail-closed deny regex guards and JSONL audit trails.
- **Multi-Model Hot Pool (`ModelPool`)**: 6 provider presets (`DeepSeek`, `OpenAI`, `Google Gemini`, `Kimi`, `GLM`, `MiniMax`) + custom OpenAI/Anthropic endpoints, per-session model binding, pinned favorite models, `/models` discovery, live input window probing, tri-state `vision`/`video` gating, and lock-reserved sliding-window client RPM throttling.
- **4-Tier Compression & Lossless Spill Store**: Automatic incremental summarization plus `ToolOutStore` (`~/.codeforge/toolout/`) spilling oversized (>8 KiB) outputs into paginated references via `tool_result_read`.
- **Built-in Plugin Kernel v2 (6 plugins)**: `skill_creator`, `multi_agent` (up to 5 parallel subagents), `plan` (`@plan` hard read-only lock), `goal_mode` (`@goal_mode` verification gate with independent reviewer), `vulnerability_research`, and `reverse_analysis`.
- **4-Tier Skills v2 & External Plugins**: `builtin < global < compat (.claude/skills, .agents/skills) < workspace (.codeforge/skills)` with `{{arg}}` templates and zip import/export; external integrations via **MCP stdio**, **MCP Streamable HTTP**, **HTTP Webhook**, and sandboxed **wazero WASM** (`RemoteTool`).

---

## 5. Deployment Notes

### Remote Linux Server via SSH Tunnel

```bash
ssh -L 8420:127.0.0.1:8420 user@remote-host
# On remote host:
./codeforge -config config -no-open -workdir /srv/my-project
```

To bind directly on a trusted LAN IP, override `server.host: "0.0.0.0"` inside `config/local.yaml` (ignored by Git). Put TLS termination and network ACLs in front before exposing beyond a trusted private network.

### Android Termux (`arm64`)

Run `./codeforge-android-arm64 -config config -no-open` inside Termux and open `http://127.0.0.1:8420` in your mobile browser. Optional Termux utilities can be checked/installed via **Settings → General**.

---

## 6. Configuration & Secrets

Keep defaults untouched in [`config/default.yaml`](../config/default.yaml) and place machine-local overrides in `config/local.yaml`.

- CodeForge-Go reads secrets exclusively from **OS environment variables** (`CODEFORGE_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `TAVILY_API_KEY`) or `${VAR}` references inside YAML files — it deliberately never loads `.env` files.
- Never commit `local.yaml`, `models.yaml`, `providers.yaml`, SQLite databases, or plaintext API keys.

---

## 7. Development & Verification

Before committing changes, run all zero-cost static, Go, Node, and headless browser checks:

```bash
gofmt -l .
go vet ./...
go test ./...
make test-web       # Runs openrender, render_md, attachments, picker, sessions tests (Node 20+)
make test-browser   # Runs headless Edge/Chromium DOM, animation & layout verification (browser.test.js)
```

Live LLM integration tests (`make test-llm`, `CODEFORGE_E2E=1 go test ./pkg/server/ -run TestE2ELiveLLM -v -timeout 600s`) are skipped by default and require explicit API credentials.

---

## 8. License

Licensed under **GNU General Public License v3.0 (GPL-3.0) with Non-Commercial Additional Terms**. See [`LICENSE`](../LICENSE) for complete terms.
