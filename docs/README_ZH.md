# CodeForge-Go 完整使用指南

<div align="center">
  <a href="media/codeforge-demo.png">
    <img src="media/codeforge-demo.gif" alt="CodeForge-Go 实时工作台演示" width="880">
  </a>
  <p><sub><a href="media/codeforge-demo.png">查看高清截图 (1280×760)</a> · <a href="../README.md">返回仓库主页</a> · <a href="README_EN.md">English Guide</a> · <a href="特性.md">特性与验证边界</a> · <a href="../API.md">权威接口清单</a></sub></p>
</div>

---

## 1. 概述与架构

CodeForge-Go 是一个用 Go 1.25+ 编写、以单文件静态二进制（`CGO_ENABLED=0`）交付的自托管 AI 编码智能体工作台。核心设计目标：

1. **零外部运行时依赖**：前端无 Webpack/Vite 构建步骤，Preact 10.26.4 与 OpenRender Core WASM（`web/dist/openrender.wasm`）通过 `go:embed` 直接内嵌进可执行文件。
2. **原生并发与工作区隔离**：浏览器在同一 WebSocket 连接内支持同项目、跨项目多任务并发运行；每个会话持有独立的工作区根路径、模型绑定、工具围栏（`SessionScope`）、文件撤销栈、阅读指纹及事件序列号（`event_seq`）。
3. **可审查、可回溯的本地控制**：所有文件写入、编辑、删除与 Shell 命令都经统一 `Executor` 做安全策略判定、路径锁内 CAS 校验与增量 Diff 预览；每一步均产生 SQLite 检查点。

完整调用链：

```text
浏览器工作台 (web/dist)
   ├── HTTP REST / WebSocket (/ws, event_seq 重放)
   v
pkg/server (ApprovalBroker 审批托管 / 会话工作区映射)
   v
pkg/agent (ReAct 主循环 / 只读并发 / 四档压缩 / Plan & Goal 钩子 / 子智能体)
   ├── pkg/llm (ModelPool 热池 / SSE 适配器 / 客户端预约式 RPM 限流)
   └── pkg/tools.Executor
          ├── pkg/security (Policy 判定 / JSONL 审计日志)
          ├── pkg/tools/builtin (FS CAS 围栏 / 17 个内置工具) -> pkg/backend
          └── pkg/tools/plugins (MCP stdio / MCP Streamable HTTP / HTTP / wazero WASM)
```

---

## 2. 工作台交互特性

### 左侧多项目导航与工作区管理
- **跨项目真并发**：左侧按工作区目录分组管理会话；在同一浏览器页面内打开多个项目或同项目多个任务并发执行，各任务互不干扰。
- **快捷检索与归档**：常用项目与任务支持置顶排序，不常用的任务可随时归档，也可用 `Ctrl+K` 跨项目定位历史消息与工作区文件。

### 对话区与输入区
- **OpenRender WASM + 原生可视化**：实时流式输出 Markdown、代码高亮、对齐表格、LaTeX 公式、SVG 矢量图及单系列统计图表（```` ```chart ```` 支持 `bar` / `line` / `pie`）。
- **围绕输入框的上下文进度边框**：输入区外沿圆角边框根据当前会话的压缩占比实时绘制平滑进度环（随 `ResizeObserver` 自适应宽高变化；接近阈值时转为暖色提醒，达到压缩预算即闭环并自动触发摘要压缩）。
- **动作栏工时与模型标签**：回复左下动作条直接显示本轮实际模型与服务端精确统计的耗时（`工作了 X 时间`），移除多余顶栏状态杂音。
- **快捷引用与编辑**：
  - `@` 唤起文件选择器、技能、内置插件或同项目历史结论引用；
  - 空白输入框按 `↑` 快速编辑最新可重发提问并连带回滚后续文件改动；
  - 任务运行中直接发消息默认转为 `steer`（在下一个步骤边界平滑并入上下文）。

### 右侧任务检视栏（`Ctrl+\`）
- **紧凑可调宽度**：桌面端默认以 `280px` 最小宽度贴靠显示，收放时采用平滑滑出/加宽过渡；拖拽左侧边线可在 `280px ~ 640px` 之间无级调节宽度。
- **四大实用面板**：
  1. **变更**：自动索引本会话改动的全部文件，按需计算并预览 Unified Diff（含执行前待审批 Diff 预览），支持逐步骤将工作区文件回滚至检查点之前；
  2. **终端**：集中展示 `run_command` 历史命令、退出码、耗时与输出片段；
  3. **计划**：实时同步智能体维护的结构化 `todo` 清单进度；
  4. **上下文**：展示生效模型、输入窗口、压缩预算、提示词缓存命中率，以及「立即压缩上下文」手动触发入口。

### 设置与扩展管理
通过左下角「设置」打开全屏/居中面板（统一样式，仅在「设置 → MCP 服务」保留外部插件入口）：
- **常规设置**：执行运行时自检（`/api/doctor`）、查看持久化按模型 Token 用量与缓存统计（`/api/cost`），调整重试次数、退避模式、最大步数及全局默认思考等级。
- **模型与供应商管理**：左（供应商 + 6 大官方预设）、中（模型清单 + 一键发现 + 批量添加）、右（连接协议、密钥来源、视觉/视频三态开关、RPM 限流、`probe_context` 窗口实测）三栏管理，修改即热生效。
- **记忆 / 技能 / 内置插件 / 子智能体 / 外观**：支持用户记忆 CRUD、四层技能在线编辑与 `.zip` 安全导入导出、内置插件开关与动态表单（如 Goal Mode 轮数上限）、子智能体并发与写删权限策略，以及浅色/深色/自定义背景图和输入框外观调节。

---

## 3. 快速安装与启动

### 方式一：本地源码构建

环境要求：**Go 1.25 或更高版本**（验证与前端测试需 Node.js 20+）。

```bash
git clone https://github.com/raine-x/CodeForge-GO.git
cd CodeForge-GO

