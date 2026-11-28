# crew 审阅 / 决策记录

日期：2026-11-28
范围：对 `crew-pair-cli` 做全量审阅后**尚未修复**的问题，以及维护者已拍板的决策。已修复并提交的问题不列入。

本版依据 architect 对原清单的逐项代码核实（26/30 属实，另新增 N1–N9），并已吸收维护者对 D1–D17 的确认（全部采纳 architect 推荐）。

## 使用方式

- 每项状态：`待办` / `进行中` / `已关闭`。关闭时补：结论、对应设计文档更新、先失败后通过的测试名、验证命令与结果。
- 类型：**偏离设计** = 设计已有答案，代码没做到，按设计修，无需再决策；**设计空白** = 设计未定，已由 D 编号决策。
- 依据 `file:line` 为 2026-11-28 审阅时的位置，改动后可能漂移。
- 完整门禁（`make ci` 等）只在每批改动收敛后的最终变更上跑一次。

---

## 一、已确认决策（D1–D17）

| 编号 | 关联 | 决策 |
|---|---|---|
| D1 | #1 | 成员 block 不是因 `remove-role` 而消失 → `failed`；所有成员均已 left → `ended`。具体判定以 B0 探针结果为准，探针与此假设冲突则重新规划 |
| D2 | #2、N2 | 编译二进制用 `process.execPath` 自举，并把其所在目录前置到成员 PATH；源码模式仍要求 `crew` 在 PATH，`mission start` 时用 `Bun.which('crew')` fail-fast |
| D3 | #3、N4、N7 | 未知状态不算 idle；本阶段只支持上报 `program_status` 的 runtime（在设计文档声明） |
| D4 | #4、N3 | unverified 之后按 120s（`REDELIVERY_BACKOFF`）退避，idle 事件可提前重试；confirmed 后仍未读，最小重投间隔 30s（`REDELIVERY_INTERVAL`） |
| D5 | #5 | 只在 `sendText` 前重读 inbox；不做可取消投递 |
| D6 | #6 | 写命令（`msg post/ask/answer/add-role/remove-role` 等）在既无 `CREW_MISSION` 也无 `--mission` 时退出 2；读命令仍默认取最新；不做交互确认 |
| D7 | #7 | 本地信息照常输出，stderr 提示 Rex 不可达，退出码 3；`--json` schema 不变 |
| D8 | #9 | 仅在收件人来自句首 `@` 时剥离；显式 `--to` 保持原文；不加 `raw_body`；不迁移历史事件 |
| D9 | #11、N8 | 采用 `/a #<qid> <n> [附注]`，保留 `/a <n>` |
| D10 | #15、N5 | 本阶段只给 `spawnSync` 加 timeout，不做异步改造 |
| D11 | #17 | `mission start` 失败时删除 mission 目录（错误已打 stderr）；不新增 `start_failed` 事件与 `mission rm` 命令 |
| D12 | #20 | 删除 `queues_input_mid_turn` 字段 |
| D13 | #24 | 不支持多行草稿；粘贴换行替换为空格 |
| D14 | #26 | 引入 `typescript` 与 `@types/bun` 两个 devDependency（满足 7 天规则），增加 `typecheck` script |
| D15 | #27 | 声明仅支持 Linux（文档），不抽象 lock backend |
| D16 | #29 | 删除 `prototype/`，更新 design §9.4 引用 |
| D17 | #30 | 从 design 删除 `-q`；`docs/execution.md` 标为历史文档；`AGENTS.md` 阶段描述更新 |

### 已否决的原建议（过度设计 / 计划外协议）

- #5 拆分可取消投递阶段。
- #6 “交互中确认”后写入（引入 TTY 判断与提示流程）。
- #7 `--json` 增加结构化错误字段。
- #9 `raw_body` 新字段。
- #12 per-member watermark cache（先测量，最多只做 mtime/signature 跳过无变化 tick）。
- #13 “推动 Rex 提供尾部 N 行 capture”（外部依赖，不列入本仓库任务）。
- #17 `start_failed` 事件、`crew mission rm` 命令。
- #21 错误分类与“暴露到 mission warning”新通道（最多做 capped exponential backoff）。

### 重新规划触发条件

- B0 发现进程退出后 block 仍存在（keep-open 语义），或 Rex 实际会报 `failed`/`exited` → 重新规划 D1 与 B3。
- 要求源码模式也能自举 → B1 需设计 shim，改动面扩大，重新评估。
- 要求支持不上报状态的 runtime → 单独立项设计输出观测方式，不并入 B3。
- B7 测量显示约 5 万条事件下单 tick 不超过 50ms → #12、#14 直接关闭。

