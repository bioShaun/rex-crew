# crew 审阅 / 决策问题清单

日期：2026-11-28  
范围：对当前 `crew-pair-cli` 项目的正确性、一致性、效率和遗留物做全量审阅后，**尚未擅自修复**、需要维护者确认语义或设计取舍的问题。

已经在本轮修复并提交的问题不列入本文档。本文档只保留未决项；每项都给出风险、需要决策的问题和建议。建议不是最终契约。

## 使用方式

建议先处理 P0 中的语义问题，再处理效率与清理项。每项关闭时建议补充：

1. 决策结论；
2. 对应设计文档更新；
3. 先写失败测试，再实现；
4. 验证命令与结果。

---

## P0：正确性与 CLI / daemon 契约

### 1. Rex block / 进程退出后的 `gone` 语义缺失

- **现状**：daemon 初始化成员时把 `isBlockAlive` 设为 true，之后没有通过 `rex block ls`、进程状态或 Rex 事件刷新；`determineReadiness` 虽然有 `gone` 分支，但真实运行中几乎不可达。
- **影响**：成员进程退出、block 被关闭后，daemon 可能仍把它当 busy/idle 成员，mission 也不会准确进入 failed/ended。
- **待决策**：
  - Rex 中“进程退出但 block 仍存在”与“block 被删除”分别如何表示？
  - exited / stopped / failed 是否应该区分？
  - ended 与 failed 的边界是什么？
- **建议**：先用真实 Rex 做探针实验并记录行为，再把结果写进 `docs/design.md` 的 Rex block 契约；FakeRex 同步建模后再实现 daemon 检测。

### 2. 单二进制或开发入口启动 mission 时仍假设 `crew` 在 PATH

- **现状**：`startMission` 创建 console/daemon block 时硬编码执行 `crew tui <id>` 和 `crew daemon <id>`。
- **影响**：即便 `./dist/crew` 本身可以直接运行，若它所在目录不在 PATH，mission 子进程仍可能启动失败；从源码入口运行也有同类问题。
- **待决策**：crew 的安装模型是“必须安装到 PATH”，还是“单二进制可自举”。
- **建议**：优先实现自举：编译二进制用 `process.execPath`，源码运行用当前 Bun executable + 当前 CLI 入口；同时保留 PATH 查找作为兼容路径。

### 3. 未知成员状态被当作 idle，可能过早 settled

- **现状**：`updateMissionState` 只有 `working`、left、未读才阻止 all-idle；没有 Rex status 或状态未知时，`allIdle` 仍可能为 true。
- **影响**：成员刚启动、Rex 状态尚未上报或状态流异常时，mission 可能显示 settled。
- **待决策**：unknown/starting 是否应视为非 idle；还是依赖 readiness 的输出安静时间兜底。
- **建议**：保守处理为“未知不算 idle”，并在 console 中显示 unknown/starting，避免给用户“已稳定”的假信号。

### 4. unverified 重投退避常数与设计表不一致

- **现状**：实现使用 30 秒退避；设计表同时存在 `REDELIVERY_INTERVAL=30s` 与 `REDELIVERY_BACKOFF=120s`，但没有明确 unverified 使用哪一个。
- **待决策**：unverified 同一条积压的最小重试间隔到底是 30s、120s，还是二者分别对应不同触发源。
- **建议**：把 120s 作为同一成员连续重试的最小间隔，把 30s 作为事件驱动之外的安全兜底轮询；若采纳，需要同步设计和测试。

### 5. 投递前没有按设计重读未读数，也无法取消进行中的投递

- **现状**：投递循环先计算 unreadCount，再异步执行 capture/send/confirm；真正 sendText 前没有重新投影 inbox。`msg read` 只能清理后续状态，不能中断已经启动的 delivery task。
- **影响**：人已经用 `crew msg read` 读完后，daemon 仍可能把旧 notice 打进成员输入框。
- **待决策**：是否接受这个小竞态，还是要求严格 best-effort 取消。
- **建议**：至少在 `executeDelivery` 的 sendText 前重新读取 events/inbox；进一步可把 delivery task 拆成可取消阶段，在 `msg read` 后取消尚未发送的 notice。

