# opencode-agentbus

> 语言版本：[English](README.md) · [Español](README_ES.md) · [Français](README_FR.md) · [简体中文](README_ZH.md)

**作者：** Tomás Díaz <tomas@bsv.direct> · 许可证：MIT

OpenCode V2 会话之间**可移植（portable）**的通信协议。源自一个真实的工作流：多个 agent 并行工作，通过 API 互相发送消息，无需人类充当信使。不使用轮询（polling），也没有监控循环：注入的 prompt 会唤醒会话。

## 在任意项目中安装

方案 A — 已发布包（推荐）：

```bash
npm install opencode-agentbus
```

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-agentbus"]
}
```

方案 B — 本地插件（将本仓库复制或克隆到项目内）：

```text
tu-proyecto/.opencode/plugins/agentbus/   # este repo, con src/index.ts y PROTOCOL.md
```

方案 C — 通过 `opencode.jsonc`：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/ruta/absoluta/opencode-agentbus"]
}
```

选项：

```jsonc
{
  "plugins": [{
    "package": "opencode-agentbus",
    "options": {
      "aliases": {
        "lead": "ses_...",
        "beam": "ses_...",
        "particle": "ses_..."
      },
      "defaultDelivery": "queue",
      "requireEnvelope": false,
      "injectInstructions": true,
      "registerSkill": true,
      "registerCommands": true,
      "audit": true,
      "auditRetention": 0,
      "rulesLocale": "es",
      "toolNamespace": "bus"
    }
  }]
}
```

如果没有传入 `aliases`，可用 `bus_alias` 热注册。获取 ID 的方法：`opencode api get /api/session`。发送者始终是调用会话：没有 `from` 参数，无会话的发送会失败关闭，已弃用的 `self` 选项会被忽略。`aliases` 仅在当前总线尚无已存成员时生效。工具名称遵循 `toolNamespace`（默认 `bus_send` 等）。`auditRetention` 默认是 `0`（保留全部）；正数会修剪超出该数量的最旧审计条目（涵盖 delivered、sent（仅终态）、cancelled、meta 和 audit-errors 记录）。启用 `requireEnvelope: true` 时，不是有效信封的 prompt 会被拒绝，而不是被包装。

## 工具

| 工具 | 用途 |
|---|---|
| `bus_send` | 发送带信封的消息（发送者=调用会话；`steer: true` 仅限 `CORRECCIÓN`/`ALERT`，其他类型会被拒绝） |
| `bus_read` | 读取会话中已投递的总线消息全文（别名必须存在；`limit` 1–100，默认 8） |
| `bus_inbox` | 列出插件持久化待处理登记中尚未投递的消息（按需，不轮询） |
| `bus_peek` | 查看待处理（尚未投递）消息的正文 |
| `bus_drain` | 撤回待处理消息而不投递 |
| `bus_cancel` | 按 ID 或线程撤回一条待处理消息 |
| `bus_directory` | 列出项目中的别名和会话 |
| `bus_alias` | 注册别名 → session ID（持久化） |
| `bus_disconnect` | 从当前总线（或指定的 `bus`）断开某个别名；别名不存在时失败 |
| `bus_status` | 健康检查：当前状态、别名、计数器、待处理项、审计错误和配置 |
| `bus_audit` | 查看插件捕获的投递记录（含会话标题；筛选：`alias`、`type`、`sessionID`；可选 `includeCancelled`） |
| `bus_errors` | 查看插件记录的审计错误（最新优先） |
| `bus_connect` | 将会话连接到具名共享总线，指定别名和角色 |
| `bus_use` | 选择本项目的当前总线（总线不存在时失败且不改变当前状态） |
| `bus_buses` | 列出具名总线及其成员 |
| `bus_create` | 创建一个空的具名总线（不会激活它） |
| `bus_setup` | 用 `sessionID`（或缓存索引）、别名和角色注册别名 |

它还会注册 skill `agent-bus`（`autoinvoke: false`，通过 `@agent-bus` 加载），并且在每个会话的上下文中**只注入一次**规则。唯一的 slash 命令是 `/bus-connect`、`/bus-setup` 和 `/bus-report`。不要在项目的 skills 中重复该协议：插件是传输的来源，仓库中的决策文件是协议的来源。

## 面向用户的界面

**发送者：** 自动从调用会话的别名解析（没有别名则用其 `sessionID`），不会静默归到配置的 `self`。每条审计记录包含 `from`、`to`、`type`、`subject`、`id` 和时间戳。

TUI 部分（`./tui`）提供两个对话框式 slash 命令：它们打开模态框，从不向对话写入数据，也不消耗推理。

- **`/bus-setup`** — 根会话的编号列表；用户选择会话、别名和角色（`lead`、`dev` 或 `reviewer`）。同一对话框还能查看当前别名、查看任意总线的成员、创建新总线、查看完整报告以及断开别名。位于其他项目、worktree 或子 agent 会话中的成员也会按 ID 解析，因此同样可以识别。子 agent 被排除，已连接的会话有标记，顺序稳定。
- **`/bus-report`** — 完整状态：当前总线、别名/角色、计数器和最近的投递记录（对话框中显示带日期的简洁纯文本摘要；点选一条投递可查看完整消息；完整报告写入 `.opencode/agentbus-report.md`）。`audit` 只是此报告中「仅投递记录」的子集。

