# CodeForge-Go · API.md

> 本文档是 CodeForge-Go 对外暴露功能的权威接口清单，覆盖 HTTP REST API、WebSocket 协议、CLI 入口、外部插件对接协议，以及内置工具 / 内置插件 / 技能触发约定。
> 凡新增、修改或删除任何对外暴露的接口或触发入口，必须在同一个 commit 中同步更新本文件（见 [AGENTS.md](AGENTS.md)）。

---

## 浏览器工作台

Web 工作台通过同源路径加载内嵌的 Preact 10.26.4。页面布局、会话侧栏、聊天交互、工具与审批卡片、模型管理、设置及检视面板由组件渲染。切换会话时按会话 ID 恢复流式片段，重连时按各自的事件序号补放。运行时无需 Node.js 或外部 CDN。

Web 端通过同源静态资源 `/openrender.wasm`（application/wasm）加载 OpenRender Core。前台助手消息按文本增量更新，切回运行中的会话时用该会话的未完成正文恢复解析。公式、SVG、图表等特殊内容以及内核不可用时，当前段落回退至原有 Markdown 渲染器。段落结束和历史回放使用同一套定稿规则。HTTP API、WebSocket 帧和 Android 原生客户端保持不变。

在「供应商管理 → 新建供应商」可选择 DeepSeek、OpenAI、Google（Gemini）、Kimi、GLM 或 MiniMax 预设。预设填入可编辑的名称、OpenAI 兼容协议、Base URL 和环境变量名。切换时清空明文密钥，选回「自定义」恢复原先的自定义连接字段。仅点击保存时调用现有供应商保存接口。

访问 `/` 打开任务工作台。左栏提供已置顶区块与会话/项目置顶排序，按项目组织任务并列出待审批请求（移除左栏 MCP 概览展示，MCP 插件管理保留于「设置 → MCP 服务」）；中间保留任务目标、执行步骤与结论，右栏按需查看变更、命令输出、计划和上下文。文件差异与检查点回滚继续使用会话接口。

