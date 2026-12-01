# crew：基于 Rex 的多 agent 协作控制台 — 设计文档

版本 v0.1 · 2026-11-12 · 状态：已实现，持续修正
参考：[Runner](https://github.com/yicheng47/runner)（本地浅克隆 `/project/tmp/ref/runner`，重点 `docs/tech/mission-message-delivery.md`、`docs/guide/concepts/{missions,roles,crews}.md`）；现有人工协议 `/public/scripts/tc-skills/skills/rex-pair/SKILL.md`。

**运行环境**：仅支持 Linux（跨进程文件锁经 `bun:ffi` 直接调用 libc `flock(2)`，见 §13 F7，属有意决策，不抽象 lock backend）。

**给实现者**：§1–§5 每个里程碑都要读；§6–§9 在做到对应里程碑时读；§12 列出每个里程碑的交付与验收，§13 是已核实事实和待核实项。凡是 §13 标"待核实"的行为，先写一个小 spike 核实，再按结果实现，并把结论回写 §13。

---

## 1. 目标与非目标

**目标**：在 Rex 里用一条命令拉起一组 agent，它们通过一个程序化的消息总线协作；人在一个 TUI 控制台里看全部消息、回答问题、看每个成员状态，并一键跳到任意成员的终端。把 rex-pair 里靠提示词约束的机械规则（两步提交、capture 复核、ACK/STATUS 文件、终态监听）搬进代码。

**非目标**（本阶段不做）：
- 自己实现 PTY 或终端渲染：Rex 负责。
- 自动建 worktree、自动隔离写目录：与 Runner 一致，由人或 goal 自行约定。
- 恢复 agent 的历史会话（各 runtime 的 resume 参数不同）：列入后续。
- 远程/多机：Rex 已有远程能力，本工具只在 Rex server 本机运行。

## 2. 术语与身份

系统里**只有两类身份**：

| 身份 | 说明 |
|---|---|
| `human` | 坐在控制台前的人。事件里 `from: "human"`。不是成员，没有收件箱；成员通过广播或 `crew ask` 触达人。 |
| member | 一个 agent 进程，占一个 Rex block，有唯一 `handle`。 |

Planner、Executor、Reviewer 等都是**角色（role）**，由用户自定义，不是系统身份；系统代码里不得出现针对某个 handle 或角色名的分支。

| 术语 | 定义 |
|---|---|
| role | 可复用的 agent 配置：名称、默认 handle、runtime、命令参数、角色提示词。 |
| crew | 可复用的团队模板：若干 slot（每个 slot 引用一个 role 并给出 crew 内唯一 handle，可覆盖 runtime/参数）+ 团队约定（conventions）。 |
| mission | crew 的一次运行：一个目标（goal）、一份花名册（roster）、一个事件日志、一个 Rex session。启动时快照 crew，之后改 crew 不影响运行中的 mission。 |
| handle | 成员在 mission 内的名字，`^[a-z0-9][a-z0-9_-]*$`，`human`、`all`、`crew` 保留。 |
| event | `events.ndjson` 里的一行 JSON，是唯一事实来源。 |
| inbox | 由事件日志投影出的某成员未读消息集合。 |
| notice | daemon 敲进成员终端的一行提示，只含计数和命令，不含正文。 |
| daemon | 每个 mission 一个的常驻进程，负责投递和状态汇总。 |
| console | TUI 控制台。纯客户端：只读日志、经核心库写日志、调用 Rex 跳转。 |

**第一阶段默认 crew 是 `pair`（planner + executor）**，见 §4.3。配置格式从第一天起就支持 N 个成员；后续扩展其他组合只需新增配置文件，不改代码。

## 3. 总体架构

```
┌──────────────── Rex session  "crew-<mission-id>" ────────────────┐
│ window "console"   crew tui <mission>          ← 人在这里          │
│ window "crewd"     crew daemon <mission>       (不聚焦)            │
│ window "<handle>"  <agent 命令>  × N           ← 每个成员一个窗口   │
└───────────────────────────────────────────────────────────────────┘
          │ 读/写                       │ rex events / send / capture / focus
          ▼                             ▼
   <mission dir>/events.ndjson     Rex server (PTY、屏幕、program_status)
          ▲
          │ crew msg post / read / ask（成员在自己的 pane 里调用）
```

- **一个 mission 对应一个 Rex session**（方案 A）。在 Rex.app 里切窗口标签即可看各成员；结束时 `rex kill` 一次清干净。
- **console 不承担投递**：在 console 按 Ctrl+C 只结束 console 这个 block，`crewd` 与成员 block 仍在同一个 Rex session 里继续运行、投递照旧（Runner 的 app/runnerd 分离原则）。要停止整个 mission 用 `crew stop <id>`（等于 `rex kill`）；重开 console 则在 mission 的 cwd 下（或设好 `CREW_HOME`）运行 `crew tui <id>`。
- **`crewd` 单独占一个窗口**，是因为 Rex 目前没有隐藏/后台 block 的能力，而 daemon 又必须与 console 分开（合在一起会让退出 console 连带停掉投递）。该窗口只跑 daemon、默认不输出任何内容，空白不代表异常。
- **daemon 每个 mission 一个**，用 `daemon.lock`（flock）保证单实例；崩溃后重启从日志重建全部状态。
- 三个程序共用同一个二进制 `crew` 和同一个核心库（事件、收件箱、配置），事件 schema 只定义一处。
- 所有对 Rex 的调用都经过 `src/rex/` 适配层（Rex 版本 0.0.x，API revision 9，接口可能变）。测试用 FakeRex 替换。

## 4. 角色与 crew 配置

### 4.1 查找顺序

后者覆盖前者（按名称）：内置 `defaults/` → `~/.config/crew/` → `<cwd>/.crew/config/`。目录结构：

```
roles/<name>.toml       roles/<name>.md      # 角色定义 + 角色提示词
crews/<name>.toml       crews/<name>.md      # crew 定义 + 团队约定
runtimes.toml                                 # runtime 启动方式与能力
```

### 4.2 schema

```toml
# roles/executor.toml
name = "Executor"
handle = "executor"            # 默认 handle，slot 可改
runtime = "devin"
args = ["--permission-mode", "dangerous", "--model", "swe-2", "--respect-workspace-trust", "false"]   # 追加到 runtime 命令后；权限/模型参数由用户在这里配
prompt = "executor.md"         # 相对本文件

# roles/planner.toml
name = "Planner"
handle = "planner"
runtime = "pi"
args = ["--model", "tcuni/gpt-6.1-terra"]
prompt = "planner.md"

# crews/pair.toml
name = "pair"
description = "Planner 规划与独立验收，Executor 在工单范围内实施"
conventions = "pair.md"
[[slot]]
role = "planner"
[[slot]]
role = "executor"
# handle = "exec"  runtime = "droid"  args = [...]   ← slot 级覆盖示例

# runtimes.toml（内置至少提供 pi、devin；其余按需添加）
[pi]
command = "pi"
[devin]
command = "devin"
[claude]
command = "claude"
```

校验（`crew check <name>` 与 `crew start` 都执行）：至少 1 个 slot；handle 唯一且合法、不用保留字；role、runtime 可解析；runtime 命令在 PATH 中。**不自动添加任何权限放宽参数**：要不要用 bypass 模式，由用户写进 role 或 slot 的 `args`。

### 4.3 默认 crew `pair`

| slot | 默认 runtime | 职责（提示词要点） |
|---|---|---|
| `planner` | pi | 持有用户目标；写 plan.md 与每轮 contract.md；用 `crew msg post --to executor` 派工单；执行者回报后做独立验收（冻结基线、重跑检查、核对 scope）；业务口径不清时用 `crew ask` 问人；只有它能宣布完成。 |
| `executor` | devin | 收到工单先核对 plan 版本和 scope；行为变更先写测试并保留红灯；只改 scope 内的文件；完成或阻塞后把 report 落盘，再 `crew msg post --to planner` 一条结果；不自行扩大范围。 |

默认启动命令（用户 2026-11-12 指定）：planner `pi --model tcuni/gpt-6.1-terra`；executor `devin --permission-mode dangerous --model swe-2 --respect-workspace-trust false`。executor 的 `dangerous` 是用户在 role 里显式写的参数，不是系统自动添加的。默认 runtime 只是初始值，用户改 `~/.config/crew/crews/pair.toml` 即可。提示词草稿见附录 A，团队约定草稿见附录 B。

## 5. mission 目录与事件日志

### 5.1 位置与布局

数据根 `CREW_HOME`，默认 `<cwd>/.crew/`。之所以放在 cwd 下：被沙箱限制的 agent 通常只能写工作区，`crew msg post` 要能写日志。Git 项目启动时把 `.crew/` 写进 `.git/info/exclude`；不要让质量门禁扫描它。

```
<CREW_HOME>/missions/<mission-id>/      # mission-id = YYYYMMDD-HHMM-<slug>，沿用 rex-pair task-id 格式
  mission.json        # id、title、cwd、crew 快照、rex session id、created_at
  roster.json         # 成员：handle、role、runtime、command、block_id、window_id、joined_seq；left/left_seq/left_at 仅为缓存，是否 left 以 events 的 member_left 为准
  goal.md             # 人写的目标原文
  events.ndjson
  daemon.lock
  members/<handle>/brief.md   # 角色提示词 + 团队约定 + 花名册 + goal + 协议 + mission/artifacts 路径（crew brief 的输出）
  artifacts/          # 约定给 plan.md、contract.md、report.md、context-handoff.md 等的落盘位置，由角色自己管理
```

### 5.2 事件信封

```json
{"seq":42,"ts":"2026-11-12T23:28:01.123+08:00","type":"message","from":"planner","to":["executor"],"body":"...","attrs":{}}
```

- `seq`：在持有排他 flock 的情况下读取最后一条完整行得到 `last.seq + 1`，严格递增，同时用作事件 id。
- 写入：`flock(LOCK_EX)` → 修复残缺尾行（截断到最后一个 `\n`）→ 写完整行及终止换行符 → 解锁。不要求 fsync。
- 读取：跳过畸形的完整行；只读取以 `\n` 终止的记录，即使尾段是合法 JSON 也等行写完整。

| type | 关键字段 | 进收件箱 |
|---|---|---|
| `mission_started` | title, crew, goal_path | 否 |
| `member_joined` / `member_left` | handle, role, runtime, block_id | 否 |
| `message` | from, to[], body, attrs.report? | 是 |
| `question` | from, qid(=seq), body, choices[] | 否（显示给人） |
| `answer` | from=human, qid, choice, note? → 以 message 形式进提问者收件箱 | 是（提问者） |
| `inbox_read` | from=handle, up_to(seq) | 否（信号） |
| `delivery` | handle, state, reason | 否（信号，daemon 只在状态变化时写） |
| `member_status` | handle, state, msg, source | 否（信号，daemon 节流写入，供 console 回放） |
| `mission_state` | state | 否（信号） |

### 5.3 收件箱规则（照搬 Runner）

- 显式 `--to` 优先；否则文本开头连续的 `@handle`（可带 `:` 或 `,`）定址；都没有就是广播。句中的 `@` 不算定址。未知 handle 报错。写入事件的 `body`：仅当收件人来自句首 `@mention` 时剥离这些 mention（剥离后为空则拒绝发送），显式 `--to` 保持原文；CLI 与 TUI 共用同一定址实现，同一输入写出相同 body。
- 收件箱 = 其他人发出、`to` 为空或包含自己的 `message`/`answer`。**自己发的广播不进自己的收件箱。** 中途加入的成员从 `joined_seq` 之后算起。
- `crew msg read`：打印未读，再附最多 10 行"其他成员间往来"摘要；stdout 写入回调确认成功后（只表示已交给 stdout）追加 `inbox_read{up_to: 本次打印的最后一条收件 seq}`；写失败时退出 1，不确认。读取过程中新到的消息不算已读。
- `--all`：打印加入以来全部 crew 消息，同样只确认已打印的收件。`--since` / `--from` 只用于查看，**不确认**。
- 已读水位只前进不后退；`up_to` 必须是早于该 `inbox_read.seq` 的安全整数。重复、过期或非法的水位忽略。

## 6. 成员侧协议

成员以环境变量识别身份：`CREW_HOME`、`CREW_MISSION`、`CREW_HANDLE`、`CREW_ARTIFACTS`（指向 mission 的 artifacts 绝对路径），`PATH` 前置 crew 的 bin 目录（编译二进制模式为 `dirname(process.execPath)`；源码模式 crew 已在 PATH 中、原样继承，见 §10 自举说明）。成员只需会这些命令：

```
crew brief                          # 读角色、约定、花名册、目标和本协议（首条 notice 让它先跑这个）
crew msg read [--all]               # 收到 [crew] notice 时运行；读取即确认
crew msg post [--to h]... "text"    # 或 --file <path>；可带 --report <path>
crew ask "问题" --choice A --choice B   # 需要人决定时；提问后结束本轮
crew roster                         # 查看成员与状态
```

`crew brief` 输出里写给 agent 的协议规则（措辞以正面指令为主）：
1. 看到 `[crew] ... run: crew msg read` 就运行 `crew msg read`。
2. 完成一项任务或别人在等的交接时，用 `crew msg post` 发**一条**结果：做了什么、关键验证、还需要谁做什么，然后结束本轮。
3. 在等队友且没有独立工作时，直接结束本轮；daemon 会在有新消息时唤醒你。
4. 只发有内容的消息；"收到""待命"这类回执由 `msg read` 的确认替代。
5. 要人做决定用 `crew ask`；不要冒充其他成员。

## 7. 投递（daemon）

### 7.1 输入

- 日志尾随：inotify（`fs.watch`）提示变化，加 500 ms 兜底读取；每批读完再统一计算各成员未读数（同一批里"读 A、收 B"不能丢 B 的唤醒）。
- 成员状态：`rex events -s <session> --json` 中的 `program_status_changed`（§13 F2），断线自动重连，重连等待为 capped exponential backoff（首次 1 s，连续立即失败指数翻倍、封顶 30 s；连接存活 ≥10 s 后断开则重置回 1 s），计时走注入的 Clock；启动和重连时对每个成员 `rex block call ... program_status` 取一次快照。
- Rex 控制命令（`spawnSync` 实现的单次调用）统一使用 10 s 的 `REX_COMMAND_TIMEOUT`，避免 rex 卡住时无限冻结 daemon。`rex events` 是长订阅，不适用该 timeout；本阶段不做异步改造。
- 定时对账：每 30 s。先记录本轮请求前已知的 block ID，再 `listBlocks` 取快照，随后读 events 判 left。只有请求前已知、且快照中缺失的 block 才能以缺失判死；快照中存在的候选（包括请求期间得知的成员）仍查询 `process`。查询之后、判死前**再读一次** events，覆盖 `await` 期间写入 `member_left` 后才关闭 block 的情况。

### 7.2 就绪判定

| readiness | 条件 | 行为 |
|---|---|---|
| `starting` | 刚启动，未见过 idle，且未超过 10 s 宽限加 2 s 安静 | 等 |
| `busy` | Rex 状态 `working` | 等这一轮结束（**第一阶段所有 runtime 都只在空闲时投递**；Claude Code 忙时排队是后续优化） |
| `leftover` | 我们上一条 notice 仍留在输入框里 | 不再敲新 notice；只允许补回车（§7.4） |
| `ready` | Rex 状态 `idle`/`done` | 可以尝试投递 |
| `gone` | block 不存在，或有明确进程退出证据（`child_exited` 或 `process.last_exit` 非空） | 保留积压，在 console 标红，不再投递 |

退出判定按以下优先级：以 `member_left` 事件为 left 的唯一提交点（remove-role 先写该事件，再重读 roster 写 left 缓存，最后尽力关闭 block），已 left 的成员不参与异常退出判定；否则 `child_exited`/`program_status_removed{reason:"child_exited"}`、`process.last_exit` 非空或 block 缺失 => `gone`/`failed`。block 仍存在但没有这些明确证据时，不得仅因 `program_status` 缺失、`records` 为空、或 keep-open block 中残留的 stale `idle`/`done`/`error` 而判死；未知/缺失状态也不是 `idle`。一旦收到 `child_exited` 或 `program_status_removed{reason:"child_exited"}`，成员立即进入 exit-suspected：stale 状态不得再用于 ready/补 enter/allIdle，但最终 `failed` 判定可延迟到 reconcile。`program_status` 查询失败同样使当前可用状态未知（可另存展示用 lastKnown），不得继续用旧状态投递或聚合。

人在成员 pane 里打草稿：第一阶段无法观测，和 Runner 一样"未知不阻塞"。这一风险在 §13 记录。

### 7.3 一次投递

1. 记录投递前快照：Rex 状态、`rex capture --trim` 的最后 6 行。
2. 对未读 notice，在 `rex send` 前重读一次未读数，为 0 则放弃；brief notice 不以未读为前提。放弃只发生在 `sendText` 前，不写 `delivery` 结果；一旦 `sendText` 发出就不做撤回或可取消投递。
3. `rex send` 一行 ASCII 文本：`[crew] 2 new messages - run: crew msg read`。全 ASCII，避免各 TUI 的输入法或字宽问题；正文永不进 argv。
4. 等 `SUBMIT_DELAY`，再 `rex send-key enter`。
5. 在 `CONFIRM_WINDOW` 内收集证据：
   - **confirmed**：状态变为 `working`，或 notice 从底部区域消失且没有新出现在输入行。
   - **unsubmitted**：notice 仍在底部输入区域、状态没变 → 立即补发**一次** `enter`；仍残留就进入 `leftover`，写 `delivery{state:"unsubmitted"}`。
   - **unverified**：证据不明确 → 保留积压，等下一次 idle 事件或 `REDELIVERY_BACKOFF` 退避后再试。
6. 任何结果都**不**改变已读状态；只有成员 `crew msg read` 才会清掉积压。

| 常量 | 初值 | 来源 |
|---|---|---|
| `SUBMIT_DELAY` | 300 ms | rex-pair 实战发现紧贴的回车会被吞（Runner Unix 用 80 ms），可配置 |
| `CONFIRM_WINDOW` | 1.5 s | Runner |
| `REDELIVERY_INTERVAL` | 30 s | Runner |
| `REDELIVERY_BACKOFF` | 120 s | Runner：同一积压两次尝试的最小间隔 |
| `HOLD_WARN_AFTER` | 120 s | 有未读且一直投不出去时，写一次 `delivery{state:"stuck"}` |

### 7.4 残留与重试

- 有 `leftover` 时，后续只补回车，不再敲文本。每条 notice 合计最多补 2 次回车（含 §7.3 第 5 步那一次），且只在 `ready` 时补；仍残留就保持 `leftover`，等人去按回车。
- `unverified` 后的退避是 `REDELIVERY_BACKOFF`；收到新的 `idle`/`done` 状态事件或未读数增加会清零该退避，允许提前重试。
- 冷却按未读批次而不是数量快照判定。投递未读 notice 时以 `sendText` 前最后投影的最大未读 `seq` 标记本批；完成投递结果或后续投影时重新检查 `currentWatermark` 与未读 seq。`currentWatermark` 覆盖本批上界表示本批已读，confirmed interval 与 unverified backoff 都不得继续压住后续批次；确认窗口内出现更大 seq 的未读时，unverified backoff 也不生效。因此“读 A、收 B”同批到达且数量不变仍视为批次替换。该批次状态只在 daemon 内存中保存，不扩展事件 schema。
- 未读 notice confirmed 后，若同一批积压仍未读，下一条未读 notice 至少间隔 `REDELIVERY_INTERVAL`；`idle` 事件不清零这个间隔。积压被 `msg read` 清空后该间隔结束，之后的新未读可立即提醒。brief notice 不触发该间隔。
- 成员 `msg read` 清空积压时，取消所有等待中的尝试。
- 判断"notice 是否残留"只看屏幕底部区域。每个 runtime 可在 `runtimes.toml` 配 `composer_rows`（默认 3）；聊天记录里回显的同一行文字不能算残留。

## 8. 状态

### 8.1 成员状态来源（优先级）

**本阶段只支持会上报 Rex `program_status` 的 runtime。** 缺失或未知的 `program_status` 不算 `idle`，既不能作为投递 ready 证据，也不能计入 `settled` 所需的“全员空闲”。

1. Rex `program_status`（已核实可用于 devin 与 pi，§13 F9）。
2. crew 自己的 hook（后续）：给不报 Rex 状态的 runtime 配 `crew hook report working|idle`。
3. 输出安静兜底（后续设计项；本阶段不是受支持的 runtime 状态证据）。

### 8.2 mission 状态

`needs_you`（有未回答的 question，或有成员 Rex 状态为 `needs_you`/在等审批）> `failed`（成员进程异常退出）> `working`（有成员 busy 或有未读积压）> `settled`（全员明确 `idle`/`done` 满 30 s，且无未读、无待答问题）> `ended`（没有成员在运行）。left 成员（以 `member_left` 为准）不参与当前 mission 聚合；`ended` 只表示没有在册成员在运行，不保证已 left 成员的 block 已关闭；尤其非退出证据的 transient runtime `failed` 不得阻止 all-left `ended`。daemon 在状态变化时写 `mission_state`，console 在标题栏显示；console 尚未读到任何 `mission_state` 时显示 `STARTING`。

### 8.3 runtime 上下文管理能力探针（2026-11-30）

P1 真机探针只验证界面命令与显示格式，不做自动清理实现；探针 session 已清理。结论：上下文管理是 runtime-specific，不能假设统一 `/clear`。

| runtime | 上下文占比可见性 | 清空/新会话 | 压缩 | 实测备注 |
|---|---|---|---|---|
| pi 1.7.0 | 顶栏直接显示 `[░░░░░░░░░░░░] 0.0% · 0/272k` | `/new`（补全文案：Start a new session）；`/clear` 无对应补全 | `/compact`（Manually compact the session context） | `/new` 后显示 `✓ New session started` 且占比归零。直接 Rex 探针环境未继承 tcuni API key，未测非零模型轮次；但 0% 格式已可见 |
| devin 3000.15.14 | 首轮后底部状态行显示 `Context: 18k / 262k tokens (7%)`；`/context` 输出总计 `18.0k/262k   7%` | `/clear`（Clear conversation history）；`/new` 无补全 | `/compact`（Force conversation compaction） | `/clear` 后显示 `✓ New session`，底部 Context 指示消失。首次 `/context` 在未发消息前显示 `No context usage available yet. Send a message first.` |

补充观察：devin 中紧贴输入发送 enter 可能留在 composer，补发 enter 后成功提交；这与 `SUBMIT_DELAY=300ms` 的经验一致。后续若要自动清理/压缩，必须先按 runtime 配置明确命令、补全确认文案和成功标志，不能以 `/clear` 作为通用协议。

P2 已把上述能力声明进 `runtimes.toml`：`clear_command`、`clear_confirm`、`clear_success`、`compact_command`、`compact_confirm`、`context_command`、`context_probe`。这些字段经 `ResolvedMember.contextManagement` 类型化传递，并以 `context_management` 快照进 roster；当前只作为能力声明供后续人工或自动化流程消费，daemon 不自动执行清空/压缩。

### 8.4 P3 上下文控制面设计（未实现）

P3 的目标是把 P2 capability 变成人可显式触发的安全操作，而不是让 daemon 自动清理。所有会清空或压缩成员上下文的操作都属于高危操作，默认需要人显式确认；成员不得替人授权。

建议命令分层：

1. `crew context <handle>`：只读。第一阶段只输出 runtime capability、已知探测方式、roster 快照和 handoff/artifacts 路径；不在 agent 输入框自动敲 `/context`，避免干扰 composer。后续若支持 capture 解析，必须先按 runtime 验证 pi header/devin footer 格式。
2. `crew handoff <handle>`：半自动。向成员发送一条 crew 消息，要求其按角色提示更新 report/plan 和 `context-handoff.md`；不假设写入完成，必须以成员 `crew msg post --report` 或 artifact 内容为人审依据。
3. `crew clear <handle>`：高危。仅在成员明确 idle/done、无未读积压、无 leftover、当前轮次已验收或冻结、`context-handoff.md` 存在且包含下一步后允许；默认要求 `--yes`，Planner 还必须额外 `--planner` 或交互确认。执行时按 roster capability 输入 clear command，先 capture 补全确认，再 enter，最后 capture 验证 success 标志；任一条件不满足就拒绝。
4. `crew compact <handle>`：高危但低于 clear。同样要求 handoff 先落盘和显式确认；compact 成功标志目前未实测，P3 不实现自动执行。

daemon 在 P3 仍不自动执行 clear/compact。它可以后续做只读提醒，例如成员长期高上下文且无 handoff 时在 console 标黄，但不能替人按确认。

## 9. console（TUI）

### 9.1 布局（以原型为准）

```
 crew · <title>  <STATE>  · N 名成员
╭ feed ─────────────────────────────╮╭ Roles ──────────────╮
│ 时间 发送者 → 收件人                │││ ● executor  devin   ││
│   正文（缩进、自动换行）             │││ 在工单范围内实施     ││
│ ╭ ❓ 问你 ───────────────────────╮ │││ working · Thinking  ││
│ │ 问题 / [1] A  [2] B / 已回答…   │ │││ 未读 1 · 排队(忙)    ││
│ ╰────────────────────────────────╯ │││ 最近 r001 ready → … ││
│ 灰色：系统行  红色：投递告警        ││╰─────────────────────╯│
╰────────────────────────────────────╯│ ↑↓ 选择 · Enter 跳到  │
╭ composer ──────────────────────────╮│                      │
│› @executor 只改 src/ 下的文件       ││                      │
╰────────────────────────────────────╯╰──────────────────────╯
 状态栏：焦点、快捷键、提示
```

### 9.2 交互

| 焦点 | 按键 | 行为 |
|---|---|---|
| 全局 | Tab / Shift+Tab | composer → roles → feed 循环切换（composer 中光标前是 `@前缀` 时，Tab 补全 handle） |
| 全局 | PgUp / PgDn | 滚动 feed；离开底部后暂停跟随，End 回到底部 |
| composer | Enter | 发送。定址规则同 §5.3；以 `/a <n> [附注]` 开头时回答最近一个未答问题，`/a #<qid> <n> [附注]` 回答指定问题；无 choices 的问题 `/a [#qid] <回答文本>` 自由作答。未知 qid、已回答、序号越界或格式错误都明确提示，不静默降级为广播 |
| composer | ←→ Ctrl+A/E/U、Backspace | 行内编辑 |
| roles | ↑↓、Enter | 选成员；Enter 执行 `rex focus -s <session> <block>` 跳到它的窗口 |
| feed | ↑↓、End | 逐行滚动、回到底部 |

### 9.3 数据

- console 用核心库尾随 `events.ndjson` 渲染 feed，并自己算各成员的未读数；投递状态和 mission 状态读 daemon 写的信号事件。Feed 只含 `message`/`question`/`answer` 与可行动的投递告警（如 `unsubmitted`）；`inbox_read` 等信号事件与 Rex `program_status` 状态事件不进 Feed（避免高频状态行刷屏），成员实时状态只体现在角色卡片。
- 成员实时状态直接订阅 `rex events`（和原型一样），不依赖 daemon。
- 发消息和回答问题调用核心库，以 `from:"human"` 追加。
- 中文输入法：用 Ink 8 的 `useCursor().setCursorPosition`，把真实光标放到 composer 的插入点（x 用 `string-width` 计算）。

### 9.4 原型（已删除）

开发早期曾有一个一次性 TUI 原型目录，用来回答"布局与交互是否合适""Rex 事件能否驱动角色卡片"。实现按 §11 的模块重新组织后，原型已完成使命并已删除（D16，B8 批次），其验证结论保留如下。

原型曾在 Rex 的 pane 里跑通：渲染、feed 自动跟随、`@` 补全、中文文本（经 `rex send` 输入）、`/a` 回答、`--rex` 模式收到实时 `program_status_changed`。当时**未验证**的三项转入 M4 人工验收项：Rex.app 上真实输入法的候选框位置、`rex focus` 能否让 Rex.app 切到对应窗口、小于 24 行终端时的角色区。

#23 的可测试部分已补：角色区按行偏移做窗口化、选中卡自动保持可见、鼠标点击命中计入滚动偏移，并由组件测试覆盖；仍待人工确认的是真实终端/截图中的视觉效果。

## 10. CLI 参考

```
crew [--crew <name>] [--title <t>] [--goal <text> | --goal-file <p>] [--cwd <dir>] [--new] [--json]
crew start --crew <name> --title <t> (--goal-file <p> | --goal <text>) [--cwd <dir>] [--json]
crew ls | show <id> [--json] | stop <id> | attach <id> | feed [<id>]

`crew ls` 合并两类信息：当前 `CREW_HOME` 下的本地 mission 历史，以及通过 active Rex `crew-*` session 反推出的 active mission。后一类按 session label 得到 mission id，并优先从 `crewd` block 的进程 cwd 读取 `<cwd>/.crew/missions/<id>/mission.json`；读不到完整元数据时也至少列出 active session，避免“mission 开着但 ls 空白”。它不扫描全磁盘，因此其他 cwd 下已经 ended 且从未在当前 `CREW_HOME` 出现过的历史 mission 不可被发现。
crew check <name>
crew add-role <role> [--mission <id>] | remove-role <handle> [--mission <id>]   # 仅 human；remove-role 契约见下
crew msg post | read | (同 §6)          # 在 mission 外使用需 --mission <id>；人默认以 human 身份发送
crew ask | answer <qid> <n> [--note t]
crew brief | roster
crew templates | template <name> | check <name>
crew role ls | show <name>
crew daemon <mission>                   # 一般由 crew start 拉起
crew tui <mission>
```

CLI 只保留简单命令形式：mission 操作直接使用 `crew start/ls/show/stop/attach/feed/add-role/remove-role`，crew 模板操作使用 `crew templates`、`crew template <name>`、`crew check <name>`。旧的 `crew mission ...` 与 `crew crew ...` 命令组已移除，不再作为兼容入口。`attach` 表示 rex focus 到已有 block，不重建 console。

退出码沿用 Runner：`0` 成功；`1` 被拒绝或运行错误；`2` 用法或引用错误；`3` Rex server 不可达。`crew stop` / `crew attach` 要求非空的显式 mission ID，不会把空参数解释为当前或最新 mission。

已有 `rex_session_id` 的 mission 以该 ID 查询状态和定位 Rex 会话，不因该 ID 已结束而回退到同名标签。仅无 session ID 的初始化阶段或旧记录仍使用 `crew-<id>` 标签。

`remove-role` 契约：① 校验成员存在且 events 中无 `member_left` → ② 追加 `member_left`（唯一提交点）→ ③ 重读 roster 并写目标成员的 `left` 缓存 → ④ 尽力关闭 block。提交后不回滚。④ 报 block/session not found（如已失败成员）视为成功，退出码 0；Rex 不可达退出码 3、其他错误退出码 1，两者均在 stderr 提示“成员已移出 mission，但 block `<id>` 可能仍存活”并给出 `rex block close -s <session> <id>`。因此 `remove-role` 的退出码 3 表示“已提交，block 可能仍存活”，而非“什么都没变”。已 left 的成员再次 remove 退出码 1，并附同样的 block 提示。读取方（`crew roster`、`mission show`、`msg post --to`、add-role brief）判定 left 均以 events 为准。

裸 `crew` 是当前工作区的快速入口：若该工作区已有 active mission，则直接 focus 最新一个的 console，避免重复拉起（若 console 已退出，`attach` 和裸 `crew` 只会 focus 已存在的 block，不会重建 console，需要手动 `crew tui <id>`）；否则用默认 `pair` 立即创建 mission 并 focus 它的 console。未显式给出 goal 时，goal 写明“以 human 在 console 中发送的第一条任务消息为准”，因此人不需要先拼一串启动参数，直接在 console composer 里输入任务即可。带 `--crew`/`--title`/`--goal`/`--goal-file` 或 `--new` 时总是创建新 mission。

focus Rex.app client 的选择顺序是：显式 `REX_CLIENT_ID`；根据 `REX_SESSION`/`REX_BLOCK` 的 owner 推断发起命令的终端所在 app client；目标 session 内当前/console/target block 的 owner；最后才是 attached app client 列表。`session.select` 会按候选顺序尝试，首选 client 拒绝 Remote Control 或不可用时自动试下一台，避免多设备同时在线时误选导致整个 focus 失败。

`crew` 有两种运行模式：编译二进制（`bun build --compile` 产物）与源码（`bun src/cli/main.ts`），按入口是否在 Bun 虚拟文件系统（`/$bunfs/`）中区分。编译二进制模式下 console/daemon 直接用 `process.execPath` 的绝对路径自举、不依赖 PATH 查找，并把 `dirname(process.execPath)` 前置到 console/daemon/成员子进程的 PATH（二进制文件名即 crew，成员块内因此可直接运行 `crew`），宿主 PATH 中不需要 crew。源码模式无法自举，仍要求 `crew` 在 PATH 中：`mission start` 先用 `Bun.which('crew')` 检查，缺失时在创建 mission 目录之前 fail-fast（退出码 1）。

`mission start` 的步骤：
1. 校验 crew（先于它做源码模式的 `Bun.which('crew')` fail-fast）。
2. 建目录，写 mission.json、goal.md、各成员的 brief.md。
3. `rex new crew-<id> --window console -c <cwd> -- crew tui <id>`（编译二进制模式用 `process.execPath` 绝对路径替代 `crew`）。session 标签不用 `:`，避免和 Rex 的 `session:<uuid>` ID 格式混淆。
4. `rex run -s <session> --label crewd --focus=false -- crew daemon <id>`（同样自举替代）。
5. 对每个 slot 执行 `rex run -s <session> --label <handle> --focus=false -c <cwd> -- env CREW_...=... <command> <args...>`，把 block_id 写进 roster，追加 `member_joined`。
6. daemon 在各成员第一次 `ready` 时投递首条 notice：`[crew] you are @<handle> in mission <id> - run: crew brief`。

因此默认 `pair` mission 会看到 4 个 Rex window：`console`、`crewd`、`planner`、`executor`。`crewd` 窗口空白是正常现象：daemon 是常驻投递/状态汇总进程，不向终端输出日志；不要手动关闭它，否则消息自动投递会停止。

## 11. 技术栈与代码结构

- **Bun 1.4 + TypeScript + Ink 8.0.0 + React 19.3.1**，精确锁定版本。`bunfig.toml` 设 `minimumReleaseAge = 604800`（7 天）。
- 发布：`bun run build`（`scripts/build.ts` 调用 `bun build --compile` 并 stub `react-devtools-core`）。Ink 会可选地 import devtools，直接打包且无 stub 会失败（§13 F5）。

```
src/core/      events.ts（追加/尾随/seq）inbox.ts（投影、已读水位）address.ts config.ts（role/crew/runtime 加载与校验）mission.ts
src/rex/       adapter.ts（接口）cli.ts（调用 rex 命令的实现）fake.ts（测试用：脚本化状态与屏幕）
src/daemon/    router.ts readiness.ts delivery.ts status.ts
src/tui/       App.tsx Feed.tsx RoleCard.tsx Composer.tsx
src/cli/       main.ts（子命令分发）
defaults/      roles/ crews/ runtimes.toml
test/          与 src 对应；用 bun test
```

**测试注意**：`/tmp` 是 tmpfs，测试和临时文件不得写到那里。测试统一用项目下的 `.tmp-test/`（加入 ignore），运行时设 `TMPDIR` 指向它。

## 12. 里程碑与验收

每个涉及行为变更的里程碑都要求：**先只写测试并运行，在报告里贴出失败输出**（失败原因必须是缺少该行为，而不是语法或导入错误），再写实现并贴出通过输出。缺少红灯输出不予验收。

### M1 核心库与成员命令（不碰 Rex）
交付：`core/*`、`crew msg post|read`、`crew ask|answer`、`crew brief|roster`、`crew templates|template|check`、`crew role ls|show`、默认配置 `pair`。
验收（全部为自动测试）：
- 并发追加：2 个进程各追加 200 条，结果 400 行全部可解析，`seq` 为 1..400 且无重复。
- 残缺尾行：人为写入半行后再追加，半行被修复，新事件可读。
- §5.3 每条定址和已读规则各至少一个用例：显式 `--to` 优先、句首连续 `@`、句中 `@` 不定址、未知 handle 报错、广播不进自己收件箱、`--since/--from` 不确认、过期 `up_to` 不回退水位、读取期间新到的消息仍为未读。
- 配置：覆盖顺序、slot 覆盖、每条校验失败各有可读的报错。
完成标准：上面的用例全部列在报告里，并附红灯和绿灯输出。

### M2 Rex 适配层与 mission 生命周期
交付：`rex/cli.ts`、`rex/fake.ts`、`mission start|ls|show|stop|attach`。
验收：
- 适配层的单元测试跑在 FakeRex 上。
- 真机冒烟：在 `/project/tmp/crew-smoke/<日期>/` 新建目录，用最便宜的模型配置启动 `pair`；session、窗口、标签、环境变量正确；`stop` 后成员窗口关闭，日志保留。
- 冒烟只操作自己创建的 session，结束后 `rex kill` 掉。
完成标准：报告附 `rex session inspect --json` 摘要和 `events.ndjson` 前 10 行。

### M3 daemon 投递
交付：`daemon/*`。
验收：
- FakeRex 脚本覆盖 §7.2 的每个 readiness，以及 §7.3 的 confirmed / unsubmitted→补一次回车 / unverified 三种结果。
- 另覆盖：成员 busy 时到达的消息在 idle 后投递恰好一次；leftover 期间不敲第二条文本；`msg read` 清空积压后取消等待中的尝试；daemon 重启后从日志恢复积压；单实例锁生效。
- 真机冒烟：human → planner → executor → planner 走完一轮，全程没人碰成员 pane。
完成标准：报告列出每个场景对应的测试名，附真机 feed 截取。

### M4 console
交付：`tui/*`，对接真实日志、daemon 信号和 Rex 事件。
验收：
- 组件测试（`ink-testing-library` 或等价方案，版本须满足 7 天规则）覆盖：消息定址显示、问题卡片的未答和已答、投递告警、卡片状态颜色。
- 在 Rex.app 里由人工完成并截图：中文输入法候选框位置正确、Enter 跳到成员窗口、24 行和 50 行终端下都能用。
完成标准：附截图，并把 §13 Q2、Q3 的结论回写本文档。

### M5 收尾
交付：mission 状态计算与 `settled`、`mission show` 显示 RECENT WARNINGS、单二进制构建、`crew --help` 完整。
验收：settled 在全员空闲 30 s 后出现，任何新消息都会打破它；编译出的二进制在干净 PATH 下能跑完 M3 的冒烟。

### 后续（不在本阶段）
更多 crew 组合的默认模板（如 planner + executor + reviewer）；为不报 Rex 状态的 runtime 加 hook；Claude Code 忙时投递；把 mission 状态回报给外部 chat（`--report-to <block>`）；`crew baseline` / `crew scope-check`（rex-pair 的只读哈希和越界检查）；恢复成员的历史会话。

## 13. 已核实事实与待核实项

| # | 内容 | 状态 |
|---|---|---|
| F1 | `rex block call -s S -b B program_status` → `{"records":[{"state":"working","app":"devin","effective_app":"devin","msg":"Thinking","updated_at":...,"owner":{"pid":..,"name":"devin"}}]}` | 已核实 2026-11-12 |
| F2 | `rex events -s S --json` 推送 `{"type":"session_event","payload":{"session_id":..,"event":{"type":"block_event","payload":{"block_id":..,"name":"program_status_changed","payload":{"record":{...},"reason":"report"}}}}}` | 已核实（原型 `--rex` 模式实收） |
| F3 | 已观察到的 state 取值：`working`、`idle`；rex-pair 文档记有 `done`。实现时把 `idle`/`done` 都当作空闲 | 已核实（部分） |
| F4 | `rex block ls -s S --json` 给出 block_id、label、flavor、window_id；`rex run` 支持 `-s`、`--label`、`--focus=false`、`-c`、`--keep-open`、`--json` | 已核实 |
| F5 | Ink 8.0.0 在 Bun 1.4.2 下可运行；`bun build --compile` 需 stub `react-devtools-core`（见 `scripts/build.ts`，避免 `--external` 时静态导入失败） | 已核实 |
| F6 | `rex skill status`：Claude Code、Codex 装有 rex hook（只告诉 agent 自己所在的 session/block）；OpenCode、Pi 不支持 hook | 已核实 |
| F7 | Bun 1.4.2 无内置 flock API，`src/core/events.ts` 经 `bun:ffi` 调用 libc `flock(LOCK_EX)` 实现跨进程排他锁并通过 2 进程×200 条并发测试 | 已核实（M1） |
| F8 | Bun 1.4 原生内置 `Bun.TOML.parse` 支持 table 与 array of tables，无需第三方 npm 依赖 | 已核实（M1） |
| F9 | `pi --model tcuni/gpt-6.1-terra` 在本机加载 extension 时已核实上报 Rex `program_status`（idle/working/done）；需通过 env 注入 `TCUNI_API_KEY`。devin 亦核实上报（idle/done，且回车需 SUBMIT_DELAY ≥ 300ms） | 已核实（M2 spike） |
| F10 | `rex new` 与 `rex run` JSON 输出格式已核实，环境变量注入采用标准 `rex run ... -- env KEY=VAL ... <cmd>` | 已核实（M2 spike） |
| F11 | console block（非 keep-open）Ctrl+C 后退出并关闭；session、`crewd`、成员 block 继续存在，成员仍能收到 daemon notice（真实 crewd + scripted OSC runtime 验证） | 已核实（B0 2026-11-28） |
| F12 | 非 keep-open terminal 程序退出后，通常 `child_exited` 后 `block_closed`；`block ls` 不再列出，对该 block 调用 `process`/`program_status` 退出 3 并报 `block target ... not found` | 已核实（B0 2026-11-28） |
| F13 | 非 keep-open 但“快速失败”会保留 block：立即 `exit 7` 或命令不存在时 block 仍在，`process` 返回 `last_exit`，`program_status` 为 `{"records":[]}`；延迟失败则 block 关闭 | 已核实（B0 2026-11-28） |
| F14 | `--keep-open` terminal 程序退出后 block 保留；`process.last_exit` 非 null。OSC 7501 生命周期：`working`/`blocked` 在退出后移除，`idle`/`done`/`error` 在保留 block 中仍可读出 | 已核实（B0 2026-11-28） |
| F15 | `rex capture --trim` 仍返回全部 screen+scrollback；2000 行约 80 列输出实测 4001 行、184014 字节，且与未加 `--trim` 字节数相同 | 已核实（B0 2026-11-28） |
| F16 | `rex events -s S --json` 在 session destroyed 后不自动退出：已收到 `session_destroyed`，2.056s 后进程仍运行；调用方必须自己终止/重订阅 | 已核实（B0 2026-11-28） |
| F17 | `rex block close` 对不存在 block 退出 3，stderr 为 `block target "<id>" not found`；session 不存在时 stderr 含 `session scope: session "<id>" not found`。因此 close 的 not-found 必须先按 stderr 文案分类，不能先按退出码 3 当 Rex 不可达 | 已核实（B3 第三轮 2026-11-28） |
| Q1 | 默认 pair 的 **pi**（Rex 对 Pi 不支持 hook）是否上报 Rex `program_status`？ | **已解决**（见 F9） |
| Q2 | `rex focus -s <session> <block>` 能否让正在看其他 session 的 Rex.app 切过来？可能需要 `-C <client>` | **待核实**（M4 人工，待 Rex.app 实测并截图） |
| Q3 | Rex.app 中输入法的候选框是否跟随 `useCursor` 的位置 | **待核实**（M4 人工，待 Rex.app 实测并截图） |
| Q4 | 各 runtime 输入框占底部几行（`composer_rows`），以及回车被吞的概率 | **已解决**（M3 真机：pi 输入框占底部 1~2 行；devin 带边框占底部 3 行，默认 `composer_rows=3` 正确覆盖；在 `SUBMIT_DELAY=300ms` 下回车被吞概率为 0%） |

### B0 探针原始记录（2026-11-28）

以下输出均从当次 probe 原样摘录；长 JSON 只保留与该结论直接相关的完整返回或错误。探针使用 Rex `0.0.1795115904-g25f7f8` / api revision 19。

**F11 console 退出后 mission 其他部分继续运行。** 用真实 `crew daemon` / `crew tui` 与两个 scripted OSC 7501 fake runtime 启动 mission：

```console
$ crew mission start --crew pair --title b0-console-exit --goal 'probe console exit delivery' --cwd /project/tmp/crew-smoke/20261128-123435-b0-f11 --json
[exit 0]
{
  "context": {
    "id": "20261128-1234-b0-console-exit",
    "title": "b0-console-exit",
    "cwd": "/project/tmp/crew-smoke/20261128-123435-b0-f11",
    "missionDir": "/project/tmp/crew-smoke/20261128-123435-b0-f11/.crew/missions/20261128-1234-b0-console-exit",
    "eventsPath": "/project/tmp/crew-smoke/20261128-123435-b0-f11/.crew/missions/20261128-1234-b0-console-exit/events.ndjson",
    "rosterPath": "/project/tmp/crew-smoke/20261128-123435-b0-f11/.crew/missions/20261128-1234-b0-console-exit/roster.json",
    "missionJsonPath": "/project/tmp/crew-smoke/20261128-123435-b0-f11/.crew/missions/20261128-1234-b0-console-exit/mission.json",
    "goalPath": "/project/tmp/crew-smoke/20261128-123435-b0-f11/.crew/missions/20261128-1234-b0-console-exit/goal.md",
    "daemonLockPath": "/project/tmp/crew-smoke/20261128-123435-b0-f11/.crew/missions/20261128-1234-b0-console-exit/daemon.lock",
    "membersDir": "/project/tmp/crew-smoke/20261128-123435-b0-f11/.crew/missions/20261128-1234-b0-console-exit/members",
    "artifactsDir": "/project/tmp/crew-smoke/20261128-123435-b0-f11/.crew/missions/20261128-1234-b0-console-exit/artifacts"
  },
  "sessionLabel": "crew-20261128-1234-b0-console-exit",
  "sessionId": "session:01a2206f-028d-706b-9339-6c8afafd55d5"
}
```

console Ctrl+C 前 `rex block ls` 含 `shell`（console window 内）、`crewd`、`planner`、`executor` 四个 block；Ctrl+C 后同一命令只剩：

```json
{
  "blocks": [
    {
      "block_id": "block:01a2206f-02a1-73cd-b3f0-6faeb48e3358",
      "label": "crewd",
      "creator_name": "com.superlogical.terminal",
      "flavor": "com.superlogical.terminal.shell",
      "host_id": "aad2863f-ad61-4a89-ac60-28190be83eea",
      "placement": "placed",
      "window_id": "window:01a2206f-02a2-75b1-bfc8-a07c69a86bf5"
    },
    {
      "block_id": "block:01a2206f-02b5-7733-92e6-89331ce907f7",
      "label": "planner",
      "creator_name": "com.superlogical.terminal",
      "flavor": "com.superlogical.terminal.shell",
      "host_id": "aad2863f-ad61-4a89-ac60-28190be83eea",
      "placement": "placed",
      "window_id": "window:01a2206f-02b6-7d48-b9a6-8808b5843e4c"
    },
    {
      "block_id": "block:01a2206f-02cd-70c4-8147-02c2a0cbfb0c",
      "label": "executor",
      "creator_name": "com.superlogical.terminal",
      "flavor": "com.superlogical.terminal.shell",
      "host_id": "aad2863f-ad61-4a89-ac60-28190be83eea",
      "placement": "placed",
      "window_id": "window:01a2206f-02ce-78db-be90-d17c564c03bc"
    }
  ]
}
```

console block 的 `process` 调用变为：

```console
$ rex block call -s session:01a2206f-028d-706b-9339-6c8afafd55d5 -b block:01a2206f-028d-711b-891d-f206ebadf9f1 process
[exit 3]
Error: block target "block:01a2206f-028d-711b-891d-f206ebadf9f1" not found
```

`crewd` 仍运行：

```json
{"last_exit":null,"child":{"pid":2613268,"user_id":1000,"user":"tcuni-claw","name":"crew","path":"/project/glx/agent/crew-pair-cli/dist/crew","invoked_path":"/home/tcuni-claw/.local/bin/crew","argv0":"crew","cwd":"/project/tmp/crew-smoke/20261128-123435-b0-f11"},"foreground":{"pid":2613268,"user_id":1000,"user":"tcuni-claw","name":"crew","path":"/project/glx/agent/crew-pair-cli/dist/crew","invoked_path":"/home/tcuni-claw/.local/bin/crew","argv0":"crew","cwd":"/project/tmp/crew-smoke/20261128-123435-b0-f11"},"home":"/home/tcuni-claw"}
```

console 退出后投递仍发生：

```console
$ env -C /project/tmp/crew-smoke/20261128-123435-b0-f11 crew msg post --to planner 'probe after console exit'
[exit 0]
[#10] @human -> @planner: probe after console exit
```

scripted planner 的输入日志：

```text
[crew] you are @planner in mission 20261128-1234-b0-console-exit - run: crew brief
[crew] 1 new messages - run: crew msg read
```

对应事件尾段：

```json
{"seq":10,"ts":"2026-11-28T04:34:38.110Z","type":"message","from":"human","to":["planner"],"body":"probe after console exit"}
{"seq":11,"ts":"2026-11-28T04:34:38.502Z","type":"inbox_read","from":"planner","up_to":10}
```

**F12/F13 进程退出与 block 存续。** 非 keep-open 的成功退出 block 消失：

```console
$ rex block call -s session:01a2206a-bfb1-7df3-aedc-2b7c209cc9de -b block:01a2206a-c15e-7ac8-9652-f44f4ddc6030 process
[exit 3]
Error: block target "block:01a2206a-c15e-7ac8-9652-f44f4ddc6030" not found
```

延迟 1s 后 `exit 7` 的非 keep-open block 也消失，事件顺序为：

```json
{"type":"block_event","payload":{"block_id":"block:01a2206b-de6b-7222-a081-3b3d8ef4a63a","creator_name":"com.superlogical.terminal","name":"child_exited","payload":{"exit_code":7,"error":"exit status 7"}}}
{"type":"block_closed","payload":{"block_id":"block:01a2206b-de6b-7222-a081-3b3d8ef4a63a"}}
```

但立即 `exit 7` 的非 keep-open block 会保留，`process` 与 `program_status` 为：

```json
{"last_exit":{"exit_code":7,"error":"exit status 7"},"home":"/home/tcuni-claw"}
```

```json
{"records":[]}
```

命令不存在（`exit status 127`）同样保留 block：

```json
{"last_exit":{"exit_code":127,"error":"exit status 127"},"home":"/home/tcuni-claw"}
```

**F14 keep-open 与 OSC 7501 生命周期。** keep-open 下 `working` 进程退出后：

```json
{"last_exit":{"exit_code":0},"home":"/home/tcuni-claw"}
```

```json
{"records":[]}
```

`done` 进程退出后仍可读：

```json
{"records":[{"state":"done","app":"b0probe","effective_app":"b0probe","updated_at":"2026-11-28T12:29:56.935393407+08:00","owner":{"pid":2556100,"name":"dash"}}]}
```

`idle` 与 `error` 也保留；`blocked` 与 `working` 被移除。对应事件示例：

```json
{"type":"block_event","payload":{"block_id":"block:01a2206a-c12a-7c42-a10b-398222166e4f","creator_name":"com.superlogical.terminal","name":"program_status_removed","payload":{"ids":[""],"reason":"child_exited"}}}
{"type":"block_event","payload":{"block_id":"block:01a2206a-c12a-7c42-a10b-398222166e4f","creator_name":"com.superlogical.terminal","name":"child_exited","payload":{"exit_code":0}}}
```

**F17 `block close` 对不存在目标的报错。** B3 第三轮补测（probe 原始文件：`.tmp-test/b3-rex-close-probe/result.txt`）：

```console
$ rex block close -s session:01a221a6-4abb-719d-b68f-005e35155297 block:00000000-0000-0000-0000-000000000000
[exit 3]
Error: block target "block:00000000-0000-0000-0000-000000000000" not found

$ rex block close -s session:00000000-0000-0000-0000-000000000000 block:00000000-0000-0000-0000-000000000000
[exit 3]
Error: block target "block:00000000-0000-0000-0000-000000000000" not found: session scope: session "session:00000000-0000-0000-0000-000000000000" not found
```

**F15 capture 体积。** 2000 行约 80 列输出后：

```console
$ rex capture -s session:01a2206a-bfb1-7df3-aedc-2b7c209cc9de -b block:01a2206a-ccd7-775f-adc7-9b4a8c61cbfa --trim | wc -c -l
  4001 184014 /project/glx/agent/crew-pair-cli/.tmp-test/b0-rex-probe/capture-trim.txt
$ rex capture -s session:01a2206a-bfb1-7df3-aedc-2b7c209cc9de -b block:01a2206a-ccd7-775f-adc7-9b4a8c61cbfa | wc -c -l
  4001 184014 /project/glx/agent/crew-pair-cli/.tmp-test/b0-rex-probe/capture-full.txt
```

**F16 events 流在 session 销毁后不退出。** probe 记录：

```text
observed=still-running
wait_exit=130
elapsed_ms=2056
```

`rex events` 在退出前最后收到：

```json
{"type":"session_destroyed","payload":{"session_id":"session:01a2206a-bfb1-7df3-aedc-2b7c209cc9de"}}
```

随后进程仍未退出；probe 用 SIGTERM 结束它，stderr 为：

```text
Error: interrupted
```

### B7 效率测量（2026-11-28）

对应 review-decisions #12（daemon 每 tick 全量扫描）、#13（确认期间反复整屏 capture）、#14（`appendEvent` 全量读求 seq）的“先测量”批次。结论先行：**默认 pair（2 成员）在约 5 万条事件下单 tick median ≈ 41-43ms，低于 50ms 阈值，#12/#14 按预定触发条件关闭，不做优化**；#13 的字符串处理成本可忽略，capture 体积成本在 Rex 侧（F15），本仓库无授权优化项。

**方法与环境。** 测量脚本 `scripts/bench-b7.ts`（永久 artifact，结果可复现）：

```console
$ slot cpu -- bun scripts/bench-b7.ts --out .tmp-test/b7-bench --events 50000 --seed 42 --ticks 60
```

- 环境：Bun 1.4.2，AMD Ryzen 9 7950X，Linux x86_64，项目盘为本地 NVMe ext4（非 `/data_0` NFS）。
- 合成日志：50000 行 / 12296943 字节（平均 245.9 B/行），seed=42 确定性生成；组成约 75% message（body 60-300 字符）、8% member_status、5% delivery、6% inbox_read、各 2% question/answer/mission_state；末尾保证两成员各有未读定向消息（有积压但成员 `working`，稳态 tick 不写新事件、不投递）。
- tick 测量：`startMission` + FakeRex/FakeClock 搭真实 mission 布局，成员状态 `working`；预热至连续两 tick 日志行数不变后，对 `(daemon as any).tick()` 测 wall time。`gap` 为相邻两次测量间真实间隔：gap=0 为背靠背（上一 tick 的 GC 压力计入下一 tick，偏悲观上界）；gap=30ms 更接近生产形态（生产 tick 间隔 500ms）。原始样本与汇总：`.tmp-test/b7-bench/b7-results.json` / `b7-results.md`；合成日志：`events-50k.ndjson`。
- 样本量：readEvents/projectInbox 各 20 次（预热 3）；appendEvent 每档 60 条（预热 2）；tick 每场景 60 次；checkNoticeResidual/spawn 各 200 次（预热 10）。
- 脚本在 `--out` 写入五份产物：`b7-results.json`、`b7-results.md`、`events-50k.ndjson`（历史文件名，实际有 `--events` 条事件）和两份前缀日志 `events-1000.ndjson`、`events-10000.ndjson`。只覆盖这些产物路径上的同名普通文件，不删除同名目录或其他内容。初始 mission、四个 tick 场景各自的 mission 和 append 副本放到本次运行专用的仓库 `.tmp-test/b7-work-*` 目录；启动时打印 `[b7] work=<绝对路径>`，正常完成或抛错时只递归清理本次临时目录。

**测量数据（ms）。**

| 测量项 | median | mean | p95 | min | max | n |
|---|---|---|---|---|---|---|
| readEvents 1k 行 | 0.41 | 0.42 | 0.60 | 0.37 | 0.60 | 20 |
| readEvents 10k 行 | 3.06 | 3.41 | 5.69 | 2.84 | 5.69 | 20 |
| readEvents 50k 行 | 15.65 | 16.47 | 22.53 | 14.15 | 22.53 | 20 |
| projectInbox 50k 行（每成员每次） | 1.59-2.16 | — | — | — | — | 20 |
| appendEvent 单条 @1k 行 | 0.14 | 0.13 | 0.26 | 0.06 | 0.29 | 60 |
| appendEvent 单条 @10k 行 | 0.57 | 0.82 | 1.74 | 0.52 | 1.80 | 60 |
| appendEvent 单条 @50k 行 | 3.39 | 4.52 | 9.69 | 2.95 | 10.44 | 60 |
| appendEvent 批量 60 条 @50k 行 | — | 271.1（合计） | — | — | — | 1 |
| **daemon tick pair（2 成员）gap=0** | **40.95** | 41.00 | 47.27 | 35.34 | 50.20 | 60 |
| **daemon tick pair（2 成员）gap=30** | **42.85** | 42.93 | 48.40 | 38.60 | 50.86 | 60 |
| daemon tick quad（4 成员）gap=0 | 45.96 | 45.87 | 51.41 | 39.74 | 55.35 | 60 |
| daemon tick quad（4 成员）gap=30 | 47.56 | 47.73 | 54.19 | 41.52 | 58.07 | 60 |
| checkNoticeResidual（202513B capture） | 0.06 | 0.06 | 0.10 | 0.06 | 0.11 | 200 |
| spawnSync(`/bin/true`) 底价 | 0.39 | 0.41 | 0.51 | 0.33 | 0.67 | 200 |

另一次独立全量运行（n=30/场景，gap=0）pair tick median 38.74ms / 42.05ms，与上表一致。

**分析。**

- tick 成本分解（pair @50k）：每 tick 两次全量 `readEvents`（`tick()` 一次 + `refreshBlockStatuses()` 内一次）≈ 2 × 15.7ms = 31.4ms，约占 measured tick 的 76%；每成员 `projectInbox` ≈ 1.6-2.2ms；其余为 roster 读取与成员/事件扫描。成本随事件数线性（1k→50k：0.41→15.65ms）。
- 成员数边际成本 ≈ 每成员 2-3ms/tick（pair→quad median 差约 5ms），readEvents 部分与成员数无关。
- 生产环境每 tick 每成员还有一次 `spawnSync block call program_status`（进程启动底价 0.39ms，真实 rex 调用另含 server 往返），与扫描成本叠加且随成员数线性；这是既有架构开销（#15/D10 已加 10s timeout，不做异步改造），不属于 #12 扫描成本。即便按 pair 2 成员各加数 ms 估算，稳态 CPU 占比仍约十分之一。
- appendEvent 成本来自锁内整文件读入 + decode + split（只对尾部少数行 JSON.parse），50k 行时单条 median 3.39ms：对 `crew msg post` 等人工/成员操作是可接受的写延迟，且事件写入频率远低于 tick 频率。
- #13 capture：F15 实测 `--trim` 不裁剪（2000 行输出 → 184014 字节）。daemon 侧字符串处理（`checkNoticeResidual` 底部 3 行扫描）单次仅 0.06ms，确认窗口（1500ms/100ms ≈ 15 次 capture）合计约 1ms，相对每次 capture 的 spawn + 184KB 传输成本可忽略；体积与传输成本在 Rex 侧，本仓库无授权优化项（#13 原建议“推动 Rex 提供尾部 N 行 capture”已在否决清单中归为外部依赖）。

**结论。**

- #12/#14：默认 pair 配置、约 5 万条事件（12.3MB 日志，极端大小）下 tick median 41-43ms，低于 50ms 阈值；按 review-decisions 触发条件**直接关闭，不做优化**（不做 watermark cache、不做 signature 跳过、不改 appendEvent 尾部扫描）。
- #13：daemon 字符串成本可忽略，capture 体积属 Rex 外部依赖，无本仓库改动。
- 复查触发条件：事件日志经常性超过约 5 万行、默认成员数明显增加、或部署硬件明显慢于测量机时，应按同一脚本复测；届时只允许 review-decisions 预授权的最小优化（appendEvent 锁内尾部反向扫描并保持 malformed tail 修复语义；daemon 复用 signature 跳过无变化 tick）。

## 14. 与 rex-pair 的关系

| rex-pair 条目 | 在 crew 里 |
|---|---|
| §3 两步提交、capture 复核、四种提交状态、补发回车 | daemon §7，agent 不再关心 |
| ACK 文件 | `crew msg read` 产生的 `inbox_read` |
| STATUS 文件与终态监听（fs.watch / 轮询） | 成员 post 结果后结束本轮，daemon 负责唤醒；mission 状态见 §8.2 |
| 找对端 pane（block ls / process / title） | roster.json 记录 block_id，不用再猜 |
| plan.md、contract.md、report.md、范围变更单、独立验收、红绿灯、上下文检查点/接手 | 保留为 planner/executor 的角色提示词（附录 A），文件放在 `artifacts/`；成员通过 `CREW_ARTIFACTS` 和 brief 的 Paths 区块获得绝对路径 |

rex-pair 技能本身以后可以瘦身为"如何用 crew 跑 pair"的入口说明。

---

## 附录 A：默认角色提示词草稿

**planner.md**

> 你是这个 crew 的 Planner，负责把人的目标变成可验收的轮次，并对最终交付负责。
> - 先读 `crew brief` 和目标原文；在 `$CREW_ARTIFACTS/plan.md` 写下 Goal（人的原话）、Non-goals、Decided、Acceptance、Rounds、Open questions。
> - plan.md 是压缩、清空或换会话后的权威记忆；若它已存在，先读它、最新 contract/report 和本 brief，再行动。每次用户决策和每轮验收后立即更新 Rounds 与 Next step。
> - 每轮写 `$CREW_ARTIFACTS/<轮次>/contract.md`：单一可衡量的目标、Scope（edit / create / readonly / forbidden）、验收命令与预期输出、report 路径。然后 `crew msg post --to executor` 发一行，指向 contract 路径。
> - executor 回报后做独立验收：记录基线、核对 scope（readonly 文件按 SHA256）、亲自重跑验收命令、检查红灯证据。通知和状态都不算证据。
> - 上下文约 70%：下一轮派发前把 plan 路径/版本、当前轮次、已完成、未完成、下一步、证据路径和后台任务写入 `$CREW_ARTIFACTS/context-handoff.md`，并告知人需要压缩或换会话；约 85%：不再派新轮，只收尾并等待人处理。
> - 压缩、清空或换会话后不依赖对话记忆；先重读 plan.md、最新 contract/report 和 context-handoff.md。
> - 业务口径不清或需要扩大范围时，用 `crew ask` 给人选项和你的建议，然后结束本轮。
> - 只有你验收通过后，才向人发完成消息（广播）。

**executor.md**

> 你是这个 crew 的 Executor，只在 contract 规定的范围内实施。
> - 开工前核对 contract 里的 plan 版本和 Scope；与 plan 冲突时停下，`crew msg post --to planner` 说明冲突。
> - 行为变更先只写测试并运行，保留因缺少目标行为而失败的红灯，再实现并保存绿灯。
> - 上下文约 70%：把当前进度、证据和下一步写进 contract 指定的 report 草稿，并更新 `$CREW_ARTIFACTS/context-handoff.md`；约 85%：停止扩写，`crew msg post --to planner --report <路径>` 报告 blocked（上下文不足）。
> - 不依赖自动压缩后的记忆；返工或接手时先重读 plan、contract、report 和 context-handoff.md。
> - 完成或阻塞时，把 report 写到 contract 指定的路径（改动、命令、cwd、退出码、证据路径、未完成项），然后 `crew msg post --to planner --report <路径>` 发一条结果并结束本轮。
> - 需要越界、接口缺失或口径不清时，停下并报告，不自行扩权；不提交、不推送，除非 contract 明确授权。

## 附录 B：`pair` 团队约定草稿

> 这个 crew 是 Planner 与 Executor 的两人循环。crew 消息是协调和验收的记录。Planner 派单，Executor 实施并回报，Planner 独立验收；不通过就收窄下一轮。同一时间同一 cwd 只有一个写入者：Executor 实施期间 Planner 只读。所有改动留在工作区，除非目标明确授权 git 操作。人的消息优先：收到后先回复人，再继续。重活按本机 slot 规则提交，临时文件不放 `/tmp`。上下文将满时先落盘后停止：双方都不依赖自动压缩后的记忆；需要压缩、清空或换会话时，先把 plan/contract/report 和 `$CREW_ARTIFACTS/context-handoff.md` 写清楚，再由人确认下一步。