---

## 二、批次与验收

每批可单独验收、作为一次委派的成果。B3 依赖 B0；其余基本独立（B2 内部同改 CLI 解析与 mission 定位，需合并）。

### B0 Rex 探针（只做 spike，不改代码）

- 内容：成员进程退出后观察 `rex block ls`、`block call program_status`、events；验证 design §13 F11（console 退出后行为）；测 `capture --trim` 输出体积；session 消失时 `rex events` 的退出行为。
- 验收：design §13 新增若干 F 条目，每条附命令与原始输出。

### B1 自举（#2、N2；D2）

- 内容：`startMission` 的 console/daemon 命令（`mission.ts:378`、`mission.ts:392`）与成员 PATH（`mission.ts:789-796`，design §6 要求前置 crew 的 bin 目录）改为自举；源码模式 `Bun.which('crew')` fail-fast。
- 验收：FakeRex 测试断言 console、daemon、成员的 command 与 PATH；`dist/crew` 在干净 PATH 下跑完 M3 冒烟（重活，走 `slot` 提交）。

### B2 mission 定位与 CLI 契约（#6、#7、#8、#10、N1、N6；D6、D7）

- 内容：
  - 写命令 mission 外必须显式 `--mission`（`mission.ts:285-296`，调用点 `cli-impl.ts:562/755/852`，add/remove-role 传 `''`）。
  - 参照 `parseQuickStartArgs`（`cli-impl.ts:117-177`）封装 `readValue/readInt/unknown` helper，统一缺值、未知 flag、NaN、未知 mission id（§10 要求 2，现为 1）、`--goal-file` 不存在 → 退出 2；`msg post/ask` 不再把未知 flag 拼进 body（`cli-impl.ts:544/745`）。
  - `mission ls/show` Rex 不可达 → stderr 提示 + 退出 3。
  - quick-start 复用 mission 时规范化并匹配当前 cwd（`cli-impl.ts:217-218`、`mission.ts:489-515`）。
  - N1：`findMission` 返回的 `ctx.cwd` 改用 mission.json 内 cwd（`mission.ts:281/315/924/987/591`）。
- 验收：每类错误（缺值、未知 flag、NaN、未知 mission、mission 外写命令、Rex 不可达、cwd 不匹配、add-role cwd）各一个先失败后通过的测试，并断言退出码。

### B3 成员存活与 mission 状态（#1、#3、#22、#28、N4、N7；D1、D3）——依赖 B0

- 内容：
  - 利用 30s reconcile（复用死字段 `reconcileTimerId`，`daemon.ts:79/147-149`）调用已有 `listBlocks`，block 消失 → gone/failed；`gone` 分支今天不可达（`daemon.ts:417/436`）。
  - 未知/缺失状态不计入 allIdle（`daemon.ts:584-601`）；成员 Rex `needs_you` 映射为 mission `needs_you`（`daemon.ts:613`）。
  - TUI 在无 `mission_state` 时显示 `STARTING`（`App.tsx:71-80/173`、`runner.tsx:221`）。
  - FakeRex 按探针结果补建模（`killBlock` 已可模拟 block 消失，`fake.ts:258-266`）。
  - design 声明“本阶段只支持上报 program_status 的 runtime”。
- 验收：FakeRex `killBlock` 后断言 readiness 为 gone、写出 `mission_state=failed`、不再投递；成员状态未知时不进入 settled。
- 因涉及状态一致性，交付后需独立 reviewer 审查。

### B4 投递语义（#4、#5、N3、N5；D4、D5、D10）

- 内容：unverified 后 120s 退避（现 30s，`daemon.ts:525/529`）；idle 事件与新增未读清零退避的行为保留；confirmed 后仍未读 30s 间隔（`daemon.ts:513-516`）；`executeDelivery` 在 `sendText` 前重读 inbox（`delivery.ts:54-57`）；`CliRexAdapter` 的 `spawnSync` 加 timeout（`cli.ts:75`）。
- 验收：FakeClock 断言 unverified 后 120s 内不重投（idle 事件除外）、confirmed 后 30s 内不重投、sendText 前读到未读为 0 则放弃投递、spawn 带 timeout。
- 改变并发/投递行为，交付后需独立 reviewer 审查。

### B5 TUI / 消息小修（#9、#11、#25、N8；D8、D9）

