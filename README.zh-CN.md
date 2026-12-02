# zcode-worker-mcp

[English](./README.md) | 简体中文

一个轻量、透明的 MCP Server，用于把编码与分析任务安全派发给本机 **ZCode**（`zcode` CLI / ZCode Desktop），原生解决**默认自动建项目并绑定任务、按任务独立指定模型、MCP 重启掉线、Windows PID 复用死锁、跨客户端黑盒失明以及高频轮询空转**六大痛点。

## 为什么做 `zcode-worker-mcp`？

| 能力维度 | 常见桥接方案痛点 | `zcode-worker-mcp` 的做法 |
| --- | --- | --- |
| **默认自动建项目与任务归属** | 派发任务在 ZCode 桌面端里游离（`project_id = null`），或必须先手动在桌面端建好项目 | `zcode_start` 默认开启 `ensure_project: true`，在 `tasks-index.sqlite` 自动复用或创建对应 ZCode Project 并绑定 `project_id`；配套提供 `zcode_list_projects` 与 `zcode_create_project` |
| **按任务指定模型与推理等级** | 只能走全局默认模型，或修改工作区配置导致串台 | `zcode_models` 实时探测可用列表；`zcode_start` / `zcode_continue` 支持为单次会话设置 `provider_id` / `model_id` / `reasoning_level`（`persistAsWorkspaceLastUsed: false`），不影响全局默认 |
| **MCP 重启 / `stdin EOF` 存活** | 客户端重载 MCP 时关闭管道，直接连带杀掉在跑的 Worker | Worker 以 `detached` 方式运行，stdout/stderr 重定向至独立日志文件；MCP 重连后从 SQLite 无缝接回任务状态 |
| **Windows PID 复用防误杀** | 仅靠 PID 树检查，遇到系统复用 PID（如常驻后台进程）会误判甚至导致取消死锁 | 采集操作系统进程创建时间戳（`StartTime.ToUniversalTime().Ticks` / `ps lstart`），识别 PID 复用时不误杀、不阻塞取消并自动清理任务状态 |
| **全端联合实时观测** | MCP 状态库与 ZCode 桌面端/CLI 库隔离，中途进展不可见 | 联合读取本地 `state.sqlite`、`~/.zcode/cli/db/db.sqlite` 与 `~/.zcode/v2/tasks-index.sqlite`，同时透出 `project_id`、`project_name`、内部 Todo、工具调用与助手消息 |
| **接力已有桌面/CLI 会话** | 原生桌面会话无法在 MCP 中接管或续跑 | `zcode_start` 支持传入 `resume_session_id: "sess_..."` 直接接管现有 ZCode 会话 |
| **完成唤醒与低占用体积** | 只能反复短轮询烧 Token，且重度打包难审计 | 基于 TypeScript + `@modelcontextprotocol/server` v2 + Node 内置 `node:sqlite`（零 C++ 原生依赖），提供默认 `wait` CLI 完成阻塞唤醒 |

## 环境要求

- **Node.js `>= 22.18.0`**（已在 Node `24.x` 验证，直接使用内置 `node:sqlite`，无需额外原生编译）
- 本机已安装并登录 **ZCode Desktop** 或 ZCode CLI

## 快速开始

### 方式一：全局安装或源码链接（推荐，无需硬编码本地路径）

从 npm（或直接从 GitHub）全局安装：

```bash
npm install -g zcode-worker-mcp
# 尚未发布到 npm 前可直接从 GitHub 安装：
# npm install -g github:Hope-08/zcode-worker-mcp
```

或本地克隆编译并链接全局命令：

```bash
git clone https://github.com/Hope-08/zcode-worker-mcp.git
cd zcode-worker-mcp
npm install
npm run build
npm link
```

接着在 MCP 客户端配置中直接填写命令名即可（无需写死绝对路径）：

```json
{
  "mcpServers": {
    "zcode": {
      "command": "zcode-worker-mcp"
    }
  }
}
```

### 方式二：通过 `npx` 免安装运行

```json
{
  "mcpServers": {
    "zcode": {
      "command": "npx",
      "args": ["-y", "zcode-worker-mcp"]
    }
  }
}
```

> **提示（GitHub 与 Windows 兼容性）：** 若包尚未发往 npm，可将 `"zcode-worker-mcp"` 替换为 `"github:Hope-08/zcode-worker-mcp"`。对于部分直接调用无 `shell` `spawn()` 的 Windows MCP 客户端，若报 `ENOENT`/`EINVAL`，请将 `"command"` 改为 `"npx.cmd"`（或使用 `"cmd"` + `["/c", "npx", "-y", ...]`）。

### 方式三：直接用 `node` 启动（冷启动最快，零 npm 包装开销）

```json
{
  "mcpServers": {
    "zcode": {
      "command": "node",
      "args": ["/path/to/zcode-worker-mcp/dist/index.js"]
    }
  }
}
```

#### Claude Code / Codex CLI 一键接入

```bash
claude mcp add zcode -- zcode-worker-mcp
# 或：
claude mcp add zcode -- npx -y zcode-worker-mcp
```