### 6. `findMission` 在 mission 外会静默选择最新 mission，和设计契约冲突

- **现状**：多数 CLI 在不传 `--mission` 时使用最新 mission。
- **设计**：`docs/design.md` 写的是成员在 mission 内可靠定位自己；在 mission 外使用成员侧命令需要显式 `--mission <id>`。
- **影响**：人在错误目录或共享 `CREW_HOME` 下运行写命令时，可能误写入另一个 mission。
- **待决策**：便利优先（默认最新）还是安全优先（mission 外必须显式指定）。
- **建议**：读操作可以默认最新；写操作（`msg post/ask/answer/add-role/remove-role`）在 mission 外应要求显式 `--mission`，除非用户在交互中明确确认。

### 7. `mission ls/show` 在 Rex 不可达时只显示 unknown，未落实退出码 3

- **现状**：Rex 查询失败被吞掉，mission 状态变成 `unknown` 或 ended，但 CLI 仍成功退出。
- **设计**：退出码 3 表示 Rex server 不可达。
- **待决策**：本地信息照显但进程退出 3，还是直接报错退出 3。
- **建议**：human-readable 输出可以先显示已知 mission 信息，再在 stderr 明确 Rex 不可达并返回 3；`--json` 模式下应包含结构化错误。

### 8. CLI 手写参数解析不校验缺值、未知 flag 与 NaN

- **现状**：多处 `--to`、`--mission`、`--goal`、`--since` 等直接消费下一个 token；缺值可能得到 `undefined`，数字解析失败可能是 NaN，未知 flag 常被静默忽略。
- **影响**：违反“用法或引用错误退出码 2”的契约，错误输入可能变成错误行为。
- **待决策**：是否引入统一 parser，还是继续手写但集中封装 `readValue/readInt/unknown` 校验。
- **建议**：先封装轻量 helper，不引入外部依赖；所有写命令遇未知参数、缺值、NaN 一律退出 2。

### 9. CLI 与 TUI 对定址前缀是否留在 `body` 中不一致

- **现状**：CLI `crew msg post '@planner hello'` 通常把 `@planner hello` 原样放进 body；TUI 会剥掉开头定址，只写 `hello`。
- **影响**：同一语义消息在事件日志里的文本形态不一致，下游投影、搜索和 feed 显示都可能分叉。
- **待决策**：事件 `body` 应该保留原始输入，还是保存规范化正文。
- **建议**：保存规范化正文，把收件人放在 `to`；如需审计原始输入，可另存 `raw_body` 或保持 CLI 事件兼容一段时间。

### 10. 裸 `crew` 在共享 `CREW_HOME` 下可能复用其他 cwd 的 mission

- **现状**：quick-start 在 missions 目录中找最新 active mission，没有过滤 mission 自身的 cwd。
- **影响**：如果用户把 `CREW_HOME` 设为全局共享目录，在一个项目中运行裸 `crew` 可能跳到另一个项目的 console。
- **待决策**：`CREW_HOME` 是每工作区私有，还是允许多工作区共享。
- **建议**：若 mission.json 中有 cwd，quick-start 复用时必须规范化并匹配当前 cwd；不匹配则新建 mission。

### 11. `/a` 只能回答最近一个未答问题

- **现状**：TUI `/a <n>` 总是找最近一个未答 question；多个问题并存时无法选择 qid。
- **待决策**：是否扩展为 `/a <qid> <n>` 或提供选择交互。
- **建议**：保留当前简写，同时增加显式形式 `/a <qid> <n> [note]`；CLI/TUI 的 pending list 输出 qid。

---

## P1：效率、可靠性与架构取舍

### 12. daemon 每 500ms 全量扫描事件并逐成员投影 inbox

