# CodeForge-Go · API.md

> 本文档是 CodeForge-Go 对外暴露功能的权威接口清单，覆盖 HTTP REST API、WebSocket 协议、CLI 入口、外部插件对接协议，以及内置工具 / 内置插件 / 技能触发约定。
> 凡新增、修改或删除任何对外暴露的接口或触发入口，必须在同一个 commit 中同步更新本文件（见 [AGENTS.md](AGENTS.md)）。

---

## 1. 鉴权与通用约定

### 1.1 鉴权方式

- **浏览器会话 Cookie（绝大多数 `/api/*` 与 `/ws`）**：
  - 服务启动时生成 32 位十六进制随机令牌，访问 `/` 静态入口时通过 `Set-Cookie: codeforge_token=<token>; Path=/; HttpOnly; SameSite=Strict` 下发并刷新。
  - 所有经过 `requireAuth` 的接口均校验 `codeforge_token` Cookie；缺失或无效返回 `401 Unauthorized`：
    ```json
    {"error": "unauthorized"}
    ```
- **内部关闭令牌头（仅 `/api/shutdown`）**：
  - 请求头 `X-CodeForge-Token: <token>`，供 `codeforge stop` / `codeforge restart` 使用，不走 Cookie 通道。
- **免鉴权入口**：
  - `GET /`（前端 SPA 静态资源与 Cookie 下发）
  - `GET /api/health`（健康检查）

### 1.2 通用响应格式

- 成功响应：`200 OK`，`Content-Type: application/json; charset=utf-8`（静态资源与背景图除外）。
- 失败响应：非 2xx（或部分探测类接口以 200 返回 `{"ok": false, "error": "..."}`），统一包含中文可读的 `error` 字段。
- 方法不支持：`405 Method Not Allowed`。

---

## 2. HTTP REST API

源码路由定义见 `pkg/server/server.go` 的 `Server.Routes()`。

### 2.1 系统与健康

| 路径 | 方法 | 鉴权 | 说明 | 请求参数 / Body | 响应核心字段 |
|---|---|---|---|---|---|
| `/` | `GET` | 无 | 提供内嵌前端静态资源（SPA 回退 `index.html`）并下发 `codeforge_token` Cookie | — | 静态文件内容（`Cache-Control: no-store`） |
| `/api/health` | `GET` | 无 | 服务健康检查 | — | `{status, platform, version, tools}` |
| `/api/shutdown` | `POST` | `X-CodeForge-Token` | 优雅关闭服务（5 秒超时） | — | `{ok: true}` |

### 2.2 配置、权限与通知

| 路径 | 方法 | 鉴权 | 说明 | 请求参数 / Body | 响应核心字段 |
|---|---|---|---|---|---|
| `/api/config` | `GET` | Cookie | 读取脱敏后的运行配置视图（不含明文 Key） | — | `{provider, permission, base_url, model, display_name, max_tokens, max_steps, temperature, retry_max_attempts, retry_mode, retry_interval_sec, api_key_set, api_key_masked, platform, work_dir, tools, model_in_library, thinking}` |
| `/api/config` | `POST` | Cookie | 热更新 LLM / 重试 / 步数配置并写入运行状态 | `{provider?, base_url?, api_key?, model?, max_tokens?, temperature?, max_steps?, retry_max_attempts?(1~15), retry_mode?("fixed"\|"backoff"), retry_interval_sec?(1~60)}` | `{ok: true, config}` |
| `/api/perm` | `GET` | Cookie | 查询当前安全权限模式 | — | `{mode}`（`readonly` / `ask` / `auto`） |
| `/api/perm` | `POST` | Cookie | 热切换权限模式并持久化 | `{mode: "readonly"\|"ask"\|"auto"}` | `{ok: true, mode}` |
| `/api/notify` | `GET` | Cookie | 查询系统完成通知偏好 | — | `{enabled, min_interval_ms}` |
| `/api/notify` | `POST` | Cookie | 开关任务完成系统通知并持久化 | `{enabled: bool}` | `{ok: true, enabled}` |

### 2.3 供应商与模型库