- 内容：`program_status_changed` 与 `inbox_read` 不再进入 Feed（`runner.tsx:314-327/142-150`）；CLI 与 TUI body 规范一致（`cli-impl.ts:544`、`App.tsx:346`）；`/a #<qid> <n> [附注]`，并支持回答无 choices 的问题（`App.tsx:303-307`）。
- 验收：组件测试断言状态事件不进 Feed、`/a #qid` 正确作答、CLI 与 TUI 对同一输入写出相同 body。

### B6 配置与持久化（#16、#17、#18、#19；D11）

- 内容：泛化 `writeRosterAtomic`（`mission.ts:810`）为 JSON 原子写，用于 `mission.ts:225/228/436`；启动失败删除 mission 目录（`mission.ts:438-443`）；`defaults/` 用 Bun 文本 import 嵌入，删除 `config.ts:176` 起的手写兜底（顺带消除与 design §4.2 多出 `--respect-workspace-trust false` 的漂移，需确认保留哪一侧并同步设计）；被引用的 prompt/conventions 缺失在 `validateCrew` fail-fast（`config.ts:92/121`），未被引用的损坏配置仍 warning。
- 验收：每项先失败后通过的测试；失败启动后 `missions/` 下无残留目录。

### B7 效率（#12、#13、#14）——先测量

- 内容：先用约 5 万条事件合成日志给出 tick 耗时、`appendEvent` 耗时与 capture 体积。再决定是否改：`appendEvent` 锁内尾部反向扫描最后完整行并保留 malformed tail 修复语义（`events.ts:109`）；daemon 复用 signature 跳过无变化 tick。注意更大开销是每 tick 对每成员 `spawnSync block call program_status`（`daemon.ts:275-295`）。
- 验收：测量数据入文档；若改动则附前后对比与正确性测试。

### B8 清理与 M4 人工项（#20、#21、#23、#24、#26、#27、#29、#30；D12–D17）

- 内容：删除 `queues_input_mid_turn`（`config.ts:34/49/287`、`mission.ts:426/1028`、测试）；订阅重连改 capped exponential backoff 并改用 Clock（`cli.ts:383-387`）；加 `typescript`、`@types/bun`、`typecheck` script 并入测试流程；文档声明 Linux-only；删除 `prototype/` 及 design 引用；删除 `-q`、标注 `execution.md` 历史、更新 `AGENTS.md`；design §7.1 “30s 对账”与 §6 PATH 漂移随 B1/B3 同步。
- M4 人工项（人截图验收）：#23 Roles 滚动/窗口化（`RoleCard.tsx:96`，design §9.4 验收项）、#24 光标定位移入布局并截断后不越界（`Composer.tsx:21-30`）。
- 验收：`bun run typecheck` 通过；`grep` 无 `queues_input_mid_turn`、无 `prototype/` 引用。

### 执行状态记录（2026-11-28）

- B0 已完成并提交 `7b1bd64`；探针结论写入 `docs/design.md` §13。
- B1 已提交 `14a7a54`；最终 `dist/crew` 干净 PATH M3 真机冒烟通过（见下方“最终闭环”）。
- B2 已提交 `97e0274`；契约测试与全量测试通过。
- B3 曾按规则暂停；维护者随后确认 D18 并授权第三轮。第三轮独立 reviewer PASS，已提交 `db39e7d`。早期 WIP 备份仍保留为 `.tmp-test/b3-wip.patch` 与 `.tmp-test/b3-member-liveness.test.ts.wip`，仅作历史审计材料。

#### 最终闭环（2026-11-28）