- **现状**：每个 tick 都 `readEvents` 全量读日志，再对每个成员运行 `projectInbox`；成本随 `members × events` 增长。
- **附加问题**：`reconcileTimerId` 从未调度，是死字段；设计中的 30s reconcile 与当前 500ms 全量轮询的关系不清。
- **建议**：先明确 reconcile 的用途，再实现增量事件索引或 per-member watermark cache；短期至少缓存文件 mtime/offset，避免无变化时全量重读。

### 13. 投递确认期间反复 capture 整个 screen + scrollback

- **现状**：确认窗口内每 100ms capture 一次完整屏幕与滚动缓冲区；长会话中数据量可能很大。
- **影响**：Rex、daemon 和终端代理都有额外负载；同步 CLI 调用还会阻塞事件循环。
- **建议**：推动 Rex 提供尾部 N 行 capture，或单次 capture 后本地截尾；确认策略也可降低频率并依赖 program_status 事件。

### 14. `appendEvent` 每追加一条事件都全量读取日志求最后 seq

- **现状**：事件越多，单次追加越慢，长期运行呈 O(n²) 趋势。
- **建议**：flock 内从文件尾部反向扫描最后一个完整行；仍保留 malformed tail 修复语义，并为性能与正确性补测试。

### 15. CliRexAdapter 全部使用 `spawnSync`

- **影响**：daemon 调 Rex 时会阻塞 Node/Bun 事件循环，影响其他成员、watch 与定时器。
- **待决策**：为了简单继续接受同步调用，还是改为异步 spawn。
- **建议**：daemon 路径改异步；CLI 一次性命令可保留同步实现。

### 16. mission 元数据仍有一部分非原子写

- **现状**：初始 `mission.json/roster.json` 以及后续 `rex_session_id` 更新直接写文件；只有部分 roster 更新使用 atomic helper。
- **影响**：崩溃或断电可能留下半 JSON，daemon/TUI 读取失败。
- **建议**：统一使用临时文件 + rename 的原子写；至少 mission.json 与 roster.json 必须一致处理。

### 17. 启动失败回滚只清理 Rex session，mission 目录仍保留半成品

- **现状**：本轮已补充 session 清理，但 mission 目录、初始事件和 brief 仍保留。
- **待决策**：保留现场便于诊断，还是完整删除失败 mission。
- **建议**：默认保留目录但在 mission.json 或事件中记录 `start_failed`；提供 `crew mission rm` / cleanup 命令，而不是自动删除证据。

### 18. 内置默认配置与 `defaults/` 文件仍存在源码级重复

- **现状**：本轮已同步两边内容，但未来仍可能漂移。
- **建议**：构建时嵌入 defaults，或由 defaults 自动生成 fallback 源码；不要长期维护两份手写配置。

### 19. 配置缺失/解析失败目前是静默降级或 warning

- **现状**：role prompt 文件、crew conventions 文件缺失时会得到空字符串；TOML parse 失败也只是 warning 后继续。
- **影响**：agent 可能以空角色提示词启动，错误很晚才暴露。
- **建议**：被引用的 prompt/conventions 缺失应 fail-fast；未被当前 crew 引用的损坏配置可以 warning。

### 20. `queues_input_mid_turn` 已配置但不影响行为

- **现状**：runtime 配置、roster 快照和测试都存在，但 daemon 不消费该字段。
- **待决策**：实现“忙时排队输入”优化，还是删除该配置直到有实现。
- **建议**：短期在设计文档标注 reserved/unimplemented；长期若实现，应先定义不同 runtime 的中途输入语义。

### 21. Rex events 订阅重连没有错误分类与退避上限

- **现状**：订阅失败会固定 1s 重试，server 长时间不可达、认证/参数错误和普通网络断线没有区分。
- **建议**：至少区分 fatal 与 transient；重连使用 capped exponential backoff，并把状态暴露到 mission warning。

---

## P2：TUI / 交互设计

### 22. 独立 App 的本地 `computeState` 仍不理解 failed/ended

- **现状**：真实 MissionApp 已改为优先展示 daemon 的 mission_state；但没有 missionState 的独立演示/测试 fallback 仍只看 working/unread/question。
- **建议**：让 fallback 也识别成员 failed/stopped，或者明确它只是 demo fallback，不作为真实状态来源。