| 路径 | 方法 | 鉴权 | 说明 | 请求参数 / Body | 响应核心字段 |
|---|---|---|---|---|---|
| `/api/providers/list` | `GET` | Cookie | 列出供应商库与模型库（含 `active` 模型 id） | — | `{models, providers, active}` |
| `/api/providers/save` | `POST` | Cookie | 新增或按 `id` 更新供应商；若影响当前生效模型则立即热切换 | `{id, name?, base_url, protocol("openai"\|"anthropic"), key_source("env"\|"plain"), key_name?, key_value?, key_touched?, disabled?}` | `{ok: true, hot, providers, models, key_plain?}` |
| `/api/providers/delete` | `POST` | Cookie | 删除供应商，并将连接信息内联回其下模型避免失联 | `{provider}` | `{ok: true, detached, providers, models}` |
| `/api/models/list` | `GET` | Cookie | 列出脱敏模型库与供应商库 | — | `{models, providers, active}` |
| `/api/models/save` | `POST` | Cookie | 新增或按 `id` 更新模型条目；若为当前生效模型则热切换 | `{id, name?, provider_id?, base_url?, protocol?, key_source?, key_name?, key_value?, inherit_key?, ctx_in?, ctx_out?, vision?(三态 *bool), video?(三态 *bool), rpm?}` | `{ok: true, models, providers}` |
| `/api/models/save_batch` | `POST` | Cookie | 批量添加模型（已存在条目跳过不覆盖） | `{models:[{id,name?}], provider_id?, base_url?, protocol?, key_source?, key_name?, key_value?, ctx_in?, ctx_out?}` | `{ok: true, added, skipped, failed, added_ids, skipped_ids, failed_ids, models, providers}` |
| `/api/models/delete` | `POST` | Cookie | 从模型库删除条目（不中断当前运行会话） | `{model}` | `{ok: true, models}` |
| `/api/models/apply` | `POST` | Cookie | 将库中模型应用为当前生效模型并热切换；超窗时先自动压缩再复核（仍超返回 `409`） | `{model, key_value?, session_id?}` | `{ok: true, config}`；超窗返回 `409 {ok:false, error, code:"context_overflow"}` |
| `/api/models/test` | `POST` | Cookie | 流式连通测试（走客户端 RPM 节流）；可选逐档实测输入上下文窗口（1M 降至 8K） | `{provider_id?, protocol?, base_url?, model, key_source?, key_name?, key_value?, probe_context?}` | `{ok, status?, error?, probe?, ctx_in?}` |
| `/api/models/discover` | `POST` | Cookie | 拉取上游 `/models`（回退 `/v1/models`）模型清单 | `{provider_id?, protocol?, base_url?, key_source?, key_name?, key_value?}` | `{ok, models:[{id,name?,in_library?}], count?, endpoint?, key_from_active?, error?}` |

### 2.4 工作区、文件树与附件暂存

| 路径 | 方法 | 鉴权 | 说明 | 请求参数 / Body | 响应核心字段 |
|---|---|---|---|---|---|
| `/api/workspace` | `GET` | Cookie | 获取当前生效工作区根路径 | — | `{root}` |
| `/api/workspace` | `POST` | Cookie | 切换当前工作区（须为存在的绝对路径；空串仅清空运行态不落盘） | `{path}` | `{ok: true, root}` |
| `/api/workspaces` | `GET` | Cookie | 列出全部项目（工作区）分组及其显示名 | — | `{items}` |
| `/api/workspaces` | `PATCH` | Cookie | 修改项目显示名，或归档/恢复该项目下全部会话 | `{workspace, new_name?(*string), archive?(*bool)}` | `{ok: true}` |
| `/api/workspaces` | `DELETE` | Cookie | 删除整个项目及其全部会话（如为当前工作区则清空运行态） | Query: `workspace` | `{ok: true}` |
| `/api/tree` | `GET` | Cookie | 懒加载目录树（默认限制在工作区内；`picker=1` 允许浏览区外目录以选工作区） | Query: `path?`, `depth?(1~5)`, `picker?(1)` | `{root, path, items:[{name,path,is_dir,size,children?}], parent, read_error?}` |
| `/api/pick_folder` | `POST` | Cookie | 弹出平台目录选择器（Windows 调系统对话框；其他平台返回 `builtin:true` 走内置选择器） | — | `{ok, path, builtin?, start_path?, platform?}` |
| `/api/pick_file` | `POST` | Cookie | 弹出平台文件选择器（同上分流） | — | `{ok, path, builtin?, start_path?, platform?}` |
| `/api/stage_file` | `POST` | Cookie | 将工作区外的文件或目录复制到工作区 `attachments/`（目录上限 2000 文件 / 512 MiB） | `{path}` | `{ok: true, inside, staged_path, name, is_dir?, count?, reused?}` |
| `/api/upload_file` | `POST` | Cookie | 浏览器流式上传单个附件到工作区 `attachments/`（上限 20 MiB） | `multipart/form-data`，唯一字段 `file` | `{ok: true, staged_path, name}` |