可选环境变量：

- `ZCODE_WORKER_MCP_DATA_DIR`：覆盖状态数据库与 Worker 日志存放目录（默认为 `~/.zcode-worker-mcp`）。
- `ZCODE_HOME` / `ZCODE_DATA_BASE_DIR`：若自定义了 ZCode 的 `cli/db/db.sqlite` 与 `v2/tasks-index.sqlite` 目录，可通过此项覆盖。
- `ZCODE_INSTALL_DIR` / `ZCODE_WINDOWS_APP_INSTALL_DIR`：ZCode 安装在非默认路径时用于显式指定安装根目录。

## MCP 工具清单（共 11 个）

全部工具入参均通过 Zod v4 `strictObject` 严格校验未知字段与类型边界，同时返回人类可读文本与 `structuredContent`。

### 环境与模型探测

| 工具名 | 说明 |
| --- | --- |
| `zcode_doctor` | 检查本机 ZCode CLI/桌面端安装路径、SQLite 状态库、Project Schema 与数量、ZCode Desktop 运行状态、Node 运行时与活跃 Worker（自动核销已退出死进程，绝不泄露 API Key）。 |
| `zcode_models` | 通过临时非持久会话探测 ZCode `app-server`，返回当前默认模型及全部可用 `provider_id`、`model_id` 与支持的 `reasoning_levels`。 |

### ZCode 项目管理

| 工具名 | 说明 |
| --- | --- |
| `zcode_list_projects` | 读取 `tasks-index.sqlite` 中已注册的本地 ZCode Project 列表（含 `project_id`、`name`、`primary_root`、`roots`、`task_count`、`active_task_count`）。检查 ZCode 是否有该项目时应调用本工具，而非用 `zcode_list_sessions` 代替。 |
| `zcode_create_project` | 幂等创建或复用指定 `workspace` 的 ZCode Project（并默认认领同目录下 `project_id IS NULL` 的未归属本地任务）。目标目录不存在时默认拒绝创建，需确认后传 `create_directory: true`。 |

### 任务派发与生命周期控制

| 工具名 | 说明 |
| --- | --- |
| `zcode_start` | 在独立分离 Worker 中启动结构化任务；默认开启 `ensure_project: true` 自动复用或创建 ZCode Project 并绑定任务（可选 `project_name`），同时支持 `mode`、`model`、`worktree_path` 与 `resume_session_id`。强制按规范化执行目录互斥锁定。 |
| `zcode_continue` | 沿着已有任务绑定的 `session_id` 发送后续反馈、补充需求或切换 `model` / `mode` 继续执行，支持 `operation_id` 幂等防重放。 |
| `zcode_reply` | 响应处于 `waiting_input` 状态任务的权限确认（`decision: "allow" \| "deny"`）、方案审批（`approve_plan`）或用户输入表单（`answers`）。 |
| `zcode_cancel` | 基于进程创建时间戳核验安全终止 `app-server` 与 `worker` 进程树，防范 Windows PID 复用误杀并释放工作区锁。 |

### 跨端联合实时观测

| 工具名 | 说明 |
| --- | --- |
| `zcode_list_sessions` | 联合分页查询（支持 `limit` / `offset`、按 `workspace` 或 `project_id` 过滤，返回 `total`、`has_more`、`next_offset`）`zcode-worker-mcp`、ZCode Desktop 与 ZCode CLI 的会话，含所属项目信息、实时进程存活检查、模型/模式、Todo 计数与最近助手消息预览。 |
| `zcode_inspect_session` | 通过 **`task_id` 或 `session_id` 任意之一** 获取完整实时状态：`project_id`、`project_name`、`effective_state`、诊断结论、内部 Todo 列表、最近工具调用、最近助手输出、待答复交互与解析后的报告 JSON（内置 25,000 字符响应预算裁剪，超限优先保留尾部结果）。 |
| `zcode_watch_session` | 轻量短轮询（`<= 25s`，响应 `AbortSignal` 取消信号），适合需要定期进度播报或不支持后台命令唤醒的宿主环境。 |

## 默认自动建项目与交互边界设计

为了在“全自动无感带项目”与“防止路径手滑误建目录”之间取得平衡，`zcode-worker-mcp` 将**创建磁盘目录**与**注册 ZCode Project** 做了明确边界划分：

1. **目录已存在时 — 默认自动复用或创建 ZCode Project（零打扰）：**
   `zcode_start` 默认 `ensure_project: true`。只要 `workspace` 已在磁盘存在，就会先按规范化路径（Windows 下忽略盘符大小写与末尾斜杠）匹配 `tasks-index.sqlite` 中的 `projects` / `project_roots`：
   - 已有项目则直接复用 `project_id`（`status: "existing"`）；
   - 尚未建项目则自动写入 `hosts`、`projects` 与 `project_roots`（重名时自动追加 `(2)` 防唯一索引冲突），顺带认领同工作区下尚无 `project_id` 的本地历史任务，并将当前任务写入 `project_id`、`host_id`、`root_path` 与 `worktree_root`（`status: "created"`）；
   - 仅当用户明确要求不归入任何项目时，才传 `ensure_project: false`。