### 23. Roles 区域只截断，不能滚动

- **现状**：成员较多或终端较矮时，后面的角色卡片不可见，选中项也可能滚出屏幕。
- **建议**：实现 Roles 列表滚动/窗口化，保证选中项可见；小型 crew 不滚动。

### 24. Composer 光标与宽字符、多行输入模型比较脆弱

- **现状**：render 期间直接调用 `setCursorPosition`；输入框单行展示，粘贴换行被压扁；光标位置依赖终端总高度的固定公式。
- **影响**：中文 IME、组合字符、多行粘贴、终端高度变化时可能出现光标错位。
- **建议**：把光标定位移到布局 effect 中，按实际 composer border 位置计算；明确是否支持多行草稿，若不支持则在粘贴时用空格替代换行并提示。

### 25. Rex 状态事件作为临时 system 行进入 Feed 可能刷屏

- **现状**：每次 `program_status_changed` 都可能插入一条临时 system 行。
- **建议**：默认只更新角色卡片，不进入协作 Feed；可在 debug/verbose 模式下保留事件流。

---

## P3：测试、可移植性与遗留物

### 26. 没有独立 TypeScript 类型检查

- **现状**：`tsconfig` 开启 strict，但仓库没有 `typescript` devDependency，也没有 `typecheck` script；`bun test` 和 Bun build 不等于完整类型检查。
- **建议**：添加 `typescript` 与 `bun run typecheck`（`tsc --noEmit`），并入测试流程。

### 27. flock 绑定 `libc.so.6`，是 Linux 专用实现

- **现状**：`events.ndjson` 与 `daemon.lock` 都直接加载 `libc.so.6` 的 `flock`。
- **影响**：如果要在 macOS 上运行单二进制会失败或行为不明。
- **待决策**：本项目是否只支持 Linux。
- **建议**：若只支持 Linux，在设计与 CLI 启动检查中明确；若要跨平台，抽象 lock backend。

### 28. FakeRex 对真实失败语义覆盖不足

- **现状**：FakeRex 不能完整模拟进程退出、sendText 对 capture 的影响、Rex server 错误细节、不同 app/runtime 的 composer 行为。
- **影响**：gone、leftover、unverified 的测试置信度有限。
- **建议**：优先补真实 Rex 探针，再按探针结果扩展 FakeRex，而不是凭猜测建模。

### 29. `prototype/` 是明确标注的 throwaway，但仍完整保留在仓库

- **现状**：设计文档说明不要在其上扩展；现在生产 TUI 已实现。
- **待决策**：继续保留作为历史演示，移动/归档，还是删除。
- **建议**：如果没有继续使用价值，删除或移到文档附件；保留会造成“两个 TUI”认知负担。

### 30. 文档仍有零散契约漂移

- `crew mission start ... [-q|--json]` 中的 `-q` 未实现也未定义 quiet 语义。
- `docs/execution.md` 是里程碑分派手册，部分流程对当前维护阶段可能已过时。
- `AGENTS.md` 的项目阶段描述停留在早期里程碑口径。

**建议**：把 execution 文档标为历史流程文档或拆出仍然有效的仓库规则；`-q` 要么实现，要么从设计/help 中删除。

---

## 建议优先处理顺序

1. **先定 Rex block/进程死亡语义**（问题 1）；这是 failed/ended、投递停止和成员离开的基础。
2. **修 self-command / PATH 模型**（问题 2）；否则单二进制交付不能完整闭环。
3. **明确 mission 外写命令是否必须显式 `--mission`**（问题 6）；这是误操作风险最高的 CLI 语义。
4. **统一投递语义**：unverified backoff、投递前重读 unread、取消进行中投递（问题 4、5）。
5. **统一 CLI parser 与退出码**（问题 7、8）。
6. 之后再做事件日志索引、capture 尾部读取和 daemon 异步化等效率优化（问题 12–15）。