### 2.5 会话、上下文、撤销、检查点与 Diff

| 路径 | 方法 | 鉴权 | 说明 | 请求参数 / Body | 响应核心字段 |
|---|---|---|---|---|---|
| `/api/sessions` | `GET` | Cookie | 按 `id` 查单个会话详情，或列举全部未归档 / 已归档会话 | Query: `id?` 或 `archived?(1)` | `{session}` 或 `{items}` |
| `/api/sessions` | `POST` | Cookie | 在当前工作区新建会话 | `{title?}` | `{session}` |
| `/api/sessions` | `PATCH` | Cookie | 重命名、归档/恢复，或迁移会话所属工作区 | `{id, title?, archived?(*bool), workspace?}` | `{ok: true}` |
| `/api/sessions` | `DELETE` | Cookie | 删除指定会话并清理关联外置结果目录 | Query: `id` | `{ok: true}` |
| `/api/sessions/rewind` | `GET` | Cookie | 查询会话的检查点步骤列表与最近 3 条可编辑用户消息 | Query: `id` | `{steps, editables}` |
| `/api/sessions/rewind` | `POST` | Cookie | 按检查点将工作区文件回滚到 `to_step` 之前（不改对话历史） | `{id, to_step}` | `{ok: true, result}` |
| `/api/context/compress` | `POST` | Cookie | 主动触发会话较早历史的摘要压缩（运行中/无可压缩返回 `409`，上游失败返回 `502`） | `{session_id?}` | `{ok: true, session_id, summarized, added, before, after, budget}` |
| `/api/undo` | `POST` | Cookie | 撤销最近一次文件写入快照 | — | `{ok, path?, remaining?, message?}` |
| `/api/diff` | `GET` | Cookie | 基于会话检查点按需计算文件当前内容与改动前的 unified diff | Query: `session_id`, `path`, `step?` | `{path, step?, existed?, diff, added?, removed?, compare?("current"), note?}` |

### 2.6 记忆、技能、插件与子智能体策略

