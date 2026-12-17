# Agent guide

CodeForge-Go 是用 Go 编写的自托管 AI 编码智能体：单文件静态编译（`CGO_ENABLED=0`）、低内存占用、浏览器即界面，覆盖 Windows amd64、Linux amd64 与 Android ARM64（Termux）。前端为无构建步骤的静态文件（`go:embed` 内嵌），数据落盘于用户级 SQLite（`~/.codeforge/data.db`）与 JSONL 审计日志。

凡改动本文件所约束的任何规则或对外接口，必须在同一个 commit 中同步更新对应文档。

## 编译准则

改动后就编译，编译产物放在 `bin/`。
目标平台：`windows-exe`、`windows-msi`、`linux-amd64`、`android-arm64`，只允许产出 `codeforge` 产物，不允许其他产物。
编译新版本后，必须立即删除旧版本的安装包、残留备份与构建垃圾（如旧版 `.exe`/`.msi`/`.apk`/`.zip`、`*.exe~`、`*.tmp`、`*.bak`、`dist/` 临时产物）。

## GIT

用户未声明时，不要 push，可以 commit。

**提交信息格式**：

- **首行**：一句简短的中文，概括这次更改完成了什么。
- **正文**：分条列出改动点，每条只写第一句话，不展开补充说明。
- **不要**加 `fix:` / `feat:` / `fix(scope):` 这类前缀。
- 改动点只有一条时可以只写首行；有多条时正文必须列出来。

示例（正确）：

```text
修复目录读取错误提示的跨平台测试：平台判定改为显式传参

- describeTreeReadError 不再内部调用 platform.IsTermux，改为由调用方传入平台判定
- 补安卓平台读非存储路径的交叉组合用例，覆盖平台与路径两个独立条件
```

示例（错误）：`fix(server): 修复安卓选择器` 或在正文展开大段原因说明。

## Layout

- `cmd/agent/` — CLI 入口、参数解析、进程生命周期、内存软上限与装配。
- `config/` — 配置加载、`${VAR}` 环境变量展开（`env_expand.go`）、状态回写（`state.go`）、模型库与供应商库。
- `pkg/agent/` — ReAct 主循环、批并发只读调度、三级模型路由与跨模型历史适配、会话历史、L0 微压缩与四档压缩、检查点、能力门、子智能体与目标模式。
- `pkg/backend/` — 纯 IO 执行环境抽象（10 方法）及本机实现，不包含工作区围栏判断。
- `pkg/errs/` — 错误分类（`Classify` / `Kind`）与面向用户的中文翻译。
- `pkg/llm/` — OpenAI 兼容与 Anthropic SSE 适配（含提示词缓存分块）、`ModelPool` 多模型热池、流式重试与客户端预约式 RPM 滑动窗口。
- `pkg/logx/` — 跨平台结构化日志。
- `pkg/platform/` — 平台差异封装（Shell 选择、进程组、系统通知、Termux 检测）。
- `pkg/plugins/` — 内置插件内核 v2（单点注册、声明式 `SettingsSchema`、统一激活态机、`BeforeModel`/`BeforeFinish`/`ToolHook` 钩子与 6 个内置插件）。
- `pkg/security/` — 三级策略判定引擎（`Allow / Ask / Deny`，含 `accept_edits` 模式与 fail-closed 正则校验）与 JSONL 审计日志。
- `pkg/server/` — HTTP REST API、WebSocket 实时流、服务端 `ApprovalBroker` 审批托管、`EventLog` 序号补放、系统自检/用量与附件处理。
- `pkg/skills/` — 技能引擎 v2（四层分层加载、`yaml.v3` 完整 frontmatter、参数模板展开、安全资源读取与 `.zip` 导入导出）。
- `pkg/store/` — 纯 Go SQLite（`modernc.org/sqlite`）持久化与表迁移（含每模型校准系数、插件会话态与模型用量表）。
- `pkg/tools/` — 工具接口、注册表、统一执行器（`Executor` / `ExecutionRecord` / `ToolHook`）、角色工厂（`Role`）与大结果外置（`ToolOutStore`）。
- `pkg/tools/builtin/` — 内置工具实现与会话级文件守卫（`FS`：围栏、指纹 CAS、撤销栈）。
- `pkg/tools/plugins/` — 外部插件驱动（MCP stdio、MCP Streamable HTTP、HTTP Webhook、wazero WASM）。
- `web/dist/` — 无构建前端源码（`index.html`、`app.css`、`app.js`、`api.js`、`chat.js`、`drag.js`、`md-visuals.js`、`models.js`、`openrender.js`、`preact.js`、`search.js`、`sessions.js`、`settings.js`、`settings_pages.js`、`ui.js`、`workbench.js`、`workbench.css`），经 `web/embed.go` 内嵌；`web/test/` 存放零依赖 Node 与无头浏览器回归测试。
- `API.md` — 对外暴露功能的权威接口清单。
- `docs/` — 正式对外文档（`README_ZH.md`、`README_EN.md`、`releasing.md`、`特性.md`）与统一媒体资源目录（`docs/media/` 存放所有被引用的 GIF/PNG）。
- `person/` — 个人文档、本地草稿与设计原型目录（已加入 `.gitignore`，不进版本库）。

