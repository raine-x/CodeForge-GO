# CodeForge-Go 中文文档

[项目首页](../README.md) · [English](README_EN.md) · [接口清单](../API.md) · [Releases](https://github.com/raine-x/CodeForge-GO/releases)

CodeForge-Go 是自托管的本地编码智能体，启动后在浏览器中提供完整的项目工作台，支持 Windows x64、Linux x64 与 Android ARM64（Termux）。

![CodeForge-Go 工作台截图](media/codeforge-demo.png)

## 目录

- [功能说明](#功能说明)
- [快速开始](#快速开始)
- [命令行选项](#命令行选项)
- [部署方式](#部署方式)
- [配置与密钥](#配置与密钥)
- [开发与测试](#开发与测试)
- [许可](#许可)

---

## 功能说明

### 工作台与运行形态
- 单个可执行文件内嵌网页界面，不需要桌面环境或前端构建工具。本机、SSH 隧道后的无界面服务器、容器与 Android Termux 使用同一套交互。
- 右侧检视栏集中展示文件变更 Diff、检查点回滚、终端输出、任务清单与上下文占用；任务头实时记录本轮工作耗时，刷新或重启后保留最近一轮耗时。
- 探索类只读操作自动折叠分组，命令结果按轮次收进「执行过程」折叠块；回复中的静态 `svg` 围栏与单系列 `chart` JSON（`bar` / `line` / `pie`）会安全渲染为行内图片。

### 权限、审批与文件回滚
- 权限模式支持运行期热切换：`readonly`（只读）、`ask`（默认询问）、`accept_edits`（工作区内写/改自动放行，删除与命令仍需审批）、`auto`（自主，危险命令黑名单仍生效）。
- 需人工确认的文件改动会先展示 Diff 预览；审批请求托管在服务端，刷新页面或跨标签页可继续处理，并区分用户拒绝与超时。
- 所有写入遵循工作区围栏与先读后写约束，每步变更自动生成检查点，可回退到任意步骤之前或回滚整轮改动。

### 多模型、思考强度与上下文
- 在设置页管理供应商与模型库，支持 OpenAI 兼容接口与 Anthropic 协议，可测试连通性、探测真实上下文窗口、配置每模型 RPM 限流及图片/视频能力。
- 支持全局默认模型、每会话独立绑定模型与输入栏常用模型固定，切换模型时自动适配历史消息格式。
- 思考强度支持 8 个可选档位（`Disable`、`Minimal`、`Low`、`Medium`、`High`、`Xhigh`、`Max`、`Ultra`），全局默认启用 `Disable / Low / Medium / High / Xhigh / Max`，可在常规设置统一调整，也可在单个模型详情中单独覆盖。
- 上下文按模型独立校准并按需自动压缩，完整历史始终保留；超长工具输出自动落盘外置，智能体按需分段读取。常规页提供系统自检与按模型用量/缓存命中率统计。

### 执行控制与防护
- 同一工作区内支持多会话并发运行，会话间的运行状态、已读记录与撤销记录相互隔离；跨项目切换在有任务运行时会被拦截，防止任务落错目录。
- 运行中支持中途转向、随时打断、断点续跑（不截断历史）以及编辑历史提问并连带回滚文件重发。
- 内置连续工具失败保护：单轮内连续以相同参数重复失败时，第 2、3 次提醒模型换思路，第 5 次自动停止本轮（可在 `config/default.yaml` 中用 `agent.disable_loop_guard: true` 关闭）。
- 新会话首次请求完成后，后台静默生成简短会话标题并刷新侧栏，不覆盖用户手动修改的标题。

### 扩展能力
- **内置插件**：可在设置页开关与配置，包含技能创建（`skill_creator`）、并行子智能体（`multi_agent`，继承委派步骤模型且仅回传正文摘要）、计划模式（`@plan`，只读约束）、目标模式（`@goal_mode`，完成前须通过 `goal_verify` 实跑校验）、漏洞挖掘（`@vuln_hunt`）与逆向分析（`@reverse_analysis`）。
- **技能系统**：按内置、用户全局（`~/.codeforge/skills`）、兼容目录（`.claude/skills` / `.agents/skills`）与工作区（`.codeforge/skills`）四层加载；支持设置页新建、编辑、启停、删除与 `.zip` 导入导出，以及附属参考文档按需读取。
- **外部插件**：支持 MCP stdio、MCP Streamable HTTP、HTTP Webhook 与 WASM 插件热加载。

---

## 快速开始

### 获取可执行文件

可直接从 [Releases](https://github.com/raine-x/CodeForge-GO/releases) 下载对应平台产物，或使用 Go 1.25+ 从源码构建：

```powershell
# Windows (PowerShell)
$env:CGO_ENABLED = '0'
go build -trimpath -ldflags '-s -w' -o bin/codeforge.exe ./cmd/agent
```

```bash
# Linux / Android Termux
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o bin/codeforge ./cmd/agent

# 交叉编译三平台
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o bin/codeforge-windows-amd64.exe ./cmd/agent
CGO_ENABLED=0 GOOS=linux   GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o bin/codeforge-linux-amd64 ./cmd/agent
CGO_ENABLED=0 GOOS=android GOARCH=arm64 go build -trimpath -ldflags "-s -w" -o bin/codeforge-android-arm64 ./cmd/agent
```

### 设置密钥并启动

API Key 推荐通过系统环境变量提供（程序不读取 `.env` 文件）：

```bash
# Linux / Termux
export CODEFORGE_API_KEY="sk-..."
./bin/codeforge -config /path/to/config -workdir /path/to/project
```

```powershell
# Windows (PowerShell)
setx CODEFORGE_API_KEY "sk-..."
.\bin\codeforge.exe -config config
```

启动后访问 `http://127.0.0.1:8420/`，在界面中选择项目目录并在「设置 → 模型」中配置模型即可开始对话。

---

## 命令行选项

```text
codeforge [start]  [-config DIR] [-workdir DIR] [-no-open] [-continue] [-resume TARGET]
codeforge stop     [-config DIR]
codeforge restart  [-config DIR] [-workdir DIR] [-no-open] [-continue] [-resume TARGET]
```

| 选项 | 说明 |
|---|---|
| `-config DIR` | 配置目录，默认 `config` |
| `-workdir DIR` | 初始工作区目录（绝对路径），默认当前目录 |
| `-no-open` | 启动后不自动打开浏览器（无图形界面与 Termux 使用） |
| `-continue` | 恢复当前工作区最近更新的会话 |
| `-resume TARGET` | 按会话 ID、前缀、标题或 `last` 恢复指定会话（跨项目时自动切换工作区） |

---

## 部署方式

### 无界面服务器与容器

默认只监听 `127.0.0.1:8420`，推荐通过 SSH 端口转发访问：

```bash
# 服务器端
./codeforge-linux-amd64 -no-open -config /srv/codeforge/config -workdir /srv/myproject

# 本机转发后打开 http://127.0.0.1:8420
ssh -L 8420:127.0.0.1:8420 user@server
```

确需局域网直连时，可在 `config/default.yaml` 中将 `server.host` 改为 `0.0.0.0`。服务通过随机令牌与 HttpOnly Cookie 鉴权，仅建议在可信内网开放。

使用 systemd 常驻时，通过 `EnvironmentFile` 注入环境变量（权限设 `600`）：

```ini
[Unit]
Description=CodeForge
After=network.target

[Service]
ExecStart=/usr/local/bin/codeforge -no-open -config /srv/codeforge/config -workdir /srv/myproject
EnvironmentFile=/etc/codeforge/env
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

### Android Termux

```bash
chmod +x codeforge-android-arm64
termux-setup-storage
./codeforge-android-arm64 -no-open
```

随后在手机浏览器打开 `http://127.0.0.1:8420/`，内置目录选择器可直接浏览存储路径。

---

## 配置与密钥

| 文件 | 用途 |
|---|---|
| `config/default.yaml` | 仓库内置默认配置 |
| `config/local.yaml` | 手工本地覆盖（已忽略，不提交） |
| `config/providers.yaml` / `config/models.yaml` | 设置页管理的供应商与模型库（已忽略，不提交） |
| `~/.codeforge/state.yaml` | 界面修改的运行态配置投影 |
| `~/.codeforge/data.db` | 会话、检查点、记忆、Todo、插件态与用量库 |

`providers.yaml`、`models.yaml` 与 `local.yaml` 均支持 `${VAR}` 引用环境变量，加载时仅在内存中展开。未显式指定密钥时按 `CODEFORGE_API_KEY` → `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` → `LLM_API_KEY` 顺序读取。

---

## 开发与测试

```bash
gofmt -l .
go vet ./...
go test ./...
make test-web
```

对外 HTTP 路由、WebSocket 协议、CLI 参数与插件接口的完整定义见 [API.md](../API.md)，仓库协作约定与分层边界见 [AGENTS.md](../AGENTS.md)。

---

## 许可

**GPL-3.0 附加限制（禁止商业使用；商业使用须获得书面授权）。**

非标准 SPDX 许可，详见 [LICENSE](../LICENSE) 第 2 条与第 6 条。