- 批次提交：B0 `7b1bd64`；B1 `14a7a54`；B2 `97e0274`；B3 `db39e7d`；B4 `0353bba`；B5 `c7899f2`；B6 `5602148`；B7 `75f0919`；B8 `54b2cc4`；#23 Roles 滚动补漏 `83f8d2d`。
- B3/B4 均经独立 reviewer 复审后通过；B3 的关键契约是 D18（`member_left` 为 remove 唯一提交点），B4 的关键修正是按 seq/watermark 区分未读批次。
- B7 已测量并决定不优化：约 5 万条事件、默认 pair 的稳态 tick median 约 41–43ms，触发“≤50ms 则 #12/#14 直接关闭”的条件；测量数据与复查触发条件已写入 `docs/design.md` §13，脚本为 `scripts/bench-b7.ts`。
- 最终独立 worktree `/project/tmp/crew-final-worktree` 在 #23 后的 `83f8d2d` 重新验证：`bun run test`（含 `tsc --noEmit`）297 pass / 0 fail，`bun run build` 成功，`dist/crew` SHA256 `74b96b18a98e2dbbd3f16932525fbd4794490d01344e9c4481ea3ad11f86b9aa`。
- B1/M3 真机冒烟已在 #23 前的 `54b2cc4` 通过；其后唯一源码变化是 TUI Roles 窗口化，不影响 daemon/PATH/投递链路。冒烟使用无 `crew` 的 PATH 与绝对路径 `dist/crew`，完成 human→planner→executor→planner 一轮并清理 session。详细证据：`.tmp-test/final-m3-smoke-report.md`；mission `20261128-2206-final-m3-220608`。
- B8 自动部分已关闭：`queues_input_mid_turn` 与 `prototype/` 已删除，`typecheck` 已纳入 `bun run test`，Linux-only 与历史文档标注已同步。#23 的可测试滚动/命中逻辑已补；真实 Rex.app 截图仍属人工验收。
- 仍需人工/后续确认的仅限：Rex.app 中输入法候选框位置、`rex focus` 真实视觉行为、小于 24 行终端的 Roles 视觉 polish；N9 与 N10 按原决策只记录；daemon 重启后不恢复投递冷却属于当前接受的内存态边界。

#### B3 第二轮复审曾未解决问题（第三轮已闭环）

1. **`remove-role` 回滚后成员可能永久被 daemon 当作 `gone`。** 当前 WIP 先写 roster transient `removing=true`，daemon 会把它折叠为 left 并压下 `isBlockAlive`；若随后 `killBlock` 因 Rex 不可达失败并回滚 roster，`isBlockAlive` 不会恢复，导致实际仍活着的成员不再投递，mission 可能错误走向 `ended`。
2. **transient `removing` 不是崩溃安全事务。** remove 协议至少包含“写 removing → kill block → append member_left → 写最终 roster”多步；任一中间点崩溃都可能留下 `removing=true` 但无完整 left 元数据。daemon、CLI、TUI 对该字段解释也不一致；atomic rename 只能保证单次文件写入不撕裂，不能保证跨步骤事务或并发 add/remove 的 read-modify-write 不互相覆盖。
3. **exit-suspected 仍有 in-flight `program_status` 应用竞态。** `refreshBlockStatuses()` 发起查询前过滤 pending exit，但异步结果返回时没有再次检查；若查询在途时收到 `child_exited`，stale `idle` 仍可能被写回并触发投递/补 enter。`checkAndDeliver()` 也缺少直接跳过 `pendingExitEvidence` 的硬保护。
4. **关键反向/竞态测试不足。** 现有测试曾覆盖 nominal 行为，但未真正覆盖 remove rollback/crash、in-flight `program_status` 与 `child_exited` 交错、reconcile “判死前重读”本身的必要性，以及 TUI 三类 Rex 事件 envelope 的完整降级路径；stop 测试也部分依赖直接调用私有方法。
5. 第一轮复审指出的 stale idle 投递、查询失败沿用旧状态、left transient failed 阻 ended、FakeRex missing block 静默成功、stop 后写事件等问题，WIP 中已有修复和测试；但上述第二轮问题未闭环，因此 `210/210` 测试通过不等于 B3 可验收。

#### 原三个可选方向（已由下方提案收敛）

- 授权第三轮定向修复（分离 `removing` 与 left、补回滚/崩溃恢复）：复杂度最高，新增持久化协议。
- 简化 remove 契约（先写 `member_left` 再 best-effort kill）：**本提案采用**。
- 回滚 B3 WIP 并重新设计：作为第三轮失败后的退路。

#### B3 收尾方案（2026-11-28；Root 提案，architect 已确认并修订；维护者已授权第三轮）

**结论：采用“简化 remove 契约”（原方向二），只做一轮定向收尾；不回滚 WIP，不做 `removing` 事务化。** architect 复核结论为“确认，但需修改”，修改已全部并入本节（依据：`.tmp-test/b3-architect-confirm.md`）。维护者已确认该方向并授权第三轮；同时要求先实测 `rex block close` 对不存在 block 的报错措辞。

##### 为什么选这条