2. **目录尚不存在时 — 先确认边界，不静默建空目录：**
   `zcode_start` 要求 `workspace` 必须已在磁盘存在，防止调用方拼错路径时默默生成错误文件夹；`zcode_create_project` 的 `create_directory` 默认也为 `false`，若目录不存在会直接返回 `DIRECTORY_NOT_FOUND`，提示 Agent 向用户确认路径后再显式传 `create_directory: true` 建目录并注册项目。
3. **ZCode Desktop UI 刷新提醒：**
   ZCode Desktop 客户端内部是通过进程内事件广播刷新侧边栏的，并不会监听外部进程对 `tasks-index.sqlite` 的直写。因此当 `zcode_create_project` 或 `zcode_start` 新建项目（`status: "created"`）且检测到本机 `ZCode.exe` 正在运行时，响应 JSON 会主动返回 `desktop_restart_recommended: true` 与提示语 `note`，方便 Agent 提醒用户“重启 ZCode Desktop 即可在左侧项目栏看到新项目”。

## 等待机制：默认 `wait` 完成唤醒 & 可选巡检

调用 `zcode_start` 或 `zcode_continue` 后支持两种互补的等待方式，核心编排规范已直接内置于 MCP Server 的 `instructions` 中，任何客户端连上即可开箱生效：

1. **默认方案 — 零 LLM 消耗被动唤醒（`wait` CLI）：**
   由宿主后台执行本地等待命令并直接结束当前 Agent 回合，彻底避免轮询消耗 Token：

   ```bash
   zcode-worker-mcp wait <task_id_or_session_id> --timeout 3600 [--heartbeat 60] [--quiet] [--no-notify]
   ```

   - **实时进度流（`stderr`）**：启动即输出任务、模型与 PID 存活性，后续按状态切换、Todo 推进、新工具调用与助手播报输出紧凑单行摘要，并在空闲时每 **60 秒**（可通过 `--heartbeat` 调整）打印一次存活性心跳（连续空闲超过 5 分钟自动标出 `[WARN idle >= 5m]`，进程异常标 `[WARN process]`），彻底消除后台面板 `Empty log` 盲区。
   - **终态 JSON（`stdout`）与默认桌面提醒**：一旦进入终态（`completed`、`failed`、`cancelled`、`stalled_or_exited`）或 `waiting_input`，立即向 `stdout` 输出单次纯净 JSON 快照并默认弹出系统桌面完成提醒（`--no-notify` 可关闭、`--quiet` 可关闭进度日志），以退出码 `0` 退出（超时退出码 `124` 而不杀死后台任务，未找到退出码 `2`）。
2. **可选方案 — 定期巡检：**
   当用户明确需要阶段性播报，或运行在不具备后台命令行唤醒能力的客户端时，可通过轻量子 Agent / 定时调度调用 `zcode_watch_session` 与 `zcode_inspect_session`。

## 超时行为说明

- **`wait --timeout` 到点**：仅 `wait` 等待命令退出（退出码 `124`），后台 `worker` 与 ZCode 任务**继续运行**，可再次执行 `wait` 继续等待。
- **`zcode_start` 的 `timeout_sec` 到点**（默认 `3600` 秒，范围 `60..14400`）：Worker 触发 `task_timeout` 并关闭 ZCode RPC 连接，状态置为 `failed` 并释放工作区锁；**已修改的工作区文件保留不回滚**，之后仍可直接调用 `zcode_continue` 从同一 `session_id` 断点续跑。

## 架构概览

```
MCP 客户端（Antigravity / Claude Code / Codex / Cursor）
   ├── stdio JSON-RPC ──► zcode-worker-mcp（McpServer v2 + 内置 instructions）
   │     ├── 联合只读观测 ────► ~/.zcode/cli/db/db.sqlite + v2/tasks-index.sqlite + state.sqlite
   │     ├── ZCode 项目管理 ──► ~/.zcode/v2/tasks-index.sqlite（hosts / projects / project_roots / tasks）
   │     ├── 模型探测 ────────► zcode.cjs app-server（persistence: "deferred"）
   │     └── 派发 / 取消 ─────► 分离进程 node dist/worker.js <dataRoot> <taskId>
   │                                ├── MCP 重启或断连时继续独立运行
   │                                ├── 持久化状态与交互请求到 state.sqlite（WAL）
   │                                ├── 同步带 project_id 的任务行到 v2/tasks-index.sqlite
   │                                └── 驱动 zcode.cjs app-server（--surface desktop）
   └── 后台唤醒等待 ────► zcode-worker-mcp wait <task_id>（stderr 实时进度+60s 心跳，完结输出 stdout JSON）
```

## 本地开发与测试

```bash
npm run typecheck   # TypeScript 严格类型检查
npm run build       # 编译 src/ -> dist/
npm test            # 构建并运行全部单元测试与 MCP stdio 协议冒烟测试
```

## 开源协议

MIT — 详见 [LICENSE](./LICENSE)。
