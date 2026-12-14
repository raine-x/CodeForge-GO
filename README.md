<div align="center">

# CodeForge-Go

自托管的本地编码智能体，单文件启动，浏览器即工作台。

Self-hosted local coding agent — single executable, browser workbench.

<p>
  <a href="https://github.com/raine-x/CodeForge-GO/releases"><img src="https://img.shields.io/github/v/release/raine-x/CodeForge-GO?include_prereleases&style=flat-square&color=2563eb&label=Release" alt="Release"></a>
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20Android%20Termux-334155?style=flat-square" alt="Platforms">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0%20Non--Commercial-475569?style=flat-square" alt="License"></a>
</p>

<p>
  <a href="docs/README_ZH.md">中文文档</a> ·
  <a href="docs/README_EN.md">English</a> ·
  <a href="docs/%E7%89%B9%E6%80%A7.md">特性总览</a> ·
  <a href="API.md">API 文档</a> ·
  <a href="https://github.com/raine-x/CodeForge-GO/releases">下载发行版</a>
</p>

</div>

---

<div align="center">
  <img src="docs/media/codeforge-demo.gif" alt="CodeForge-Go 工作台演示" width="920">
  <p><sub>从复现测试失败、右侧 Diff 预览与人工审批、修改代码并重跑通过，到自动命名和检查点回滚（<a href="docs/media/codeforge-demo.png">查看高清静态图</a>）</sub></p>
</div>

---

## 与常见编码智能体的差异

CodeForge-Go 不依赖特定 IDE，也不受限于纯终端交互。它在本地或服务器上运行单个可执行文件，把对话、变更审查、终端记录与回滚放进同一个浏览器页面里。

| 维度 | 常见 CLI / IDE 插件形态 | CodeForge-Go |
|---|---|---|
| 使用入口 | 绑定终端排版或特定编辑器窗口 | 单文件自带网页工作台，打开浏览器即可操作 |
| 跨设备场景 | 无桌面服务器看 Diff 不便，移动端难使用 | Windows、无界面 Linux 服务器（SSH 转发）与 Android Termux 使用同一界面 |
| 审批与回滚 | 终端滚动确认，刷新或断连常中断任务 | 审批前在右侧直接查看 Diff 预览，刷新页面或多标签页不丢审批，按步骤检查点回滚 |
| 模型与思考强度 | 全局切换单一模型，思考参数多为固定预设 | 按会话独立绑定模型、固定常用模型，8 档思考强度（`Disable` 至 `Ultra`）可全局或按模型自选 |
| 长任务控制 | 出错或卡住时往往只能重来 | 运行中可随时转向、打断、断点续跑或编辑重发；连续相同工具失败自动提醒并止损 |
| 扩展与展示 | 多以文本流输出，技能和插件分散管理 | 内置模式与四层技能在界面统一管理并支持 `.zip` 迁移，回复直接渲染静态 SVG 与图表 |

---

## 核心体验

### 1. 任务工作台

界面分为项目侧栏、主时间线与右侧检视栏。读文件、搜目录等探索过程会自动折叠成摘要行，命令执行按轮次收进「执行过程」折叠块，避免长输出淹没正文。右侧检视栏集中查看变更 Diff、检查点、终端记录、任务清单与上下文占用；任务头实时记录当前耗时，结束后保留最近一轮工作时长。回复中的静态 SVG 与单系列数据图表（柱状图、折线图、饼图）会直接显示为行内图片。

### 2. 可控与可逆

权限提供四档运行期切换：`只读`、`请求`、`编辑自动`（工作区内写/改自动放行，删文件与命令仍需确认）、`自主`。所有文件操作受当前项目目录约束，未读取过的文件不允许凭空覆写；每一次修改都会记录检查点，可直接回退到某一步之前或清空本会话全部文件变更。多个会话切换项目时，若存在运行中任务会拦截跨目录执行，防止改动落错仓库。

### 3. 多模型与多会话

同一工作区内可以同时运行多个会话，互不串流。设置页支持维护多家 OpenAI 兼容与 Anthropic 供应商、测试连接并探测真实上下文窗口。每个会话都能单独指定模型，切换模型后历史对话可继续衔接。输入框下方的思考强度滑条只显示用户勾选的档位，支持「全局默认 + 单模型覆盖」。新会话完成首轮对话后，后台会自动生成简短标题并刷新侧栏，不覆盖手工修改的名称。

### 4. 内置模式与扩展体系

- **内置模式**：可在设置页按需开关，涵盖计划模式（`@plan`，强制只读规划）、目标验证模式（`@goal_mode`，完成前须通过独立实跑验证）、并行子智能体（`multi_agent`，将子任务拆给多个隔离执行体并汇总正文结论）、技能创建（`skill_creator`），以及安全审计与逆向分析工作流。
- **技能与外部插件**：技能支持内置、用户全局、兼容目录与项目工作区四层覆盖，可在界面新建、编辑、启停及 `.zip` 导入导出；外部能力支持通过 MCP（stdio / Streamable HTTP）、HTTP Webhook 与 WASM 接入。

---

## 快速上手

### 1. 获取程序

从 [Releases](https://github.com/raine-x/CodeForge-GO/releases) 下载对应平台的可执行文件：

| 平台 | 文件 |
|---|---|
| Windows x64 | `codeforge-windows-amd64.exe` |
| Linux x64 | `codeforge-linux-amd64` |
| Android ARM64 (Termux) | `codeforge-android-arm64` |

### 2. 配置密钥并启动

通过环境变量提供模型密钥（不读取 `.env` 文件），然后启动服务：

```powershell
# Windows (PowerShell)
$env:CODEFORGE_API_KEY = "sk-..."
.\codeforge-windows-amd64.exe -workdir C:\path\to\project
```

```bash
# Linux / Android Termux
export CODEFORGE_API_KEY="sk-..."
chmod +x codeforge-linux-amd64
./codeforge-linux-amd64 -no-open -workdir /path/to/project
```

浏览器打开 `http://127.0.0.1:8420/`，在「设置 → 模型」中配置模型后即可开始使用。源码构建、SSH 远程部署、systemd 常驻与 Termux 详细步骤见 [中文文档](docs/README_ZH.md) 或 [English Documentation](docs/README_EN.md)。

---

## 文档导航

| 文档 | 内容 |
|---|---|
| [docs/README_ZH.md](docs/README_ZH.md) | 中文完整使用、配置、部署与测试指南 |
| [docs/README_EN.md](docs/README_EN.md) | English documentation and setup guide |
| [docs/特性.md](docs/%E7%89%B9%E6%80%A7.md) | 当前内核与界面的完整特性说明及已知边界 |
| [API.md](API.md) | HTTP 路由、WebSocket 协议、CLI 参数与插件接口清单 |
| [AGENTS.md](AGENTS.md) | 仓库目录约定、约束规则与开发验证流程 |

---

## 许可

本项目采用 **GPL-3.0 附加非商业使用限制**（商业使用须事先获得书面授权），详见 [LICENSE](LICENSE)。