- 问题 1、2 的根因相同：把 remove 的中间态存成 roster 里的 transient `removing`，而 roster 是多步写、非事务。与其补回滚与崩溃恢复（新增持久化状态协议，按全局规则须先拍板），不如删掉这个中间态。
- `events.ndjson` 已是 flock 保护的 append-only 单一事实源，daemon 本就从它折叠 `leftHandles`（`daemon.ts:331-346`）。让 `member_left` 成为 remove 的**唯一提交点**，remove 就只有“已提交 / 未提交”两态，没有需要回滚的中间态。
- 代价（Rex 失败时可能留下孤儿 block）属罕见边界：按“罕见则 Fail-Fast + 明示”，不建恢复协议。
- architect 逐崩溃点核对：daemon 与 TUI 在 ②③间 / ③④间 / ④后均已正确忽略 left 成员；CLI 侧有 5 处只读 roster，需改为以 events 为准才算闭环（见 Approach 1）。

##### 决策 D18（已确认）

| 编号 | 关联 | 决策 |
|---|---|---|
| D18 | B3 问题 1、2 | `remove-role` 顺序：① 读 roster 与 events，校验成员存在、events 中无 `member_left` → ② `appendEvent(member_left, reason=removed, block_id)`（**唯一提交点**）→ ③ **重读 roster**，只给目标成员写 `left/left_seq/left_at`（仅缓存）→ ④ best-effort `killBlock`。删除 roster `removing` 字段及所有读取。④ 的错误分类：错误消息匹配 `block target … not found`/`session target … not found`（block 或 session 已不存在，见 design F12，如已失败成员）视为成功，退出码 0；`exitCode === 3`（Rex 不可达）退出码 3；其他错误退出码 1。3 与 1 均经 `CrewCliError` 在 stderr 输出“成员已移出 mission，但 block `<id>` 可能仍存活”，并附 `formatKillBlockArgs`（`cli.ts:16`）生成的可复制命令 `rex block close -s <session> <id>`。提交后一律不回滚；kill 失败不得跳过 ③。所有读取方判定 left 一律以 events 的 `member_left` 为准，roster 的 `left` 仅为缓存。已 left 的成员再次 remove 退出码 1，报错附同样的 block 提示（只加文案，不重试 kill）。不新增 `--force` 或重试命令。remove-role 退出码 3 的含义由“什么都没变”改为“已提交，block 可能仍存活”，须在 design §10 写明。 |

##### 实施内容（一次委派、一个 worker；同一状态一致性，不拆）

**Approach（Root 写入任务包）**

1. **remove-role 与读取侧（`mission.ts:1112-1172` 起）**：按 D18 重排；删除 `removing` 写入与回滚分支。在 `mission.ts` 内加一个 helper（名字由 worker 定，不新增文件/schema），用 events 的 `member_left` 补全 roster 成员的 `left/left_seq/left_at`，并用于：`mission.ts:1129`（已 left 校验）、`mission.ts:1004`（add-role brief 花名册）、`showMission` 返回的 roster（`mission.ts:588`，JSON schema 不变）、`cli-impl.ts:558-566`（`crew roster`）、`cli-impl.ts:678-680`（`msg post --to` 已 left 的 handle 按未知 handle 处理，退出码 2）。daemon（`daemon.ts:331-346`）与 TUI（`runner.tsx:203/219`）已以 events 为准，只需删除 `daemon.ts:346` 的 `m.removing` 并同步 `daemon.ts:265/291-292` 注释。
2. **读序不变量**：reconcile 先 `listBlocks` 快照，再读 events，判死前**再读一次**（`daemon.ts:293-294`），保留不删。新协议下 block_missing 靠第一次读即可；第二次读用于覆盖 process 查询 await 期间到达的、由 kill 引起的 `child_exited`（其 `member_left` 在第一次读之后才写入）。更新注释，并写入 design §7.1/§7.2。
3. **in-flight 竞态（问题 3）**：
   - 每个成员加仅内存的单调 `statusEpoch`（不是持久化）。在 `child_exited`、`program_status_removed`、`program_status_changed`（`daemon.ts:597`）、left 状态变化、设置 `pendingExitEvidence`、`markMemberProcessGone`（`daemon.ts:219`）时递增。
   - `refreshBlockStatuses` 应用结果的三个分支（查询失败、records 为空、有 state；`daemon.ts:462-476`）均先比较 epoch，并重查 left / processExited / pendingExitEvidence / stopped，不符则丢弃。
   - `checkAndDeliver`（`daemon.ts:644`）与补 enter 分支（`daemon.ts:667-678`）对 `pendingExitEvidence` 硬跳过。
   - **完成侧守卫**：`runDeliveryTask`（`daemon.ts:736`）/ `runLeftoverTask`（`daemon.ts:715`）在 await 之后，若成员已 left / processExited / 有 pendingExitEvidence，只清 `isDelivering`，不改状态、不写 delivery 事件（`recordDelivery`，`daemon.ts:764`）。先 left 后 kill 使“left 时投递在途”变常态，此项必须做。