`Ctrl+\` 开关检视栏，`Ctrl+K` 或点击侧栏「新建任务」上方的「全局搜索」打开全局搜索（覆盖任务、消息正文、项目、记忆、技能与当前工作区文件，命中消息可直接定位高亮），`Ctrl+Enter` 或 `Shift+Enter` 提交。输入框为空时按 `↑` 可编辑服务端允许重发的最近目标。输入 `@` 可选择文件、技能、内置插件或引用同一项目中已有任务的最近结论。`Esc` 优先关闭弹层或检视栏，其次中断当前任务。

任务目标以右对齐的气泡呈现（不撑满整行，也不再带「目标」标题）。点气泡旁的编辑按钮时，该气泡就地展开成输入框，底部输入区同时收起。输入框随内容增高，取消和发送按钮位于右下角。空白内容禁用发送，按 Esc 取消，Ctrl+Enter 或 Command+Enter 重新发送。

悬停项目名可查看工作区路径。设置中的模型管理使用供应商、模型、详情三栏，供应商栏提供新建和编辑入口。编辑供应商配置时沿用已有的启停状态。

运行时任务头显示「工作中 X」，本轮结束后取消顶栏「已完成」字样并将「工作了 X 时间」（秒 / 分秒 / 小时分）放到回复底部操作栏；计时由服务端算（`busy.started_at`、`idle.worked_ms`、`work_done.worked_ms`），最近一轮的耗时随 `ready` / `sessions` 帧下发，刷新页面后仍能显示；输入区边框支持随上下文占比环绕进度条并在达到压缩上限时形成全环绕。

命令执行行出了结果就折进「执行过程」折叠块（默认折着，展开可见命令原文与输出），时间线从正文回复开始；末尾不再挂「执行记录」汇总块（内容都在检视栏里）。

模型菜单按服务端提供的档位显示思考强度滑条。可拖动后松手选档，拖动过程中指针移出滑条也会继续跟随；也可点击档位文字，或在滑条获得焦点后用方向键、`Home` 和 `End` 调整。数字预算模式继续使用 token 预算滑条。

## 1. 鉴权与通用约定

### 1.1 鉴权方式

- **浏览器会话 Cookie（绝大多数 `/api/*` 与 `/ws`）**：
  - 服务启动时生成 32 位十六进制随机令牌，访问 `/` 静态入口时通过 `Set-Cookie: codeforge_token=<token>; Path=/; HttpOnly; SameSite=Strict` 下发并刷新。
  - 所有经过 `requireAuth` 的接口均校验 `codeforge_token` Cookie；缺失或无效返回 `401 Unauthorized`：
    ```json
    {"error": "unauthorized"}
    ```
  - **令牌失效自愈**：服务重启会换新令牌，此时 401 响应会**同时下发新的 `codeforge_token` Cookie**；客户端在 401 后重试一次即可继续，不必让用户刷新页面。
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
| `/api/config` | `GET` | Cookie | 读取脱敏后的运行配置视图（不含明文 Key） | — | `{provider, permission, base_url, model, display_name, max_tokens, max_steps, temperature, retry_max_attempts, retry_mode, retry_interval_sec, api_key_set, api_key_masked, platform, work_dir, tools, pinned_models, thinking_levels, all_thinking_levels, model_in_library, thinking}` |
| `/api/config` | `POST` | Cookie | 热更新 LLM / 重试 / 步数 / 全局思考强度档位并写入运行状态（LLM 变更同时失效 ModelPool） | `{provider?, base_url?, api_key?, model?, max_tokens?, temperature?, max_steps?, retry_max_attempts?(1~15), retry_mode?("fixed"\|"backoff"), retry_interval_sec?(1~60), thinking_levels?([string])}` | `{ok: true, config}` |
| `/api/perm` | `GET` | Cookie | 查询当前安全权限模式 | — | `{mode}`（`readonly` / `ask` / `accept_edits` / `auto`） |
| `/api/perm` | `POST` | Cookie | 热切换权限模式并持久化（`accept_edits` 对工作区内写/改自动放行，命令与删除仍审批） | `{mode: "readonly"\|"ask"\|"accept_edits"\|"auto"}` | `{ok: true, mode}` |
| `/api/doctor` | `GET` | Cookie | 运行态系统自检（模型密钥/热池、策略正则有效性、Diff 契约、工作区、插件与技能状态） | — | `{status("ok"\|"warn"\|"error"), platform, cached_models, checks:[{name, status, detail}]}` |
| `/api/cost` | `GET` | Cookie | 按模型聚合查询持久化 Token 消耗与提示词缓存命中率 | Query: `session_id?` | `{global:{models, summary}, session_id?, session?:{models, summary}}` |
| `/api/notify` | `GET` | Cookie | 查询系统完成通知偏好 | — | `{enabled, min_interval_ms}` |
| `/api/notify` | `POST` | Cookie | 开关任务完成系统通知并持久化 | `{enabled: bool}` | `{ok: true, enabled}` |

### 2.3 供应商与模型库

| 路径 | 方法 | 鉴权 | 说明 | 请求参数 / Body | 响应核心字段 |
|---|---|---|---|---|---|
| `/api/providers/list` | `GET` | Cookie | 与 `/api/models/list` 共用响应，列出供应商库、含 `thinking` 规格的模型库、当前全局 `active` 模型与 `pinned` 常用列表 | — | `{models, providers, active, pinned}` |
| `/api/providers/save` | `POST` | Cookie | 新增或按 `id` 更新供应商；失效 ModelPool 缓存，若影响当前生效模型则立即热切换 | `{id, name?, base_url, protocol("openai"\|"anthropic"), key_source("env"\|"plain"), key_name?, key_value?, key_touched?, disabled?}` | `{ok: true, hot, providers, models, key_plain?}` |
| `/api/providers/delete` | `POST` | Cookie | 删除供应商，将连接信息内联回其下模型并失效 ModelPool 缓存 | `{provider}` | `{ok: true, detached, providers, models}` |
| `/api/models/list` | `GET` | Cookie | 列出脱敏模型库、供应商库、常用固定列表与全局/单模型解析后的 `thinking` 规格 | — | `{models, providers, active, pinned, thinking_levels, all_thinking_levels}` |
| `/api/models/save` | `POST` | Cookie | 新增或按 `id` 更新模型条目并失效对应 ModelPool 句柄；若为当前生效模型则热切换 | `{id, name?, provider_id?, base_url?, protocol?, key_source?, key_name?, key_value?, inherit_key?, ctx_in?, ctx_out?, vision?(三态 *bool), video?(三态 *bool), rpm?, thinking_levels?([string])}` | `{ok: true, models, providers}` |
| `/api/models/save_batch` | `POST` | Cookie | 批量添加模型（已存在条目跳过不覆盖，新增条目同步失效 ModelPool） | `{models:[{id,name?}], provider_id?, base_url?, protocol?, key_source?, key_name?, key_value?, ctx_in?, ctx_out?}` | `{ok: true, added, skipped, failed, added_ids, skipped_ids, failed_ids, models, providers}` |
| `/api/models/delete` | `POST` | Cookie | 从模型库删除条目并失效 ModelPool 对应句柄（不中断当前运行会话） | `{model}` | `{ok: true, models}` |
| `/api/models/apply` | `POST` | Cookie | 将库中模型应用为全局默认生效模型并热切换；超窗时先自动压缩再复核（仍超返回 `409`） | `{model, key_value?, session_id?}` | `{ok: true, config}`；超窗返回 `409 {ok:false, error, code:"context_overflow"}` |
| `/api/models/pinned` | `GET` | Cookie | 查询输入栏快速切换区固定的常用模型 ID 列表 | — | `{pinned: [string]}` |
| `/api/models/pinned` | `POST` | Cookie | 更新并持久化常用固定模型 ID 列表（自动去重清洗） | `{models: [string]}` | `{ok: true, pinned: [string]}` |
| `/api/models/test` | `POST` | Cookie | 流式连通测试（走客户端 RPM 节流）；可选逐档实测输入上下文窗口（1M 降至 8K） | `{provider_id?, protocol?, base_url?, model, key_source?, key_name?, key_value?, probe_context?}` | `{ok, status?, error?, probe?, ctx_in?}` |
| `/api/models/discover` | `POST` | Cookie | 拉取上游 `/models`（回退 `/v1/models`）模型清单 | `{provider_id?, protocol?, base_url?, key_source?, key_name?, key_value?}` | `{ok, models:[{id,name?,in_library?}], count?, endpoint?, key_from_active?, error?}` |

### 2.4 工作区、文件树与附件暂存

| 路径 | 方法 | 鉴权 | 说明 | 请求参数 / Body | 响应核心字段 |
|---|---|---|---|---|---|
| `/api/workspace` | `GET` | Cookie | 获取当前生效工作区根路径 | — | `{root}` |
| `/api/workspace` | `POST` | Cookie | 切换默认工作区视图（须为存在的绝对路径；空串仅清空默认运行态不落盘；普通切换同目录幂等返回 200）。传入 project_name（含空字符串）则创建项目及首个会话，同目录或已有空工作区含归档返回 409 | `{path, project_name?}` | `{ok: true, root, session_id?}` |
| `/api/workspaces` | `GET` | Cookie | 列出全部项目（工作区）分组及其显示名与置顶时间戳（已置顶项目优先） | — | `{items}` |
| `/api/workspaces` | `PATCH` | Cookie | 修改项目显示名、置顶/取消置顶，或归档/恢复该项目下全部会话 | `{workspace, new_name?(*string), pinned?(*bool), archive?(*bool)}` | `{ok: true, pinned?, pinned_at?}` |
| `/api/workspaces/pinned` | `GET` | Cookie | 列出全部已置顶项目（按 `pinned_at` 倒序） | — | `{pinned:[{workspace, workspace_name, pinned_at}]}` |
| `/api/workspaces/pinned` | `POST` | Cookie | 置顶或取消置顶指定项目（非空路径按 `filepath.Clean` 归一化）并广播 `sessions` 事件 | `{workspace, pinned?(默认 true)}` | `{ok: true, workspace, pinned, pinned_at, pinned_items}` |
| `/api/workspaces/pinned` | `DELETE` | Cookie | 取消置顶指定项目并广播 `sessions` 事件 | Query: `workspace` | `{ok: true, workspace, pinned: false, pinned_at: 0}` |
| `/api/workspaces` | `DELETE` | Cookie | 删除整个项目及其全部会话（仅当该目标工作区有运行中会话时返回 409；如为当前默认工作区则清空运行态） | Query: `workspace` | `{ok: true}` |
| `/api/tree` | `GET` | Cookie | 懒加载目录树（默认限制在工作区内；`picker=1` 允许浏览区外目录以选工作区） | Query: `path?`, `depth?(1~5)`, `picker?(1)` | `{root, path, items:[{name,path,is_dir,size,children?}], parent, read_error?}` |
| `/api/pick_folder` | `POST` | Cookie | 弹出平台目录选择器（Windows 调系统对话框；其他平台返回 `builtin:true` 走内置选择器） | — | `{ok, path, builtin?, start_path?, platform?}` |
| `/api/pick_file` | `POST` | Cookie | 弹出平台文件选择器（同上分流） | — | `{ok, path, builtin?, start_path?, platform?}` |
| `/api/stage_file` | `POST` | Cookie | 将工作区外的文件或目录复制到目标工作区 `attachments/`（可选指定 `session_id` 或 `workspace`，默认当前工作区；目录上限 2000 文件 / 512 MiB） | `{path, session_id?, workspace?}` | `{ok: true, inside, staged_path, name, is_dir?, count?, reused?}` |
| `/api/upload_file` | `POST` | Cookie | 浏览器流式上传单个附件到目标工作区 `attachments/`（可选 Query `session_id` 或 `workspace` 覆盖默认工作区；上限 20 MiB） | Query: `session_id?` / `workspace?`；Body: `multipart/form-data`，唯一字段 `file` | `{ok: true, staged_path, name}` |

### 2.5 会话、上下文、撤销、检查点与 Diff

| 路径 | 方法 | 鉴权 | 说明 | 请求参数 / Body | 响应核心字段 |
|---|---|---|---|---|---|
| `/api/sessions` | `GET` | Cookie | 按 `id` 查单个会话详情，或列举全部未归档 / 已归档会话（列表按置顶优先排序，含 `pinned_at` 与 `workspace_pinned_at` 字段） | Query: `id?` 或 `archived?(1)` | `{session}` 或 `{items}` |
| `/api/sessions` | `POST` | Cookie | 新建会话（默认归属当前工作区，可选 `workspace` 指定绝对目录） | `{title?, workspace?}` | `{session}` |
| `/api/sessions` | `PATCH` | Cookie | 重命名、归档/恢复、置顶/取消置顶，或迁移会话所属工作区（目标会话运行中禁止迁移，返回 409） | `{id, title?, archived?(*bool), pinned?(*bool), workspace?}` | `{ok: true, pinned?, pinned_at?}` |
| `/api/sessions/pinned` | `GET` | Cookie | 列举全部未归档的已置顶会话（按 `pinned_at` 倒序） | — | `{pinned}` |
| `/api/sessions/pinned` | `POST` | Cookie | 置顶或取消置顶指定会话（已置顶空白会话不会被复用或折叠）并广播 `sessions` 事件 | `{id, pinned?(默认 true)}` | `{ok: true, id, pinned, pinned_at, pinned_items}` |
| `/api/sessions/pinned` | `DELETE` | Cookie | 取消置顶指定会话并广播 `sessions` 事件 | Query: `id` | `{ok: true, id, pinned: false, pinned_at: 0}` |
| `/api/sessions` | `DELETE` | Cookie | 删除指定会话并清理关联文件撤销栈/阅读指纹与外置结果目录 | Query: `id` | `{ok: true}` |
| `/api/sessions/rewind` | `GET` | Cookie | 查询会话的检查点步骤列表与最近 3 条可编辑用户消息 | Query: `id` | `{steps, editables}` |
| `/api/sessions/rewind` | `POST` | Cookie | 按检查点将工作区文件回滚到 `to_step` 之前（不改对话历史） | `{id, to_step}` | `{ok: true, result}` |
| `/api/sessions/model` | `POST` | Cookie | 为指定会话独立绑定/切换模型（走 ModelPool 热切换，不动全局默认与其它会话；`model_id` 传空恢复跟随全局默认） | `{session_id, model_id}` | `{ok: true, session_id, model_id, display_name, context}`；超窗返回 `409 {ok:false, error, code:"context_overflow"}` |
| `/api/context/compress` | `POST` | Cookie | 主动触发会话较早历史的摘要压缩（运行中/无可压缩返回 `409`，上游失败返回 `502`） | `{session_id?}` | `{ok: true, session_id, summarized, added, before, after, budget}` |
| `/api/diff` | `GET` | Cookie | 基于会话检查点按需计算文件当前内容与改动前的 unified diff | Query: `session_id`, `path`, `step?` | `{path, step?, existed?, diff, added?, removed?, compare?("current"), note?}` |

### 2.6 记忆、技能、插件与子智能体策略

| 路径 | 方法 | 鉴权 | 说明 | 请求参数 / Body | 响应核心字段 |
|---|---|---|---|---|---|
| `/api/memory` | `GET` | Cookie | 列出当前工作区的用户记忆 | — | `{items}` |
| `/api/memory` | `POST` | Cookie | 新增一条用户记忆 | `{content}` | `{ok: true, items}` |
| `/api/memory` | `PATCH` | Cookie | 更新指定记忆内容 | `{id, content}` | `{ok: true, items}` |
| `/api/memory` | `DELETE` | Cookie | 删除指定记忆 | Query: `id` | `{ok: true}` |
| `/api/skills` | `GET` | Cookie | 列出四层合并后的全部生效技能（含层级、参数、附属资源、模型/工具提示与正文） | — | `{items:[{name, display_name, description, triggers, trigger_spec, args, model_hint, tool_allow, resources, metadata, enabled, scope, path, body}]}` |
| `/api/skills` | `POST` | Cookie | 在指定层级（`workspace` / `global`）创建或更新技能及附属资源文件 | `{name, scope?, display_name?, description?, triggers?, trigger_spec?, args?, model_hint?, tool_allow?, metadata?, enabled?, body, files?}` | `{ok: true, name, scope, path}` |
| `/api/skills` | `PATCH` | Cookie | 切换指定层级技能的 `enabled` 开关并原子写回 `SKILL.md` | `{name, scope?, enabled}` | `{ok: true, name, enabled}` |
| `/api/skills` | `DELETE` | Cookie | 删除指定层级（`workspace` / `global`）下的技能目录 | Query: `name`, `scope?` | `{ok: true, name}` |
| `/api/skills/export` | `GET` | Cookie | 将指定技能及其附属资源打包为标准 `.zip` 下载 | Query: `name` | `application/zip` 二进制流（`<name>.zip`） |
| `/api/skills/import` | `POST` | Cookie | 安全导入技能 `.zip` 包（防 zip bomb、符号链接与路径穿越） | Query: `scope?("workspace"\|"global")`，`multipart/form-data`（`file`）或原始 zip body | `{ok: true, name, scope, resources, path}` |
| `/api/plugins` | `GET` | Cookie | 列出已配置的外部插件及其当前加载状态 | — | `{items:[{name, display_name, description, type, command, args, endpoint, path, enabled, configured}]}` |
| `/api/plugins` | `POST` | Cookie | 新增外部 MCP 插件（`mcp` stdio 或 `mcp-http` Streamable HTTP）并增量热加载 | `{name, display_name?, type?("mcp"\|"mcp-http"), command?, args?, endpoint?, description?, env?}` | `{ok: true, warning}` |
| `/api/plugins` | `PATCH` | Cookie | 启停外部插件并增量热加载/卸载 | `{name, enabled}` | `{ok: true, warning}` |
| `/api/plugins` | `DELETE` | Cookie | 删除外部插件并立即卸载其进程与工具 | Query: `name` | `{ok: true}` |
| `/api/builtin-plugins` | `GET` | Cookie | 由插件内核 v2 元数据驱动列出全部内置插件、激活模式、触发/关闭词与动态 `settings_schema` | — | `{items:[{id, name, purpose, when_to_use, enabled, triggers, close_triggers, activation, settings_schema, settings, setting?}]}` |
| `/api/builtin-plugins` | `PATCH` | Cookie | 启停内置插件或更新动态 `settings`（兼容旧 `value` 数值参数），热生效并落盘 | `{id, enabled?(*bool), settings?(map), value?(*int)}` | `{ok: true, enabled, settings?}` |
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

### 2.8 全局搜索

| 路径 | 方法 | 鉴权 | 说明 | 请求参数 / Body | 响应核心字段 |
|---|---|---|---|---|---|
| `/api/search` | `GET` | Cookie | 跨项目、会话、消息正文（仅文本块）、用户记忆、技能与当前/已登记工作区文件的全局检索 | Query: `q`（必填，1~500 字符）, `types?`（逗号分隔：`project`/`session`/`message`/`memory`/`skill`/`file`）, `workspace?`, `archived?`（`all`\|`0`\|`1`，默认 `all`）, `limit?`（1~100，默认 `40`） | `{ok: true, query, total, truncated, counts:{project?, session?, message?, memory?, skill?, file?}, results:[{type, id, title, subtitle?, snippet?, workspace?, workspace_name?, session_id?, seq?, role?, origin?, archived?, message_count?, memory_id?, skill_name?, scope?, enabled?, path?, full_path?, updated_at?, score}]}` |

---

## 3. WebSocket 实时协议

- **端点**：`GET /ws`（需 `codeforge_token` Cookie；单条上行消息上限 4 MiB；`Origin` 校验采用严格 URL 解析：允许空 Origin、与 `r.Host` 完全同源（原生支持局域网 IP 访问），或请求与来源主机均为严格本机回环地址）。
- **源码位置**：`pkg/server/ws_handler.go`、`pkg/server/approval_broker.go`、`pkg/agent/agent.go`。
- **并发与断连语义**：同一条 WS 连接支持同工作区内多会话并行运行；HITL 审批由服务端 `ApprovalBroker` 托管，页面刷新或存在其它标签页时不会丢失未决审批；运行事件均带 `session_id` 与会话单调递增 `event_seq`（支持断线重连 `replay` 补放）。

### 3.1 客户端上行消息（`wsMessage`）

| `type` | 必填 / 常用字段 | 语义说明 |
|---|---|---|
| `user_message` | `session_id?`, `text`, `attachments?`, `thinking?`, `model_id?` | 发起新一轮对话（`session_id` 为空时自动创建会话）；支持暂存附件路径、思考强度与单轮临时 `model_id` 覆盖 |
| `steer` | `session_id`, `text`, `thinking?` | 运行中转向：在当前循环下一个步骤边界并入新指令；若该会话空闲则退化为 `user_message` |
| `regenerate` | `session_id`, `thinking?` | 撤回最后一轮助手回复并按原提问重新生成 |
| `edit_user_message` | `session_id`, `back`, `text`, `rollback_files?(默认 true)`, `thinking?` | 编辑倒数第 `back` 条用户提问并重跑，默认连带回滚其后的文件改动 |
| `continue_turn` | `session_id`, `thinking?` | 从中断或报错断点继续未完成轮次（不截断历史、不回滚文件、不追加假用户消息） |
| `retry` | `session_id`, `back?(默认 0)`, `rollback_files?(默认 true)`, `thinking?` | 断点重试：保留用户原话，截断其后未完成部分并可选回滚文件后重跑 |
| `rewind` | `session_id`, `to_step` | 手动按检查点将工作区文件回滚到 `to_step` 之前（不动历史） |
| `checkpoints` | `session_id` | 拉取当前会话检查点列表、可编辑白名单与 `resume_back` 锚点 |
| `new_session` | `title?`, `workspace?` | 同一工作区优先复用未归档、未置顶、未运行、无消息和工时、未绑定模型的默认空会话。指定其他标题或无可复用会话时创建，并推送初始化帧 |
| `list_sessions` | — | 拉取全部未归档会话列表 |
| `load_session` | `session_id` | 切换到指定会话：尝试同步切换工作区，下发历史快照、上下文、Todo、检查点及该会话未决审批 |
| `replay` | `session_id`, `last_seq` | 断线重连后按 `last_seq` 请求补放缓冲窗口内遗漏的事件帧及未决审批 |
| `hitl_decision` | `approval_id`, `approved` | 回传人工审批决定（批准 / 拒绝；可由刷新或其它标签页提交） |
| `context` | `session_id` | 主动查询指定会话当前上下文占用与生效模型统计 |
| `visibility` | `hidden` | 上报页面前后台可见性，用于系统完成通知抑制 |
| `cancel` | `session_id?` | 打断指定会话当前运行轮次（含断连托管中的后台轮次） |

### 3.2 服务端下行帧

#### 连接、状态与同步帧

| `type` | 核心字段 | 触发时机与语义 |
|---|---|---|
| `ready` | `sessions`, `tools`, `config`, `running_sessions`, `pending_approval_ids`, `worked` | WS 建连成功首帧（含当前未决审批 ID 集合供前端重连去重，随后自动补推所有未决 `hitl_request`；`worked` 是各会话最近一轮的耗时，前端据此在刷新后仍显示「工作了 X 时间」） |
| `session` | `session_id`, `title?` | 新建会话或运行轮次启动时确认会话 ID |
| `sessions` | `items`, `worked` | 会话列表更新（新建、本轮收尾、置顶变更或响应 `list_sessions`）；`items` 含 `pinned_at` 与 `workspace_pinned_at`，`worked` 是各会话最近一轮的耗时（毫秒） |
| `busy` | `session_id`, `event_seq`, `started_at` | 指定会话进入运行态；`started_at` 是**内核侧**计时起点（Unix 毫秒），前端据此显示运行中的计时 |
| `idle` | `session_id?`, `event_seq?`, `reason?`, `note?`, `worked_ms` | 指定会话退出运行态或取消复位；`worked_ms` 是本轮耗时（毫秒，由服务端算） |
| `work_done` | `session_id`, `event_seq`, `started_at`, `worked_ms`, `interrupted` | 被打断 / 被新任务取代的那一轮收尾：只交耗时，不动运行态（`idle` 会清掉新任务的忙状态） |
| `history` | `session_id`, `title?`, `messages` | 切换会话或历史被截断后下发完整消息快照 |
| `context` | `session_id`, `used`, `raw`, `budget`, `messages`, `percent`, `compressed`, `over_budget`, `summarized`, `window`, `reserve`, `model`, `model_id`, `session_model_id`, `default_model_id`, `total_tokens`, `cache_hit`, `cache_miss` | 会话生效模型上下文占用与累计用量快照 |
| `todo` | `session_id`, `todos` | 任务清单实时刷新 |
| `checkpoints` | `session_id`, `steps`, `editables`, `resume_back` | 检查点列表、可编辑用户消息白名单及断点续跑锚点 |
| `subagent` | `session_id`, `event_seq`, `subagent:{id, mode, status, detail, summary?}` | 子智能体与目标模式审查者实时进度推送 |
| `steer_queued` | `session_id` | 中途转向指令已入队确认 |
| `workspace_blocked` | `text` | 会话绑定的工作区目录不可用或已删除时只回放历史并提示。各会话在独立 `SessionScope.Workspace` 内并发执行（支持跨项目并发），仅当绑定目录不可用时执行与回滚会被拒绝（WS 返回会话错误，HTTP 回滚返回 409）；删除仍有运行中会话的项目或迁移运行中的会话返回 409 |
| `hitl_request` | `approval_id`, `session_id`, `tool`, `action`, `reason`, `detail`, `diff`, `subagent_id?`, `subagent_mode?` | 触发人工审批卡片，等待任意在线标签页回传 `hitl_decision` |
| `hitl_resolved` | `approval_id`, `session_id`, `approved`, `cancelled` | 审批已被决议或取消时广播，供多标签页同步收起卡片 |
| `replay_done` | `session_id`, `latest_seq` | `replay` 补放完成确认 |
| `replay_gap` | `session_id`, `latest_seq` | 请求的 `last_seq` 早于环形缓冲窗口，提示前端回退全量 `load_session` |

#### Agent 执行流帧（`pkg/agent.Event`，均带 `session_id` 与 `event_seq`）

| `type` | 核心字段 | 语义说明 |
|---|---|---|
| `user` | `text` | 本轮用户输入已入历史 |
| `step` | `step`, `model_id` | 新 ReAct 步骤开始（会话级单调递增，含本步实际路由模型 ID） |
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

### 助手消息中的图形与表格

助手回复的流式展示和历史回放共用以下约定。会话保存、复制和 WebSocket 文本均保留原始 Markdown。

- 裸 SVG 或说明符为 `svg` 的围栏直接显示为居中图片。无语言或 `xml` 围栏以 SVG 开头时也会识别。建议提供 `viewBox` 和 `title`，使用内部渐变与标记。脚本、外部引用、格式错误或超过 512 Ki 个 UTF-16 码元的内容回退为源码。展示源码示例可使用 `html` 围栏或行内代码。
- `chart` 围栏接受单系列 JSON，如 `{"type":"line","title":"延迟（毫秒）","labels":["周一","周二"],"values":[12,9]}`。支持 `bar`、`line`、`pie`，标签与数值一一对应，共 1 至 12 项。饼图数值须非负且总和大于零。无效数据保留源码。
- 表格允许省略最外侧竖线。表格与默认列居中，列分隔符 `:---`、`:---:`、`---:` 分别指定左、中、右对齐。窄屏仅在表格内部横向滚动。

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
| `skill_read_resource` | `none` | 默认启用 | 按需读取已加载技能目录内的附属参考文档/模板（防 `..` 与软链逃逸，上限 256 KiB） |
| `write_file` | `write` | 默认启用 | 新建或覆盖写入工作区文件（CAS + 先读后写 + 原子落盘 + 快照撤销 + 预览 diff） |
| `edit_file` | `write` | 默认启用 | 单次或批量精确旧串替换（CAS + 先读后写 + 原子落盘 + 快照撤销 + 预览 diff） |
| `delete_file` | `destructive` | 默认启用 | 删除工作区文件（需先读过 + CAS + 快照撤销 + 预览 diff） |
| `run_command` | `external`（只读白名单命令可动态收窄为 `none`） | 默认启用 | 跨平台异步执行 Shell 命令（进程组隔离 + 加固命令黑名单） |
| `save_memory` | `write` | 默认启用 | 写入当前工作区长期用户记忆（SQLite） |
| `todo_write` | `write` | 默认启用 | 整体替换并持久化当前会话任务清单，实时推送前端 |
| `web_fetch` | `external` | `web.enabled=true` | 抓取公网 HTTP(S) 网页正文（内置 SSRF 私网拦截与代理回落） |
| `web_search` | `external` | `web.enabled=true` 且配置搜索后端 | 联网搜索（支持 Tavily / SearxNG） |
| `create_skill` | `write` | 内置插件 `skill_creator` 开启 | 创建或迭代工作区 / 全局（`scope=global`）技能及附属资源文件（带 `DiffProvider` 预览） |
| `delegate_subagents` | 未显式声明（只读模式按最严拒绝） | 内置插件 `multi_agent` 开启 | 并行委派最多 5 个互不重叠的 `explore` / `implement` 子智能体，继承委派步骤的实际模型，摘要仅收集正文，排除推理草稿 |
| `goal_verify` | 未显式声明（只读模式按最严拒绝） | 内置插件 `goal_mode` 开启 | 启动独立只读+命令审查者实际运行验证目标，带证据返回判定结论 |

### 6.2 内置插件触发入口（Plugin Kernel v2）

源码见 `pkg/plugins/`（`kernel.go`、`registry.go`、`builtin.go`），单点注册、元数据驱动，通过 `/api/builtin-plugins` 启停与动态配置；`session_engaged` 会话态持久化于 SQLite `plugin_session_states`。

| 插件 `id` | 展示名 | 激活模式与触发词 | 关闭词 | 关联工具 / 硬约束 |
|---|---|---|---|---|
| `skill_creator` | Skill Creator | `always`（常驻静态注入） | — | `create_skill` |
| `multi_agent` | Multi-Agent | `always`（常驻静态注入） | — | `delegate_subagents` |
| `plan` | Plan（计划模式） | `always`（命中 `@plan` / `@计划模式` 进入硬只读锁） | `@exit_plan`、`@结束计划` | `BeforeModel` 仅暴露只读工具 + `ToolHook` 双重拦截写操作 |
| `goal_mode` | 目标模式 | `trigger_once`（`@goal_mode` / `@目标模式` / `@目标`；账本打开期间持续生效） | — | `goal_verify` + `BeforeFinish` 硬门控（未验证拦截收尾）+ `max_rounds` 动态设置 |
| `vulnerability_research` | 漏洞挖掘 | `session_engaged`（`@vuln_hunt`、`@security_audit`、`@漏洞挖掘`、`@vulnerability_research`） | `@结束审计`、`@结束漏洞挖掘` | SQLite 持久化多轮会话态 |
| `reverse_analysis` | 逆向分析 | `session_engaged`（`@reverse_analysis`、`@逆向分析`） | `@结束分析`、`@结束逆向分析` | SQLite 持久化多轮会话态 |

### 6.3 技能引擎 v2 约定

源码见 `pkg/skills/`（`parser.go`、`loader.go`、`package.go`）。

- **四层目录与覆盖优先级（低 -> 高）**：`builtin`（内嵌只读） < `global`（`~/.codeforge/skills/<slug>/`，可用 `CODEFORGE_SKILLS_DIR` 覆盖） < `compat`（`<workspace>/.claude/skills/` 与 `.agents/skills/`） < `workspace`（`<workspace>/.codeforge/skills/<slug>/`）；`slug` 须匹配 `^[a-z0-9][a-z0-9_-]{0,39}$`。
- **Frontmatter 字段（`yaml.v3` 完整解析）**：`name`、`display_name`、`description`、`triggers`（兼容逗号字符串、字符串数组或 `{keywords, regex, files}` 对象）、`args`（`[{name, description, required, default}]`）、`model_hint`、`tool_allow`、`metadata`、`enabled`（默认 `true`）。
- **唤起与渐进式披露**：常驻静态区仅注入精简索引；命中 `@<name>` / 关键词 / 正则 / 文件 glob 时在动态区展开 `{{arg}}` 参数模板（支持 `@skill k=v` 传参）并列出附属资源清单，按需经 `skill_read_resource` 读取；支持 `.zip` 安全导入导出。

### 连续工具失败保护

单轮内连续的单工具步骤若工具名、规范化参数和失败结果相同，第 2、3 次发送 `info` 并临时提示模型，第 5 次保存结果并停止本轮。成功、不同结果或多工具批次中断计数。命令非零退出码也纳入判断，不改变原工具 success 字段。主任务与子任务单独计数。可在 YAML 中设置 `agent.disable_loop_guard: true` 关闭。

## 移动端工具选择与应用经验（2026-12-13）

上行 `user_message`、`edit_user_message`、`continue_turn`、`retry`、`regenerate` 可带 `phone_tools`，元素是 phone 插件内的原始名称，如 `["screen_observe","ui_click"]`。空数组隐藏全部手机工具。省略或 null 时只在用户输入包含 @phone、操控手机或手机操控时提供兼容入口。此字段只限制工具声明，仍与 hidden_tools、只读限制和技能白名单取交集，不改变执行授权。中途 steer 不改变原请求列表。

通过现有 HTTP 鉴权访问 `/api/memory/phone`。GET 返回 `{"items":{"id":"文档正文"}}`。PUT 请求体为 `{"id":"demo","old":"","content":"新正文"}`，old 为空表示新建，更新与删除须提供原正文，content 为空表示删除。成功返回 `{"ok":true}`。ID 使用 1 至 160 个小写英文字母、数字、点、下划线或连字符，正文最多 512 KiB。参数错误返回 400，旧值不一致返回 409。经验存于当前 CFG 实例的 SQLite，跨工作区共享，不自动拼入通用用户记忆。手机工具的 app_manage 新增 open 动作别名，原 launch 和 switch 继续有效。