| 路径 | 方法 | 鉴权 | 说明 | 请求参数 / Body | 响应核心字段 |
|---|---|---|---|---|---|
| `/api/memory` | `GET` | Cookie | 列出当前工作区的用户记忆 | — | `{items}` |
| `/api/memory` | `POST` | Cookie | 新增一条用户记忆 | `{content}` | `{ok: true, items}` |
| `/api/memory` | `PATCH` | Cookie | 更新指定记忆内容 | `{id, content}` | `{ok: true, items}` |
| `/api/memory` | `DELETE` | Cookie | 删除指定记忆 | Query: `id` | `{ok: true}` |
| `/api/skills` | `GET` | Cookie | 列出当前工作区已加载的技能（只读，来源于 `.codeforge/skills/*/SKILL.md`） | — | `{items:[{name, display_name, description, triggers, enabled, path}]}` |
| `/api/plugins` | `GET` | Cookie | 列出已配置的外部插件及其当前加载状态 | — | `{items:[{name, display_name, description, type, command, args, endpoint, path, enabled, configured}]}` |
| `/api/plugins` | `POST` | Cookie | 新增外部 MCP 插件（`mcp` stdio 或 `mcp-http` Streamable HTTP）并增量热加载 | `{name, display_name?, type?("mcp"\|"mcp-http"), command?, args?, endpoint?, description?, env?}` | `{ok: true, warning}` |
| `/api/plugins` | `PATCH` | Cookie | 启停外部插件并增量热加载/卸载 | `{name, enabled}` | `{ok: true, warning}` |
| `/api/plugins` | `DELETE` | Cookie | 删除外部插件并立即卸载其进程与工具 | Query: `name` | `{ok: true}` |
| `/api/builtin-plugins` | `GET` | Cookie | 列出全部内置插件及其启停状态、触发词与可调参数描述符 | — | `{items:[{id, name, purpose, when_to_use, enabled, triggers, setting?}]}` |
| `/api/builtin-plugins` | `PATCH` | Cookie | 启停内置插件或更新其数值参数（如 `goal_mode` 自循环轮数）并热生效 | `{id, enabled?(*bool), value?(*int)}` | `{ok: true, enabled}` |
| `/api/subagents` | `GET` | Cookie | 查询子智能体（多智能体协作）运行策略 | — | `{enabled, max_concurrent, max_allowed, max_steps, max_steps_allowed, steps_inherit, steps_effective, allow_write, allow_delete, allow_memory}` |
| `/api/subagents` | `POST` | Cookie | 热更新子智能体策略并持久化（指针语义，传哪些改哪些） | `{enabled?, max_concurrent?, max_steps?, allow_write?, allow_delete?, allow_memory?}` | `{ok: true, settings}` |

### 2.7 外观与平台扩展

| 路径 | 方法 | 鉴权 | 说明 | 请求参数 / Body | 响应核心字段 |
|---|---|---|---|---|---|
| `/api/appearance` | `GET` | Cookie | 查询自定义背景图配置 | — | `{background_set, blur, brightness}` |
| `/api/appearance` | `POST` | Cookie | 保存背景图路径、模糊度（0~40）、亮度（20~100）或清除背景 | `{background_path?, blur?, brightness?, clear?}` | `{ok: true, background, blur, brightness}` |
| `/api/appearance/background` | `GET` | Cookie | 返回当前自定义背景图二进制内容（未设置或不存在返回 `404`） | — | 图片字节流（`Cache-Control: no-store`） |
| `/api/appearance/pick` | `POST` | Cookie | 平台选图（Windows 对话框 / Termux `termux-storage-get`，失败降级内置选择器 / 其他走内置选择器） | — | `{ok, path?, builtin?, start_path?, degraded_from?, warning?}` |
| `/api/termux/tools` | `GET` | Cookie | 检测安卓 Termux 下 `termux-tools` 安装状态 | — | `{termux, installed, installing, failed, error}` |
| `/api/termux/tools` | `POST` | Cookie | 在 Termux 后台执行 `pkg install -y termux-tools`（幂等，完成后尝试授权存储） | — | `{ok: true, installed?\|installing?}` |

---

## 3. WebSocket 实时协议

- **端点**：`GET /ws`（需 `codeforge_token` Cookie；`Origin` 校验目前仅允许空或含 `127.0.0.1` / `localhost` / `[::1]`）。
- **源码位置**：`pkg/server/ws_handler.go`、`pkg/agent/agent.go`。
- **并发语义**：同一条 WS 连接支持同工作区内多会话并行运行，每会话独立取消槽；所有运行事件均由 WS 层统一附加 `session_id`。

### 3.1 客户端上行消息（`wsMessage`）