4. **测试（问题 4；均须先失败后通过），只覆盖下列项**：
   - 崩溃于 ④（events 有 `member_left`、roster 无 `left`）：`crew roster` 显示 `[left]`；`mission show` 文本与 JSON 的 `roster[].left` 为 true；`msg post --to` 该成员退出码 2；daemon 不判 failed、不投递；再次 remove 退出码 1 且报错含 block id；TUI 卡片显示已离开。
   - `killBlock` 报 not found（已失败成员）：退出码 0，无孤儿提示。
   - `killBlock` 报其他错误：退出码 1，有提示，roster 已写 left。
   - `killBlock` 报不可达：退出码 3，有提示，roster 已写 left，daemon 不再向该成员投递，mission 不因此变 `failed`。
   - reconcile（改写）：按住 `callBlock('process')`；await 期间追加 `member_left`、kill 并发出 `child_exited`；放行后断言未判 failed。去掉判死前二次重读，此测试必须失败。重写或删除 `b3-member-liveness.test.ts:555` 的旧顺序用例。
   - in-flight：`program_status` 查询挂起期间注入 `child_exited`，放行后返回 `idle`，断言 idle 未写回、未触发 `sendText`/补 enter；变体：挂起期间来了 `program_status_changed{working}`，轮询返回 idle，断言 `rexStatus` 不被覆盖。
   - 完成侧：投递在途时成员 left，`sendText` 失败，断言 left 之后不写 `delivery` 事件。
   - TUI：对 Rex 的 `program_status_removed`、`child_exited`、`block_closed`（`runner.tsx:294-316`）各一个降级用例，每种覆盖 session_event 包装与裸 block_event 两种格式；断言 live 状态被清、卡片变 unknown、不覆盖 daemon 写出的 failed。stop 测试改走公开 `stop()`，不直接调私有方法。
5. **design.md 同步**：§5.1 roster 注释（left 仅缓存，以 `member_left` 为准）；§7.2（`design.md:211`）删除“或 roster 中 transient `removing` 标记”，改为“以 `member_left` 事件为唯一提交点；remove-role 先写事件再关闭 block”；§7.1/§7.2 补 reconcile 读序；§8.2（`design.md:253`）改“left/removing 成员”为“left 成员（以 `member_left` 为准）”，并注明“`ended` 不保证 block 已关闭”；§10 增加 `mission add-role | remove-role` 一行及 remove-role 契约（提交点、not found 视为成功、提交后 kill 失败返回 3 或 1 并给出 `rex block close` 命令）。
6. 保留 WIP 中第一轮复审问题的既有修复与测试，不重写。

**不做（Non-Goals；审查建议超出此线可据此拒绝或后置）**

- 不给 roster 写入加跨步骤事务、文件锁或版本号；add-role 写 roster 前重读也后置。见 N10。
- 不新增 `removing` / `pending_remove` 事件或字段，不新增孤儿 block 清理命令，不做 kill 重试，不做 re-remove 时补完剩余步骤。
- 孤儿 block 里的成员仍能以已 left 的 handle 执行 `crew msg post`：本轮不处理（旧实现同样存在）。
- `ended` 只表示 mission 内没有在册成员在运行，不保证 block 已关闭；与 D1 一致，且 `ended` 仅展示用，无自动动作。
- TUI 对已 left 成员 block 的临时 feed 行（`runner.tsx:338` 一带）归 B5（#25）。
- 不改 D1/D3 已定语义，不扩 runtime 支持范围。

##### 验收与审查

- 靶向：`bun test test/b3-member-liveness.test.ts test/daemon.test.ts test/rex.test.ts test/tui-mission.test.tsx test/tui.test.tsx test/mission.test.ts test/cli.test.ts test/b2-cli-contract.test.ts` 全过，随后 `bun test` 全量通过。完整门禁（`make ci`）不在此跑，留到 B0–B8 收敛后的最终变更，在独立 worktree 跑一次。
- reviewer 材料：`git diff` 导出到 `.tmp-test/b3-final.patch`，未跟踪测试文件路径单列。审查范围写明“D18 与上述 4 项问题的闭环 + 第一轮已修项不回归”，依据为本节、`.tmp-test/b3-architect-confirm.md` 与 design.md §7/§13。
- reviewer 通过后才提交 B3（单个 commit，含 design 同步）。B4、B5 与 B3 同文件（`daemon.ts`、`App.tsx`、`runner.tsx`），须在 B3 提交之后开展。