调用链：`浏览器 ui.js -> pkg/server (HTTP/WS) -> pkg/agent (ReAct) -> pkg/tools Executor -> pkg/security / pkg/tools/builtin -> pkg/backend`，并行连接 `pkg/llm` 与 `pkg/store`。

### OpenRender Web 内核

web/dist/preact.js 使用 Preact 10.26.4 的 UMD 版本（npm 包内 dist/preact.umd.js），升级时同步替换 preact-LICENSE.txt。页面通过 app.js 挂载 index.html 内的静态模板。chat.js 管理消息组件与 OpenRender 流，sessions.js 保存每个会话的运行状态、流式片段和重连序号，settings.js 提供设置组件，ui.js 负责事件、接口与各区域的挂载。避免手动改写 Preact 已管理的子节点，OpenRender 独占 Markdown 正文。

`web/dist/openrender.wasm` 来自 [OpenRender](https://github.com/raine-x/OpenRender) 的 `af7cff337883b9b26b2e33b36ffb7c198e7f9a84`，使用 IR v1。正常构建 CFG 仅需 Go，更新引擎时在 OpenRender 仓库运行 `cargo build --locked --release --target wasm32-unknown-unknown -p openrender-core`，将 `target/wasm32-unknown-unknown/release/openrender.wasm` 和上游 `LICENSE` 分别复制为 `web/dist/openrender.wasm` 和 `web/dist/openrender-LICENSE.txt`。同步更新上游提交号并运行 `make test-web`。勿用带 RaTeX 字体的演示版替换核心版。

## Single sources of truth

| Concern | Declared in | Consumed / checked by |
| --- | --- | --- |
| 对外暴露功能与协议清单 | `API.md` | 前端、外部集成与后续重构（见 Common changes） |
| HTTP 路由与鉴权 | `pkg/server/server.go` (`Routes`) | `pkg/server/*`, `API.md` |
| WebSocket 上下行帧与审批托管 | `pkg/server/ws_handler.go`, `pkg/server/approval_broker.go`, `pkg/agent/agent.go` (`Event`) | `web/dist/ui.js`, `API.md` |
| CLI 子命令与参数 | `cmd/agent/main.go` | 启停/续跑流程, `API.md` |
| 内置插件内核与设置表单 | `pkg/plugins/kernel.go`, `pkg/plugins/registry.go` | `pkg/agent`, `pkg/server/builtin_plugins_handler.go`, `API.md` |
| 四层技能引擎与导入导出 | `pkg/skills/parser.go`, `pkg/skills/loader.go`, `pkg/skills/package.go` | `pkg/agent/skills.go`, `pkg/server/skills_handler.go`, `API.md` |
| 多模型热池与路由 | `pkg/llm/pool.go`, `pkg/agent/model_ctx.go` | `pkg/server/server.go`, `pkg/server/models.go` |
| 外部插件协议 | `pkg/tools/plugins/driver_*.go` | `PluginManager`, `API.md` |
| 工具副作用与 Diff 契约 | 各工具 `Metadata() Metadata` / `DiffProvider` | `Executor`, `Registry.MissingDiffTools`, `pkg/tools/builtin/side_effect_test.go` |
| 工作区文件围栏 | `builtin.FS.checkScope` + `backend.Backend.Realpath` | 所有内置文件/命令工具, `pkg/tools/builtin/layering_test.go` |
| 界面可写配置持久化 | `config/state.go` (`stateProjection` / `SaveState`) | `pkg/server/*`（禁止调用废弃的 `SaveWholeConfig`） |
| 环境变量展开 | `config/env_expand.go` (`expandEnvYAML`) | `providers.yaml` / `models.yaml` / `local.yaml` |
| 权限策略与工具可见面 | `security.Policy` 与 `agent.hidden_tools`（刻意分离） | `Executor`, `Registry.DefinitionsFor` |
| 子智能体策略上限 | `config/config.go` (`SubagentConcurrencyCap` / `SubagentStepCap`) | `Agent`, `SubagentRunner`, `delegate_subagents` schema |
| 前端回归测试集合 | `Makefile` (`test-web` / `test-browser`) | `openrender.test.js`、`render_md.test.js`、`attachments.test.js`、`picker.test.js`、`sessions.test.js`、`browser.test.js` |

### 现有对外暴露功能概览（完整定义见 `API.md`）

- **HTTP API（47 条路由）**：系统与诊断（`/`、`/api/health`、`/api/shutdown`、`/api/doctor`、`/api/cost`）、配置与策略（`/api/config`、`/api/perm`、`/api/notify`）、供应商与模型库（`/api/providers/*`、`/api/models/*` 含 `/api/models/pinned`）、工作区与文件（`/api/workspace`、`/api/workspaces`、`/api/workspaces/pinned`、`/api/tree`、`/api/search`、`/api/pick_folder`、`/api/pick_file`、`/api/stage_file`、`/api/upload_file`）、会话与回滚（`/api/sessions`、`/api/sessions/pinned`、`/api/sessions/rewind`、`/api/sessions/model`、`/api/context/compress`、`/api/diff`）、能力管理（`/api/memory`、`/api/memory/phone`、`/api/skills*` 含导入导出、`/api/plugins`、`/api/builtin-plugins`、`/api/subagents`）、外观与平台（`/api/appearance*`、`/api/termux/tools`）。
- **WebSocket（`/ws`）**：16 类客户端上行消息（对话含单轮切模、转向、重试/继续/编辑重发、回滚、会话管理、`replay` 补放、审批决策、上下文与可见性）与服务端状态帧（含 `hitl_resolved`、`replay_done`/`replay_gap`）/ Agent 执行流帧（均带 `event_seq`）。
- **CLI 入口**：`start` / `stop` / `restart` 子命令与 `-config` / `-workdir` / `-no-open` / `-continue` / `-resume` 选项。
- **外部插件协议**：MCP stdio（`mcp`）、MCP Streamable HTTP（`mcp-http`）、HTTP Webhook（`http`）、wazero WASM ABI（`wasm`）。
- **模型可见能力**：17 个内置工具（新增 `skill_read_resource`）、内置插件内核 v2（6 个内置插件：`skill_creator`、`multi_agent`、`plan`、`goal_mode`、`vulnerability_research`、`reverse_analysis`）及四层技能引擎 v2（`builtin < global < compat < workspace`）。

### 复用清单（新增能力前先查找复用）

| 需要 | 复用位置 |
| --- | --- |
| 错误分类与友好文案 | `pkg/errs` (`Classify` / `Kind` / `FriendlyOr`) |
| 平台差异与进程组 | `pkg/platform` (`Shell` / `StartGrouped` / `CloseGroup`) |
| 会话运行域与权威执行记录 | `pkg/tools` (`SessionFrom` / `WithSession` / `ExecutionRecord` / `ToolHook`) |
| 安全字符串截断 | `pkg/tools/executor.go` (`truncateString`) |
| 审计日志（nil 安全） | `pkg/security` (`AuditLogger` / `ConfigErrors`) |
| 多模型热池与跨模型历史适配 | `pkg/llm/pool.go` (`ModelPool`), `pkg/agent/history_adapter.go` (`AdaptMessagesForModel`) |
| 内置插件内核与钩子 | `pkg/plugins` (`Registry` / `PromptContributor` / `TurnHook` / `ToolHookProvider`) |
| 四层技能引擎与安全打包 | `pkg/skills` (`Engine` / `Parse` / `RenderBody` / `ExportZip` / `ImportZip`) |
| 服务端审批托管与事件重放 | `pkg/server/approval_broker.go` (`ApprovalBroker` / `EventLog`) |
| 远端工具适配 | `pkg/tools/plugins/loader.go` (`RemoteTool`) |
| 文件撤销抽象 | `pkg/server/server.go` (`Undoer`) |
| 上下文预算、微压缩与四档压缩 | `pkg/agent` (`Microcompact` / `prepareMessagesBudget` / `Compress`) |
| 系统提示与项目记忆 | `pkg/agent/prompt.go`, `pkg/agent/project_memory.go`（`AGENTS.md` 优先于 `CLAUDE.md`） |
| 媒体能力门 | `pkg/agent/capability.go` (`mediaVerdict` / `ForgetMediaCapability`) |
| 客户端 RPM 节流 | `pkg/llm/ratelimit.go` (`reserve` / `AcquireSlot`) |
| 多格式文档文本抽取 | `pkg/tools/builtin/doc_extract.go` (`extractDocText`) |
| 大工具结果无损外置 | `pkg/tools/spill.go` (`ToolOutStore` + `tool_result_read`) |

## Common changes

- **新增、修改或删除对外暴露功能**：必须在同一个 commit 中同步更新 `API.md`（覆盖 HTTP 路由、请求/响应字段、WS 帧、CLI 参数、外部插件协议、内置工具、内置插件触发词或技能约定）。
- **新增或修改内置工具**：
  - 必须实现 `Metadata() Metadata` 声明 `SideEffect`（`none` / `write` / `external` / `destructive`），不得依赖已废弃的 `ReadOnlyTool` 或名字表。
  - 逐个核对可选能力接口（`ScopeChecker` / `ScopeCheckerCtx` / `DiffProvider` / `DiffProviderCtx` / `ReadGate` / `TimeoutPolicy`），漏实现会导致静默降级（如写工具漏 `DiffProvider` 会导致盲批）。
  - 严禁直接调用 `os.*` / `exec.*` / `filepath.Walk` / `filepath.EvalSymlinks`，一律通过 `backend.Backend`（受 `layering_test.go` AST 断言约束；仅撤销 scratch、命令扫描宿主 `~`、宿主浏览器渲染三类例外须登记在 `allowed` 表）。
  - 所有写工作区工具必须完整执行五件套：`noWorkspaceCtx(ctx)` + `ResolveCheckedCtx` + `casWrite`/`casEdit`/`casRemove` + `snapshot` + `markReadSeen`。
- **新增 YAML 配置加载点**：必须接入 `expandEnvYAML`；未设置的环境变量按空处理并在启动日志点名，不中断启动。界面可改项统一走 `config/state.go` 的 `SaveState`，禁止调用 `SaveWholeConfig()`。
- **新增内置插件**：在 `pkg/plugins/` 实现 `Plugin` 接口（可选实现 `PromptContributor` / `ToolContributor` / `TurnHook` / `ToolHookProvider`）并在 `cmd/agent/main.go` 注册一次，严禁在 `config`、`pkg/server` 或 `pkg/agent` 添加按插件 ID 硬编码的 switch 分支。
- **修改子智能体策略或目标模式**：子智能体上限必须在 Agent、调度器、工具 schema 三处同步；目标模式审查者必须与 `goal_verify` 一并注册并传入真实 `audit`。
- **修改前端 `web/dist/*`**：所有业务模块 HTTP 请求统一走 `api.js`（`CFGApi` / `CFGDownload`），禁止裸 `fetch`；改动后必须运行 `make test-web` 与 `make test-browser` 全部测试（源码结构断言需同步更新）。

## Boundaries

### 执行与安全

- 所有工具调用必须经 `Executor.Execute`，不得绕过；派生执行器统一走 `NewExecutorFor`，严禁向 `audit` 传 `nil`。
- 策略规则解析失败按拒绝处理（fail-closed）；`WithScopeApproved` 仅在审批确实放行越界目标时注入；人工审批使用独立超时（`DefaultApprovalTimeout` = 15 分钟），必须区分「超时」与「拒绝」。
- `pathLocks` 必须留在 `builtin.FS`（锁序 `pathLock -> Guard.mu`），不得下沉到 `Backend`；`Backend` 严禁增加 `IsInScope`/`CheckScope`；撤销副本（`~/.codeforge/undo`）与外置结果（`~/.codeforge/toolout`）属进程级 scratch，不进 `Backend`。
- 文件写/改/删均须先读后写并走路径锁内 CAS，落盘与撤销还原必须原子写入（同目录临时文件 + rename）；写/改/撤后刷新指纹，上下文压缩后调 `ForgetReads`。
- 工具输出超过 `maxOutput` 时必须保持合法 JSON。
- `Backend.Exec` 启动子进程必须配合进程组管理（`StartGrouped` / `CloseGroup`）与 `cmd.WaitDelay`。

### 编排、多模态与限流

- Agent 不持有会话 ID（`Event.SessionID` 由 WS 层补齐，会话信息经 `tools.SessionFrom(ctx)` 传递）。
- `Compress` 必须深拷贝输入，绝不写回原历史。
- 错误用 `%w` 包装，按 `errs.Classify` 驱动重试、压缩与告警分流，禁止依赖错误文案字符串匹配。
- 媒体附件先过能力门再入历史，被拒时从历史摘除；`vision`/`video` 保持三态 `*bool`（前端未声明时不传该字段；`rpm` 留空则显式传 `0`）；图片失败中止整轮，视频提示并跳过继续；不做本地视频抽帧，`read_file` 遇视频明确报错。
- 客户端 RPM 预约式滑动窗口必须在同把锁内先占位再等待（含重试与测试连接）；上游 429 独立采用固定 10 秒退避；限流最终失败走 `EventWarn`（`errs.KindRateLimit`），不走 `EventError`。

### 密钥、依赖与数据安全

- 密钥只从系统环境变量读取，严禁引入 `.env` 或密钥文件读取逻辑。
- 严禁将密钥、外部依赖源（如 `vendor/`、`node_modules/`、`source/` 或第三方源码克隆）以及个人本地配置引入本仓库。
- 文档与媒体目录规范：仅主 `README.md` 留在仓库根目录，其余对外文档放 `docs/`，所有被引用的 GIF / PNG 等媒体资源统一放 `docs/media/`；个人文档与本地草稿统一放 `person/` 并保持在 `.gitignore` 中忽略。
- 严禁提交明文密钥、`local.yaml`、`models.yaml`、`providers.yaml`、会话数据库、审计日志或真实用户数据。
- 尽量不新增第三方依赖，坚持 `CGO_ENABLED=0` 静态编译目标；确需新增时须在提交说明写清理由。

## Verification

- 常规提交前必跑：`gofmt -l .`、`go vet ./...`、`go test ./...`、`make test-web`（含 `openrender.test.js`、`render_md.test.js`、`attachments.test.js`、`picker.test.js`、`sessions.test.js`）以及 `make test-browser`（`node web/test/browser.test.js`，可传入 Chromium 可执行文件路径，Windows 默认使用 Edge）。测试使用模拟 WebSocket 与本地页面，不访问实际模型。实时 LLM 端到端测试默认跳过，需 `CODEFORGE_E2E=1`。
- 本机无 gcc 时 `go test -race` 不可用，并发不变式通过确定性并发压力用例与结构性断言保障。
- 全平台静态编译：`CGO_ENABLED=0 go build -trimpath -ldflags "-s -w"`（目标 Windows amd64 / Linux amd64 / Android arm64；若构建 Windows MSI 须具备对应安装包定义）。
- 流程纪律：每次改动独立 commit、范围仅限任务本身；修 bug 先补失败测试；纯重构测红即回滚；安全相关改动未全绿不得合入；汇报时如实说明已运行的检查及未验证边界。

## Active migrations and known limits

- **已完成里程碑**：工作区会话化（通过 `SessionScope.Workspace` + `ScopeCheckerCtx` / `DiffProviderCtx` 实现会话级工具、围栏、Diff、记忆、技能、提示词、子智能体、附件与撤销隔离，支持同项目及跨项目多会话并发）；撤销还原 `FS.restore` 已补齐 `checkScopeAt` 围栏校验；`History.cache` 已改为默认上限 128 的有界 LRU（保护活跃与置顶会话），`FS.pathLocks` 已改为带引用计数的有界锁表（默认上限 512），CAS 文件读已加上 32 MiB 单次上限。
- **已知边界（修复后删除）**：
  - `ScopeChecker` / `ScopeCheckerCtx` / `DiffProvider` / `DiffProviderCtx` / `ReadGate` / `TimeoutPolicy` 仍为运行时类型断言（写/删工作区工具的 `DiffProvider` 覆盖已由 `Registry.MissingDiffTools` 与 `side_effect_test.go` 强制锁住）。
  - 尚无 OS 级沙箱；命令黑名单仍属基于正则的文本防线。
  - `checkpoints.old_content` 无硬大小上限；CAS 仅保证进程内互斥。
  - `checkpoints.go` 路径大小写折叠仅在 Windows 生效；`run.json` 中令牌明文落盘；文件围栏在 `pkg/server` 尚存两处词法副本（`pathWithin`、`attachmentRelative`）。
  - 能力记忆为进程级（重启清空）；视频 token 按 1 token/KiB 估算；`isUnsupportedMediaMessage` 依赖拒收文案列表匹配。