| `type` | 必填 / 常用字段 | 语义说明 |
|---|---|---|
| `user_message` | `session_id?`, `text`, `attachments?`, `thinking?` | 发起新一轮对话（`session_id` 为空时自动创建会话）；支持暂存附件路径与思考强度 |
| `steer` | `session_id`, `text`, `thinking?` | 运行中转向：在当前循环下一个步骤边界并入新指令；若该会话空闲则退化为 `user_message` |
| `regenerate` | `session_id`, `thinking?` | 撤回最后一轮助手回复并按原提问重新生成 |
| `edit_user_message` | `session_id`, `back`, `text`, `rollback_files?(默认 true)`, `thinking?` | 编辑倒数第 `back` 条用户提问并重跑，默认连带回滚其后的文件改动 |
| `continue_turn` | `session_id`, `thinking?` | 从中断或报错断点继续未完成轮次（不截断历史、不回滚文件、不追加假用户消息） |
| `retry` | `session_id`, `back?(默认 0)`, `rollback_files?(默认 true)`, `thinking?` | 断点重试：保留用户原话，截断其后未完成部分并可选回滚文件后重跑 |
| `rewind` | `session_id`, `to_step` | 手动按检查点将工作区文件回滚到 `to_step` 之前（不动历史） |
| `checkpoints` | `session_id` | 拉取当前会话检查点列表、可编辑白名单与 `resume_back` 锚点 |
| `new_session` | `title?` | 在当前工作区创建新会话并推送初始化帧 |
| `list_sessions` | — | 拉取全部未归档会话列表 |
| `load_session` | `session_id` | 切换到指定会话：尝试同步切换工作区，并下发历史快照、上下文、Todo 与检查点 |
| `hitl_decision` | `approval_id`, `approved` | 回传人工审批决定（批准 / 拒绝） |
| `context` | `session_id` | 主动查询指定会话当前上下文占用与统计 |
| `visibility` | `hidden` | 上报页面前后台可见性，用于系统完成通知抑制 |
| `cancel` | `session_id?` | 打断指定会话当前运行轮次（`session_id` 为空且仅一个会话在跑时停该会话） |

### 3.2 服务端下行帧

#### 连接、状态与同步帧

| `type` | 核心字段 | 触发时机与语义 |
|---|---|---|
| `ready` | `sessions`, `tools`, `config` | WS 建连成功首帧 |
| `session` | `session_id`, `title?` | 新建会话或运行轮次启动时确认会话 ID |
| `sessions` | `items` | 会话列表更新（新建、本轮收尾或响应 `list_sessions`） |
| `busy` | `session_id` | 指定会话进入运行态 |
| `idle` | `session_id?`, `reason?`, `note?` | 指定会话退出运行态或取消复位 |
| `history` | `session_id`, `title?`, `messages` | 切换会话或历史被截断后下发完整消息快照 |
| `context` | `session_id`, `used`, `raw`, `budget`, `messages`, `percent`, `compressed`, `over_budget`, `summarized`, `window`, `reserve`, `model`, `model_id`, `total_tokens`, `cache_hit`, `cache_miss` | 上下文占用与累计用量快照 |
| `todo` | `session_id`, `todos` | 任务清单实时刷新 |
| `checkpoints` | `session_id`, `steps`, `editables`, `resume_back` | 检查点列表、可编辑用户消息白名单及断点续跑锚点 |
| `subagent` | `subagent:{id, mode, status, detail, summary?}` | 子智能体与目标模式审查者实时进度推送 |
| `steer_queued` | `session_id` | 中途转向指令已入队确认 |
| `workspace_blocked` | `text` | 切换跨项目会话但存在后台任务无法切工作区时的独立提示帧 |
| `hitl_request` | `approval_id`, `session_id`, `tool`, `action`, `reason`, `detail`, `diff`, `subagent_id?`, `subagent_mode?` | 触发人工审批卡片，等待客户端 `hitl_decision` |

#### Agent 执行流帧（`pkg/agent.Event`，均带 `session_id`）

| `type` | 核心字段 | 语义说明 |
|---|---|---|
| `user` | `text` | 本轮用户输入已入历史 |
| `step` | `step` | 新 ReAct 步骤开始（会话级单调递增） |
| `text` | `text` | 助手正文流式增量 |
| `reasoning` | `text` | 思考过程流式增量 |
| `tool_pending` | `tool_name` | 工具调用参数正在流式生成（尚未执行） |
| `tool_call` | `tool_call_id`, `tool_name`, `tool_input`, `decision`, `reason?`, `diff_stats?`, `diff?` | 工具调用开始（含策略判定与编辑类预览 diff） |
| `tool_result` | `tool_call_id`, `tool_name`, `result:{success, data?, error?}` | 工具执行完成结果 |
| `retry` | `error`, `attempt`, `max_attempts` | 上游瞬时故障或空回合自动重试提示 |
| `compress` | `compress:{summarized, added, before, after, budget, window, incremental, degraded, reason?}` | 自动上下文压缩结果 |
| `edit` | `step`, `text` | 历史截断通知（随后伴随权威 `history` 帧） |
| `steer` | `text` | 转向指令已在步骤边界并入历史 |
| `rewind` | `text?`, `rewind` / `result` | 工作区文件已按检查点回滚 |
| `info` | `text` | 一般性告知（不改运行态，如视频跳过、保存告警、断点继续） |
| `done` | — | 本轮正常结束 |
| `warn` | `error` | 非用户过错导致本轮中止（如限流最终失败；前端不删乐观气泡） |
| `error` | `error` | 请求或执行错误 |