##### 失败与升级规则

- 这是 B3 的**第三轮**，也是最后一轮自动推进：reviewer 仍不通过，或修复需引入 D18 之外的持久化字段/协议，立即停止并交回维护者，转原方向三（回滚 B3 WIP，重新设计存活/remove 协议），不再自转。
- 重新规划触发条件（任一出现即停止，不自行改口径）：
  - 真实 `rex block close` 对已不存在 block 的报错已在 2026-11-28 实测并写入 design F17：退出码也是 3，但 stderr 为 `block target "<id>" not found`；session 不存在时含 `session scope: session "<id>" not found`。因此实现必须先按 stderr 的 not-found 文案分类为成功，再按 exitCode 3 判断 Rex 不可达；若后续真实行为与该措辞不符则停止重规划。
  - 任何读取方需要“left 已提交但 block 还活着”的中间态，或要求 `ended` 必须等 block 关闭后才出现（意味着新增状态）。
  - `statusEpoch` 不够用，需要持久化先后顺序或新增事件。
- worker 验证连续失败两次，或发现 D18 的步骤顺序与 design/CLI/TUI 现有契约冲突，以纯文本交回 Root，不自行改口径。

##### 对其余批次的影响

- B4–B8 已在 B3 第三轮提交后按序完成；执行期间遵守了“B3 完成前不动 `daemon.ts`、`App.tsx`、`runner.tsx`”的隔离约束。
- B1 的 `dist/crew` 干净 PATH 冒烟已在最终重活验证完成，重活均走 `slot`，preflight 与 smoke 证据分别见 `.tmp-test/final-slot-preflight.log` 和 `.tmp-test/final-m3-smoke-report.md`。

---

## 三、问题总表

级别为复核后的建议级别（括号内为原级别）。

| # | 标题 | 级别 | 类型 | 事实核查 | 批次 |
|---|---|---|---|---|---|
| 1 | block / 进程退出后 `gone` 语义缺失 | P0 | 设计空白→D1 | 属实，`gone` 不可达 | B0/B3 |
| 2 | 启动子进程硬编码 `crew`，且成员 PATH 未前置 | P0 | 偏离设计+空白→D2 | 属实，比原描述多 N2 | B1 |
| 3 | 未知状态当作 idle | P1（P0） | 设计空白→D3 | 属实；默认 pair 罕见 | B3 |
| 4 | unverified 退避常数 | P1（P0） | **偏离设计**（§7.3 已定义 120s） | 部分属实 | B4 |
| 5 | 投递前不重读未读 | P1（P0） | 偏离设计（§7.3 第 1 步） | 属实，窗口约 100ms | B4 |
| 6 | mission 外写命令静默选最新 | P0 | **偏离设计**（§10） | 属实 | B2 |
| 7 | Rex 不可达未返回退出码 3 | P1（P0） | 偏离设计（§10） | 部分属实 | B2 |
| 8 | CLI 参数解析不校验 | P1（P0） | 偏离设计（§10 退出码 2） | 属实，更严重 | B2 |
| 9 | CLI/TUI body 定址不一致 | P2（P0） | 设计空白→D8 | 属实，仅影响显示 | B5 |
| 10 | 裸 `crew` 在共享 `CREW_HOME` 复用他 cwd mission | P2（P0） | **偏离设计**（§10 “当前工作区”） | 属实，仅显式共享时可达 | B2 |
| 11 | `/a` 只能答最近一题 | P2（P0） | 设计空白→D9 | 属实，CLI 可绕过 | B5 |
| 12 | daemon 每 tick 全量扫描 | P2（P1） | 先测量 | 属实 | B7 |
| 13 | 确认期间反复整屏 capture | P2（P1） | 先测量 | 部分属实 | B7 |
| 14 | `appendEvent` 全量读求 seq | P2（P1） | 先测量 | 属实 | B7 |
| 15 | `spawnSync` 阻塞且无 timeout | P1 | 设计空白→D10 | 属实 | B4 |
| 16 | mission 元数据非原子写 | P2（P1） | 偏离常规 | 属实 | B6 |
| 17 | 启动失败残留 mission 目录 | P2（P1） | 设计空白→D11 | 属实；与 #6 叠加 | B6 |
| 18 | 默认配置源码级重复 | P3（P1） | 清理 | 属实，内容暂同步 | B6 |
| 19 | 配置缺失静默降级 | P2（P1） | 偏离常规 | 属实 | B6 |
| 20 | `queues_input_mid_turn` 无消费者 | P3（P1） | 设计空白→D12 | 属实，设计未提及 | B8 |
| 21 | 订阅重连无退避上限 | P3（P1） | 缩范围 | 属实 | B8 |
| 22 | TUI fallback 不理解 failed/ended | P3（P2） | 缩范围 | 属实 | B3 |
| 23 | Roles 不能滚动 | P3（P2） | M4 人工项 | 属实 | B8 |
| 24 | Composer 光标/多行 | P3（P2） | 设计空白→D13 | 属实，另有截断后越界 | B8 |
| 25 | 状态事件刷屏 Feed | P2 | 直接做 | 属实，高频可见 | B5 |
| 26 | 无 typecheck | P3 | 设计空白→D14 | 属实，需 2 个 devDependency | B8 |
| 27 | flock 绑定 Linux | 关闭（P3） | 仅改文档→D15 | 属实，dlopen 已 fail-fast | B8 |
| 28 | FakeRex 失败语义覆盖不足 | 并入 #1 | — | 属实 | B3 |
| 29 | `prototype/` 遗留 | P3 | 设计空白→D16 | 属实 | B8 |
| 30 | 文档契约漂移 | P3 | 设计空白→D17 | 属实 | B8 |