`/bus-connect <bus> <alias> <role>` 把当前会话连接到具名共享总线。

对于外部工具，插件提供一个 RPC，包含 `overview`、`setAlias`、`disconnect`、`audit` 和 `report`：

```bash
opencode api post '/api/rpc/agentbus/report?location[directory]=/ruta/del/proyecto' \
  --data '{"input":{"format":"md"}}'
```

角色是面向用户和客户端的信息；传输仍然是协议信封，不会改变文件所有权或 gates。

## 共享命名总线

总线通过名称标识（例如 `team`），其成员可以来自多个项目。每个成员使用别名和角色连接：

```text
/bus-connect team lead lead
```

还有 `bus.create`、`bus.connect`、`bus.use`、`bus.buses` 和带 `bus` 的 `bus.disconnect` 工具用于管理成员资格。**当前总线**按项目保存；各总线的成员则全局保存，因此其他项目可以执行 `bus.use("team")` 并与相同的别名通信。计数器和审计仍按项目分开。旧密钥格式按项目保存的条目仍会被读取为回退并合并到审计中；新的写入使用完整规范目录的哈希密钥，因此仅标点不同的目录不再冲突。成员资格按总线划分：同一会话可以用不同别名属于多个总线；迁移会话就是在新总线注册它，并用 `bus.disconnect` 加 `bus` 从旧总线断开。`/bus-setup` 会在标题显示当前总线，可切换当前总线，并会在添加会话时询问目标总线。

## 消息

```text
[FROM @lead → TO @beam | 2026-11-24T10:00:00Z | ID MSG-... | TYPE DECISION | REPLY-TO MSG-... | SUPERSEDES MSG-...]
<asunto>

<cuerpo>

— @lead
```

`TYPE` ∈ `QUESTION | REPORT | DECISION | CORRECCIÓN | ALERT | INFO`. 可选的头部字段：`THREAD <token>`、`UNIT <token>`、`SEQ <n>`、`AS-OF <iso>@<sha>`。

## 黄金法则

1. 一条消息，一个主题。
2. 用 `REPORT` + `replyTo` 确认。
3. 投递错误 → 使用 `CORRECCIÓN` 并带上 `supersedes` 和 `steer`。
4. **不轮询（No polling）**：不要探测收件箱，也不要定期写入状态。保持空闲，直到有 prompt 到达；`bus_read` 仅在按需时使用。
5. 仅在 gate 失败或紧急事项未处理时启用 fail-closed；正常的静默不算。
6. API 只是传输；仓库中的决策文件才是事实来源。
7. 未经人类授权，不要因 rate limit 而更换模型。

完整协议见 `PROTOCOL.md`。

## 开发

```bash
npm install
npm run typecheck
npm test
```

需要 `@opencode/plugin` 2.4.6。服务端待处理收件箱未在插件 SDK 中暴露：`bus_read` 从转录记录返回已投递总线消息的全文（默认最近 8 条，`limit` 限制在 1–100），`bus_inbox` 列出的是插件自身的持久化待处理登记（重启后恢复），不是服务端收件箱；要清空服务端收件箱，请使用 HTTP API `DELETE /api/session/{id}/inbox/{inboxID}`。启用 `requireEnvelope: true` 时，不是有效信封的 prompt 会被拒绝而不是被包装，本地组成的信封其 `FROM` 必须是组成该消息的会话。共享状态的变更在进程内串行化；存储 API 不提供跨进程原子性，因此不做跨进程保证。


## 故障排查

- **TUI 部分无法加载（`Cannot find package 'solid-js'`）** — 显式安装 peer 依赖：
  `npm install solid-js @opentui/core @opentui/solid`。npm 通常会自动安装；只有在使用
  `legacy-peer-deps=true` 或 npm < 7 时才会出现此问题。
- **直接用 `node` 导入时出现 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`** — 入口点按设计是
  TypeScript，符合 OpenCode 插件约定。请从 OpenCode（Bun/tsx）加载插件，不要用 `node` 直接导入。
- **服务刚启动就出现 `RPC is unavailable: agentbus`** — 插件是异步加载的。稍等片刻后重试。
- **TUI 中出现 `rpc.unavailable: agentbus`** — RPC 按位置注册。请把插件加入 `~/.config/opencode/opencode.jsonc`（对所有项目生效）或项目的 `opencode.json(c)`（`cli.json` 只加载 TUI 部分），然后重启。HTTP 查询不带 `location[directory]` 时也会返回 `rpc.unavailable`，这是正常现象。

lockfile 使用 `overrides` 将 `glob`、`minimatch`、`cross-spawn` 和 `tar` 固定到已修复版本，因为依赖树中的传递范围仍会请求存在漏洞的版本。`npm audit` 报告 0 个漏洞。overrides 仅对本仓库生效；从 npm 安装的用户会自行解析依赖树。