---

## 4. CLI 命令行入口

源码入口见 `cmd/agent/main.go`。

```text
codeforge [start]  [-config DIR] [-workdir DIR] [-no-open] [-continue] [-resume TARGET]
codeforge stop     [-config DIR]
codeforge restart  [-config DIR] [-workdir DIR] [-no-open] [-continue] [-resume TARGET]
```

| 子命令 / 选项 | 默认值 | 说明 |
|---|---|---|
| `start`（默认） | — | 前台启动 Web 服务；若已有实例运行且带 `-continue` / `-resume`，仅引导打开目标会话 |
| `stop` | — | 读取运行信息文件并调用 `/api/shutdown` 优雅停止运行中的实例 |
| `restart` | — | 尽力停止旧实例后重新启动 |
| `-config DIR` | `config` | 配置目录路径（支持可执行文件同级目录回退） |
| `-workdir DIR` | 空（自动解析） | 指定工作区根目录（须为存在的绝对路径） |
| `-no-open` | `false` | 启动后不自动打开浏览器（无 GUI 服务器 / Termux / 容器场景） |
| `-continue` | `false` | 续跑当前工作区最近更新的会话（等价于 `-resume last`） |
| `-resume TARGET` | 空 | 续跑指定会话：支持 `last`、会话 ID / 唯一前缀、或唯一会话标题（跨工作区自动切工作区） |

---

## 5. 外部插件对接协议

源码见 `pkg/tools/plugins/`，配置文件位于 `config/plugins.yaml`。所有外部插件工具统一适配为 `RemoteTool`，以 `<插件名>.<工具名>`（单工具插件为 `<插件名>`）注册进执行器。

| 插件 `type` | 传输方式 | 协议约定 | 当前支持范围 |
|---|---|---|---|
| `mcp` | 本地子进程 stdio | JSON-RPC 2.0（`protocolVersion: 2024-11-05`），启动执行 `initialize` -> `notifications/initialized` -> `tools/list`，调用走 `tools/call` | 仅 `tools`（`capabilities` 为空，未实现 `resources` / `prompts`） |
| `mcp-http` | Streamable HTTP (`POST`) | JSON-RPC 2.0（`protocolVersion: 2025-03-26`），`Accept: application/json, text/event-stream`，兼容一次性 JSON 与 SSE 响应 | 仅 `tools`（同上） |
| `http` | HTTP Webhook (`POST`) | 请求体 `{"name": "<tool>", "arguments": {...}}`；期望返回 `{"success": bool, "data": any, "error": string}`（非 JSON 响应作为纯文本成功返回） | 单工具端点，60 秒超时 |
| `wasm` | `wazero` 进程内沙盒（WASI `wasi_snapshot_preview1`，零 CGO） | 约定导出函数：`alloc(size i32) -> i32`、`manifest() -> i64`（可选，高 32 位长度 / 低 32 位偏移，返回 `{tools:[{name,description,input_schema}]}`）、`call(ptr i32, len i32) -> i64`（入参/出参均为 JSON） | 单工具或多工具自描述 |

---

## 6. 模型可见能力：内置工具、内置插件与技能约定

### 6.1 内置工具清单

源码见 `pkg/tools/builtin/`，全部经 `Executor.Execute` 统一受策略、审批、围栏、审计与结果外置约束。

