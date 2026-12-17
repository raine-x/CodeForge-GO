<div align="center">

# CodeForge-Go

**纯 Go 静态编译的自托管 AI 编码智能体工作台**

单个零 CGO 二进制 · Preact + OpenRender WASM 浏览器工作台 · SQLite 持久化 · 跨项目多会话并发

[![Go](https://img.shields.io/badge/Go-1.25%2B-00ADD8?style=flat-square&logo=go)](go.mod)
[![Build](https://img.shields.io/badge/CGO-0%20Static-2ea44f?style=flat-square)](#快速开始)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20Android%20Termux-4c566a?style=flat-square)](#跨平台编译与发布)
[![License](https://img.shields.io/badge/License-GPL--3.0%20Non--Commercial-orange?style=flat-square)](LICENSE)

[中文文档](docs/README_ZH.md) · [English](docs/README_EN.md) · [特性与验证边界](docs/特性.md) · [接口清单 (API.md)](API.md) · [发布流程](docs/releasing.md)

<br>

<a href="docs/media/codeforge-demo.png">
  <img src="docs/media/codeforge-demo.gif" alt="CodeForge-Go 编码工作台演示：派发任务、编辑代码、运行测试并生成 SVG 流程图与 Diff 检视" width="920">
</a>

<sub>真实工作流演示：提问 → 读代码 → 修改单测 → 跑通 `go test` → 绘制流程图 SVG → Diff 检视与检查点回滚（<a href="docs/media/codeforge-demo.png">查看高清截图</a>）</sub>

</div>

---

## 为什么选择 CodeForge-Go

CodeForge-Go 把终端编码智能体做成了**单文件、低内存、可审查、可回滚的浏览器工作台**：无需 Node.js、Docker 或 Python 运行时（`CGO_ENABLED=0`），双击或一条命令即可在 Windows、Linux 或 Android Termux 拉起本地服务与界面。

| 维度 | CodeForge-Go | 传统 CLI 智能体 |
|---|---|---|
| 部署体积 | 单个纯 Go 静态二进制，内嵌前端静态资源与 WASM 内核 | 依赖 Node.js / Python 运行时与大量包依赖 |
| 并发与隔离 | 同工作区与跨项目多会话真并发，每个会话独立工作区围栏与状态机 | 单终端串行执行，切换项目需要重开窗口 |
| 上下文透明 | 输入框边框实时环绕显示上下文压缩余量，支持微压缩与手动一键压缩 | Token 用量黑盒，容易在超窗后隐式截断 |
| 变更与审计 | 写删前先预览 Unified Diff，路径锁内 CAS + 自动快照 + 按步检查点回滚 | 修改直接落盘，缺乏结构化 Diff 与断点回溯 |
| 扩展与扩展生态 | 内置插件内核 v2 + 四层技能引擎 + MCP（stdio/HTTP）/ Webhook / WASM | 工具调用与技能系统耦合，缺乏统一权限围栏 |

---

## 核心能力

### 1. 端到端编码与工程工作台
- **从需求到验证的清晰时间线**：AI 读文件、检索代码、批量编辑与执行命令按阶段自动折叠归组，保留干练的执行脉络；任务运行中随时可用 `转向` 在下一步边界纠偏。
- **右侧任务检视栏（`Ctrl+\`）**：桌面端默认保持 `280px` 紧凑宽度（可拖宽至 `640px`），集中查看每一步改动的 `变更` Unified Diff 与检查点回滚、`终端` 完整命令与测试输出、`计划` Todo 进度及 `上下文` 用量压缩。
- **OpenRender WASM 内嵌渲染**：零构建前端直接流畅渲染流式 Markdown、内联架构图 SVG、单系列数据图表（`bar` / `line` / `pie`）、表格与数学公式；回复底部直接标明生效模型与服务端精确工时（`工作了 X 时间`）。
- **无压迫感的上下文提示**：输入框外沿边框随上下文压缩占比动态环绕推进，接近阈值自动提示并触发分档摘要压缩，完整保留会话原件与多项目隔离。

### 2. 安全围栏、人工审批与检查点回滚
- **四档运行权限**：随时切换 `只读（readonly）` / `请求（ask）` / `编辑自动（accept_edits）` / `自主（auto）`，全部 17 个内置工具与外部插件工具强制经 `Executor.Execute` 统一校验与 JSONL 审计。
- **先读后写与内存并发锁**：工作区边界通过 `backend.Backend.Realpath` 与 `FS` 围栏锁定（覆盖撤销还原）；改写与删除强制先读后写、引用计数路径锁内 CAS 原子写盘，并在执行前于侧栏及检视器生成 `diff`。
- **服务端托管审批与断点恢复**：未决人工审批由服务端 `ApprovalBroker` 托管，多标签页同步决议、刷新页面或重连后通过 `event_seq` 补放无缝衔接；每步写入保留检查点，随时可把文件回滚到指定步骤之前。

### 3. 多模型热池、跨模型历史与精细限流
- **六大常用预设 + 多供应商管理**：设置面板三栏式管理供应商与模型库（内置 DeepSeek、OpenAI、Google Gemini、Kimi、GLM、MiniMax 预设及自定义 OpenAI / Anthropic 协议），支持模型发现、连通与输入上下文窗口实测（1M 自动向下探底）及常用模型置顶快切。
- **会话级独立模型与单轮切模**：同一项目多个会话可绑定各自模型与思考强度档位（枚举级或 token 预算滑条），也支持单轮临时覆盖并自动做跨模型历史适配与三态视觉/视频能力门控。
- **四档上下文压缩与大结果外置**：压缩预算 = `(上下文窗口 − 输出预留) × 压缩比例`，达到阈值自动保留完整历史原件并生成分档摘要；超过 8 KiB 的工具输出无损转存 `~/.codeforge/toolout/`，模型可通过 `tool_result_read` 分页按需回读。

### 4. 内置插件内核 v2、四层技能与开放协议
- **内置插件内核 v2**：`Skill Creator`（动态新建/迭代技能）、`Multi-Agent`（并发委派最多 5 个子智能体）、`Plan`（`@plan` 强制进入只读探索锁定态，直到输出完整方案并 `@exit_plan`）、`Goal Mode`（`@goal_mode` 绑定独立审查者做证据验证后才允许结束）、`漏洞挖掘`（`@vuln_hunt`）与 `逆向分析`（`@reverse_analysis`）。
- **四层技能引擎 v2**：按 `builtin < global < compat (.claude/skills, .agents/skills) < workspace (.codeforge/skills)` 合并覆盖，渐进式披露减少系统提示污染，支持 `@技能 arg=val` 模板参数与安全 `.zip` 打包导入导出。
- **四种外部插件驱动**：统一适配为 `RemoteTool` 并接入工作台权限策略，兼容本地 **MCP stdio**、远端 **MCP Streamable HTTP**、**HTTP Webhook** 以及进程内沙盒 **wazero WASM** 模块。

---

## 快速开始

### 从源码编译运行（需要 Go 1.25+）

```bash
git clone https://github.com/raine-x/CodeForge-GO.git
cd CodeForge-GO

# 配置系统环境变量中的 API Key（不读取 .env，也可启动后在网页端设置）
export CODEFORGE_API_KEY="sk-your-key"        # Linux / macOS
# $env:CODEFORGE_API_KEY = "sk-your-key"      # Windows PowerShell

# 编译当前平台静态二进制并启动（默认监听 http://127.0.0.1:8420）
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o bin/codeforge ./cmd/agent
./bin/codeforge -config config
```

> Windows PowerShell 下可直接执行 `go build -trimpath -ldflags "-s -w" -o bin/codeforge.exe ./cmd/agent`，随后运行 `.\bin\codeforge.exe -config config`（若仓库带有 `Makefile`，也可使用 `make run`）。启动后浏览器将自动打开 `http://127.0.0.1:8420`，使用 `-no-open` 可仅在后台/服务端启动。

### CLI 常用命令

```text
codeforge [start]  [-config DIR] [-workdir DIR] [-no-open] [-continue] [-resume TARGET]
codeforge stop     [-config DIR]
codeforge restart  [-config DIR] [-workdir DIR] [-no-open] [-continue] [-resume TARGET]
```

- `-workdir DIR`：绑定目标项目绝对路径作为默认工作区。
- `-continue` / `-resume TARGET`：继续上次会话，或按 ID、标题/唯一前缀直接恢复指定会话（若已有运行中实例则直接跳转打开）。

### 跨平台编译与发布

```bash
make all-platforms   # 一次性产出 windows-amd64.exe、linux-amd64、android-arm64 到 bin/
```

---

## 仓库目录导航

| 路径 | 职责 |
|---|---|
| [`cmd/agent/`](cmd/agent) | CLI 入口、参数解析、进程生命周期、插件与服务装配 |
| [`config/`](config) | YAML 加载、`${VAR}` 环境变量展开、界面状态回写与预设库 |
| [`pkg/agent/`](pkg/agent) | ReAct 主循环、只读批并发调度、多档压缩、检查点、子智能体与目标核验 |
| [`pkg/llm/`](pkg/llm) | OpenAI/Anthropic SSE 流式适配、`ModelPool` 热池、重试与预约式 RPM 节流 |
| [`pkg/tools/`](pkg/tools) | 工具接口、统一执行器 `Executor`、大结果外置及 `builtin` / `plugins` 驱动 |
| [`pkg/security/`](pkg/security) | 四档策略判定（fail-closed 正则）与 JSONL 审计日志 |
| [`pkg/server/`](pkg/server) | 47 条 HTTP REST 路由、WebSocket 实时流、`ApprovalBroker` 与事件补放 |
| [`pkg/plugins/`](pkg/plugins) | 内置插件内核 v2 元数据、激活态机与扩展钩子 |
| [`pkg/skills/`](pkg/skills) | 四层技能解析、模板展开、资源读取与 `.zip` 安全打包 |
| [`pkg/store/`](pkg/store) | 纯 Go SQLite 持久化、FTS/检索过滤、用量与每模型校准 |
| [`web/dist/`](web/dist) | 零构建 Preact 前端源码与 OpenRender WASM 核心（内嵌进二进制） |
| [`docs/`](docs) | [中文指南](docs/README_ZH.md) · [English](docs/README_EN.md) · [特性与验证边界](docs/特性.md) · [发布文档](docs/releasing.md) |

---

## 许可协议

本项目基于 [GNU General Public License v3.0 (GPL-3.0) + 禁止商用附加条款](LICENSE) 发布：允许学习、研究、个人自部署及社区贡献，禁止未经授权的商业销售、包装分发收费或托管 SaaS 牟利。
