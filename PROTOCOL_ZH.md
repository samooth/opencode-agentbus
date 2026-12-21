# Agent Bus — 会话间通信协议

> 语言版本：[English](PROTOCOL.md) · [Español](PROTOCOL_ES.md) · [Français](PROTOCOL_FR.md) · [简体中文](PROTOCOL_ZH.md)

本 skill 由插件 `opencode-agentbus` 注入。目标是让多个 agent 并行工作，**无需人类充当信使**，除 fail-closed 情况外不打扰人类。

## 1. 传输

总线使用 OpenCode 的 API（`session.prompt`）向其他会话投递 prompt。插件按 `toolNamespace` 注册消息工具（默认 `bus_*`，含用于管理总线的 `bus_create`/`bus_use`）；API 只是传输，**不是事实来源**。协议内容写入项目的决策文件（例如 `FEEDBACK.md` 或 `DECISIONS.md`）。共享状态的变更在进程内串行化；存储 API 不提供跨进程原子性，因此不做跨进程保证。

## 2. 强制信封

每条消息都以一行标明发件人名称的内容开头：

```
[FROM @lead → TO @beam | 2026-11-24T10:00:00Z | ID MSG-... | TYPE DECISION | REPLY-TO MSG-... | SUPERSEDES MSG-...]
<asunto>

<cuerpo>

— @lead
```

`TYPE` ∈ `QUESTION | REPORT | DECISION | CORRECCIÓN | ALERT | INFO`. 可选的头部字段：`THREAD <token>`、`UNIT <token>`、`SEQ <n>`、`AS-OF <iso>@<sha>`。（解析时也接受无重音的 `CORRECCION`。）信封会被严格校验（主题为单行、名称和 ID 不得注入头部字段、末尾签名必须与 `FROM` 一致）；启用 `requireEnvelope` 时，格式错误的信封会被拒绝，而不是被改写或重新归属。

## 3. 投递

- `queue`（默认）：消息在收件箱中等待，当 agent 完成当前工作后逐条投递。
- `steer`：中断正在进行的工作。仅用于 `CORRECCIÓN` 和 `ALERT`。

工具 `bus_send` 接受 `steer: true` 以选择优先级；其他类型会被拒绝而非静默降级，`defaultDelivery: "steer"` 也不会对非优先类型强制优先投递。发送者始终是调用会话——没有 `from` 参数。同一线程的状态更新应使用 `supersedes: "auto"` 合并，而不是重复排队；待处理消息在 `pendingTtlDays`（默认 7，0 禁用）后过期，并可 peek、drain 或 cancel（不投递）。使用 `quiet: true` 时消息会被接纳但不唤醒目标会话（在其下一次自然回合投递）；`supersedes: "auto"` 未显式给出 `threadId` 时会从发送者+接收者+主题派生。`bus_read` 会将 `AS-OF` 的 HEAD 与当前仓库 HEAD 不一致的消息标记为历史消息。消息有上限（主题 ≤500 字符、正文 ≤64 KiB），超限会被拒绝；将已绑定到其他会话的别名重新注册需要 `force: true`。

## 4. 规则

1. **一条消息，一个主题。** 不要把两个收件人的话题混在一起：这是错误投递最常见的原因。
2. 用指向所收到 ID 的 `REPORT` 和 `replyTo` **确认接收**。
3. **投递错误的消息**：不要执行；通知对方并使用指向无效 ID 的 `supersedes` 和 `steer` 优先级重新发送。
4. **不轮询、不写监控循环（NO POLLING, NO BUCLES DE MONITORIZACIÓN）。** prompt 会直接注入会话并将其唤醒：无需探测收件箱，也无需给自己转发消息。没有工作时应保持**空闲（inactivo）**；不要定期写“最终监控”之类的条目，也不要重复报告状态。`bus_read` 仅按需使用。这样可以节省 token 和推理开销。
5. **有判断力地使用 fail-closed：** 如果 gate 失败或 URGENTE 消息未得到处理，则升级给人类。不要因为“没有新消息”而升级：那是正常运行状态。
6. **不要等待人类**：通过总线询问，并继续处理另一项独立任务。
7. **传输不会改变文件所有权或 gates。** 绝不要使用 `--no-verify`，也不要因为一条消息就编辑已冻结的契约。
8. 除非人类明确授权，否则不要因 rate limit 或 retry 而**更改会话的模型**；报告该事件并等待。

## 5. 工作队列

每个 agent 维护自己的工作队列（例如 `docs/LEAD_QUEUE.md`），其中的条目状态为 `DONE / NEXT / BLOCKED / ABIERTO`。总线只负责传输；队列才是持久化记录。

## 6. 历史与审计

插件在接纳前预登记每条消息的元数据和待处理记录，按收件箱 ID 保存 `session.inbox.delivered` 事件（幂等：重复投递不会重复计数），并持久化待处理条目以便重启后恢复；失败会被记录并存入 `audit-errors/`，而不是被静默吞掉。`bus_audit` 显示这些投递。消息登记到仓库后，用 API `/api/session/{id}/inbox` 清空服务端收件箱。默认保留全部审计历史；`auditRetention` 选项（0 = 不限制）会修剪超出设定数量的最旧投递（以及终态 sent、meta、cancelled 和 audit-errors 记录）。审计和状态视图会在已知时将别名解析为会话标题；`bus_audit` 接受 `alias`/`type`/`sessionID` 筛选和 `includeCancelled`，`bus_errors` 列出已记录的审计失败。报告仅列出总线投递，并单独计数非总线（无元数据）投递；TUI 对话框显示简洁的纯文本摘要（xlarge），完整的 Markdown 报告会写入 `.opencode/agentbus-report.md`。报告列表是交互式的：选择一条投递可查看其完整消息。重启后，队列消息不会自动投递：插件在启动时（会话加载期间带重试）会对每个受影响的会话按每条消息发送一次 synthetic 提醒，使其通过 `bus_peek` 消费。普通排队投递保持自然（queue+resume）；提醒仅覆盖重启后恢复的情况。