### 新增项（architect 核实时发现）

| 编号 | 问题 | 依据 | 归属 |
|---|---|---|---|
| N1 | `findMission` 的 `ctx.cwd` 是调用者 cwd，非 mission.json 内 cwd；`add-role` 会在错误目录启动成员、用错配置目录（P1） | `mission.ts:281/315/924/987/591` | B2 |
| N2 | 成员 PATH 未前置 crew bin 目录（design §6） | `mission.ts:789-796` | 并入 #2 / B1 |
| N3 | confirmed 后仍未读时无重投节流，成员回 idle 即再敲 notice；`REDELIVERY_INTERVAL` 实际未使用 | `daemon.ts:513-516` | 并入 #4 / B4 |
| N4 | 不上报状态的 runtime，“输出安静兜底”不存在：`lastOutputTime` 仅在 Rex 事件中更新，10s 后永远 ready，可能向忙碌成员敲 notice | `daemon.ts:379`、`readiness.ts` 第 6 步 | 并入 #3 / B3（D3 声明不支持） |
| N5 | `spawnSync` 无 timeout，rex 卡住会冻结整个 daemon（P1） | `cli.ts:75` | 并入 #15 / B4 |
| N6 | 未知 mission id 退出 1，§10 要求 2 | `mission.ts:298-301`、`cli-impl.ts:69-75` | 并入 #8 / B2 |
| N7 | daemon 不把成员 `needs_you` 映射为 mission `needs_you`，TUI fallback 会映射 | `daemon.ts:613`、`App.tsx:73` | 并入 #3 / B3 |
| N8 | TUI `/a` 无法回答无 choices 的问题 | `App.tsx:307` | 并入 #11 / B5 |
| N9 | mission 外执行 `msg read` 会以 `human` 身份写 `inbox_read`，与 §2 “human 没有收件箱”冲突 | `cli-impl.ts:626` | P3，只记录 |
| N10 | 并发 `add-role` / `remove-role` 对 roster 的读-改-写可能互相覆盖。roster 只由人执行的 CLI 写入（`mission.ts:232/453/1080` 及 remove-role），TUI 与 daemon 只读，仅人手动并发才触发。覆盖 left 标记由 events 合并兜住；remove-role 覆盖掉并发新加的成员会让 daemon 不跟踪该成员且不报错。本轮仅在 remove-role 写 roster 前重读一次（D18 ③），不加锁（P3，只记录） | `mission.ts` roster 写入处 | 仅记录 |

---

## 四、实施约定

- 每批作为一次委派，worker 按“先写失败测试 → 实现 → 验证”交付；B3、B4 因涉及状态一致性/投递并发，交付后须经独立 reviewer（写明待审范围与依据，必要时先导出 diff 为文件）。
- B0 先行；B1、B2 可并行（写不同文件，需隔离 worktree 或串行）；B3 在 B0 结论落入 design §13 后开始。
- 同一批连续 2 轮审查未过，或修复需引入计划外持久化/新协议时，停止并交回用户裁决。
- 临时文件一律放 `.tmp-test/`，禁止 `/tmp`；重活（M3 冒烟、5 万事件测量等）用 `slot` 提交，并先跑 `slot audit`、`slot status` 写入项目日志。