# Linux / macOS
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o bin/codeforge ./cmd/agent
./bin/codeforge -config config
```

```powershell
# Windows PowerShell
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o bin/codeforge.exe ./cmd/agent
.\bin\codeforge.exe -config config
```

### 方式二：Makefile（带 Make 工具环境）

```bash
make build           # 编译本机可执行文件到 bin/
make run             # 编译并启动（默认加载 config/）
make stop            # 调用 /api/shutdown 优雅关闭运行中实例
make restart         # 停止旧实例并重新构建启动
make all-platforms   # 交叉编译 Windows amd64 / Linux amd64 / Android ARM64
```

### CLI 子命令与参数完整说明

| 命令 / 参数 | 默认值 | 说明 |
|---|---|---|
| `codeforge [start]` | 默认子命令 | 启动服务并托管 Web 工作台；若同配置实例已在运行且带有续跑参数则直接打开目标会话 |
| `codeforge stop` | — | 读取运行信息并优雅停止实例 |
| `codeforge restart` | — | 停止旧实例并重启 |
| `-config DIR` | `config` | 配置目录（若当前目录不存在则尝试从可执行文件同级目录回退） |
| `-workdir DIR` | 自动解析 | 指定启动默认打开的工作区绝对目录 |
| `-no-open` | `false` | 启动后不自动弹出浏览器（适用于服务器、容器与 Termux） |
| `-continue` | `false` | 续跑当前工作区最近一次会话（等同于 `-resume last`） |
| `-resume TARGET` | 空 | 按 `last`、会话 ID/唯一前缀或会话标题继续已有任务 |

---

## 4. 部署场景指南

### 局域网与远程服务器部署（SSH / 端口转发 / systemd）

1. 默认配置只监听本机回环 `127.0.0.1:8420`。通过 SSH 访问远程主机最安全的方式是端口转发：
   ```bash
   ssh -L 8420:127.0.0.1:8420 user@your-server
   # 随后在服务器上以无浏览器模式启动：
   ./codeforge -config config -no-open -workdir /path/to/repo
   ```
2. 如需直接暴露给受信任的局域网 IP 访问，可在 `config/local.yaml` 修改 `server.host: "0.0.0.0"`（服务内置会话 Cookie 与严格 Origin 校验）。生产公网建议挂载在带 TLS 反向代理（Nginx/Caddy）与额外访问控制之后。

### Android Termux（ARM64）

```bash
chmod +x codeforge-android-arm64
./codeforge-android-arm64 -config config -no-open
```

- 启动后在手机浏览器打开终端输出的地址即可完整操作工作台。
- 若使用安卓内置扩展，内置页面「设置 → 常规」支持一键检查/安装 `termux-tools` 并申请存储权限；配套移动应用经验接口位于 `/api/memory/phone`。

---

## 5. 配置与密钥管理

仓库内的 [`config/default.yaml`](../config/default.yaml) 存放缺省安全基线；**个人本地覆盖请写在 `config/local.yaml`（已被 `.gitignore` 忽略）**。

```yaml
# config/local.yaml 示例
server:
  port: 8420

llm:
  provider: "openai"                   # openai | anthropic
  base_url: "https://api.deepseek.com"
  model: "deepseek-chat"
  # 密钥建议直接留空，程序会自动读取环境变量或模型库中的引用变量

agent:
  context_compress_ratio: 0.90         # 上下文压缩阈值 = (窗口 - 输出预留) × 比例
  tool_out_spill_bytes: 8192           # 大结果外置阈值

web:
  enabled: true
  search_provider: tavily              # tavily | searxng
  api_key_env: "TAVILY_API_KEY"
```

- **密钥加载规则**：出于安全约定，CodeForge-Go **不会扫描 `.env` 文件**。请通过操作系统环境变量注入（如 `CODEFORGE_API_KEY`、`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`TAVILY_API_KEY`），或在浏览器设置页中配置每条供应商/模型所引用的 `${ENV_VAR}`。
- **YAML 环境变量展开**：所有 YAML 配置均支持 `${VAR}` 占位符，未设置时安全视为空值并在启动日志提示，不会阻断启动。

---

## 6. 开发与完整测试流程

凡改动代码或对外能力，提交前请完整运行下列验证（零外部费用，不访问真实大模型）：

```bash
gofmt -l .                 # 检查 Go 代码格式化
go vet ./...               # 静态语法与类型检查
go test ./...              # 全部 16 个 Go 模块单元测试与并发压力测试
make test-web              # 全部 5 组前端零依赖 Node 回归测试（含 OpenRender WASM）
make test-browser          # 基于本机 Edge/Chromium 的无头浏览器端到端 UI 交互回归测试
```

- **说明**：`make test-web` 会依次运行 `openrender.test.js`、`render_md.test.js`、`attachments.test.js`、`picker.test.js` 和 `sessions.test.js`；若仅在无 `make` 的 Windows PowerShell 下运行，可执行：
  ```powershell
  Get-ChildItem web/test/*.test.js | ForEach-Object { node $_.FullName; if ($LASTEXITCODE -ne 0) { throw "Failed: $_" } }
  ```
- **端到端真实模型测试（默认跳过）**：`CODEFORGE_E2E=1 go test ./pkg/server/ -run TestE2ELiveLLM -v -timeout 600s`（需设置真实 API Key 并按需启用）。

---

## 7. 开源协议

本项目基于 [GNU General Public License v3.0 (GPL-3.0) + 禁止商用附加条款](LICENSE) 许可，详见仓库根目录 [`LICENSE`](../LICENSE)。