| 工具名 | 副作用声明 (`SideEffect`) | 启用条件 | 功能说明 |
|---|---|---|---|
| `read_file` | `none` | 默认启用 | 读取工作区内文件（带行号分页，支持 docx/pptx/xlsx/pdf 文本抽取；视频明确报错；登记 `readSeen`） |
| `list_dir` | `none` | 默认启用 | 列举目录条目（默认跳过 `.git`/`node_modules`/`dist`/`vendor` 等） |
| `search_files` | `none` | 默认启用 | 纯 Go 目录内容子串检索（支持文件名 glob 与大小写选项） |
| `find_files` | `none` | 默认启用 | 按文件名模式查找工作区文件 |
| `tool_result_read` | `none` | 默认启用 | 按短 ID（`tr_*`）分页回读被 `ToolOutStore` 外置的超大工具结果 |
| `write_file` | `write` | 默认启用 | 新建或覆盖写入工作区文件（CAS + 先读后写 + 原子落盘 + 快照撤销 + 预览 diff） |
| `edit_file` | `write` | 默认启用 | 单次或批量精确旧串替换（CAS + 先读后写 + 原子落盘 + 快照撤销 + 预览 diff） |
| `delete_file` | `destructive` | 默认启用 | 删除工作区文件（需先读过 + CAS + 快照撤销） |
| `run_command` | `external`（只读白名单命令可动态收窄为 `none`） | 默认启用 | 跨平台异步执行 Shell 命令（进程组隔离 + 危险命令黑名单） |
| `save_memory` | `write` | 默认启用 | 写入当前工作区长期用户记忆（SQLite） |
| `todo_write` | `write` | 默认启用 | 整体替换并持久化当前会话任务清单，实时推送前端 |
| `web_fetch` | `external` | `web.enabled=true` | 抓取公网 HTTP(S) 网页正文（内置 SSRF 私网拦截与代理回落） |
| `web_search` | `external` | `web.enabled=true` 且配置搜索后端 | 联网搜索（支持 Tavily / SearxNG） |
| `create_skill` | `write` | 内置插件 `skill_creator` 开启 | 创建或迭代工作区 `.codeforge/skills/<name>/SKILL.md` |
| `delegate_subagents` | 未显式声明（只读模式按最严拒绝） | 内置插件 `multi_agent` 开启 | 并行委派最多 5 个互不重叠的 `explore` / `implement` 子智能体 |
| `goal_verify` | 未显式声明（只读模式按最严拒绝） | 内置插件 `goal_mode` 开启 | 启动独立只读+命令审查者实际运行验证目标，带证据返回判定结论 |

### 6.2 内置插件触发入口

源码见 `pkg/agent/builtin_plugins.go`，通过 `/api/builtin-plugins` 启停。

| 插件 `id` | 展示名 | 触发方式 / 触发词 | 关闭词 | 关联工具 |
|---|---|---|---|---|
| `skill_creator` | Skill Creator | 常驻注入（按调用时机启用） | — | `create_skill` |
| `multi_agent` | Multi-Agent | 常驻注入（按调用时机启用） | — | `delegate_subagents` |
| `plan` | Plan（计划模式） | 常驻注入，响应 `@plan` 或规划类请求 | — | 无（复用只读工具） |
| `goal_mode` | 目标模式 | `@goal_mode`、`@目标模式`（开启后跨步保持直至通过） | — | `goal_verify` |
| `vulnerability_research` | 漏洞挖掘 | `@vuln_hunt`、`@security_audit`、`@漏洞挖掘`、`@vulnerability_research` | `@结束审计`、`@结束漏洞挖掘` | 无（会话态持续注入） |
| `reverse_analysis` | 逆向分析 | `@reverse_analysis`、`@逆向分析` | `@结束分析`、`@结束逆向分析` | 无（会话态持续注入） |

### 6.3 技能文件约定

- **目录位置**：`<workspace>/.codeforge/skills/<slug>/SKILL.md`（`slug` 匹配 `^[a-z0-9][a-z0-9_-]{0,39}$`）。
- **Frontmatter 字段**：`name`、`display_name`、`description`、`triggers`（逗号分隔）、`enabled`（默认 `true`）。
- **唤起方式**：用户消息包含 `@<name>` 或命中任一触发词（子串、忽略大小写）时，当轮注入对应技能正文。
