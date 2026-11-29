# crew 审计后续 spec（follow-up）

迁移注记（2026-11-30）：本 spec、上一轮审计修复以及 B1-1/B1-2 增量已从原未提交工作区迁移到 CLI breaking rename 后的 `main`（`56f19f6`）；命令名已按新 CLI 更新。B1-3 仍维持“复核拦下、未实施”的状态。

基线：`main` 的 `11fee88`，加上工作区里上一轮的 16 个审计改动（未提交，本轮保持不动）。用户已批准：把审计建议整理成本 spec，再从第一批开始执行。本文自包含，不依赖 `/project/tmp`。

## 1. 背景与边界
- **范围**：第一批 B1 的三项（见 §2）按 §5 逐项放行。B1-1、B1-2 已通过单项独立验收；B1-3 的方案连续两轮未通过独立复核，尚未实施，停在用户裁决前。B2 仅为后续建议，不是 B1 门禁的一部分。
- **不做**：
  - 新增事件 schema、锁、文件发布或目录所有权协议；
  - 改动 D5、D18、N9、N10；
  - 未经测量的性能改动；B7 结论（约 5 万事件时 tick ≤50ms）保留，不重跑 50k 基准；
  - 真机 Rex.app 的手工验收不在本轮。
- **待用户确认（本轮保持现状，不实施，不阻塞 B1）**：旧 mission 的 `mission.json` 缺 `rex_session_id` 时是否 fail closed。
  - 建议：`crew stop`、`crew attach`、`crew add-role`、`crew remove-role` 在任何副作用之前就拒绝，包括写 `member_left` 之前；
  - 本地历史仍可查看（`show`、`feed`、`msg read --since`）；
  - 不自动认领同名会话，也不迁移旧记录。

## 2. B1 方案与待修订草案
- **B1-1 `scripts/bench-b7.ts`**
  - `--out` 保留五个既有产物及其普通同名文件覆盖语义：`b7-results.json`、`b7-results.md`、`events-50k.ndjson`、`events-1000.ndjson`、`events-10000.ndjson`。`events-50k.ndjson` 是固定历史名，实际写入 `--events` 条事件；两份前缀日志的生成算法、内容和格式不变。
  - 只迁移真正的临时项（初始 `home/`、`tick-home-*`、`append-work-*` 等）。仓库根由 `import.meta.dir/..` 得出；先用 `mkdir` 确保仓库 `.tmp-test/` 存在，再用 `fs.mkdtempSync(<仓库根>/.tmp-test/b7-work-)` 分配本次运行的 scratch，干净检出配自定义 `--out` 也能启动。
  - `finally` 只递归删除本次分配的 scratch；不删除 `--out`、不改动非产物内容，也不为写产物而删除同名目录。
  - 指标和 CLI（`--out`、`--events`、`--seed`、`--ticks` 及默认值）保持不变。
  - 启动时在 stdout 打印 `[b7] work=<绝对路径>`，供测试定位 scratch。
- **B1-2 `crew msg read`：stdout 写成功后才 ACK**（`src/cli/cli-impl.ts` 的 `handleMsgRead`；方案已修订，复核通过后才放行）
  - 现状核实：`up_to` 已经从同一次 `projectInbox` 快照里取（默认模式取 `proj.unread` 末项，`--all` 取 `proj.allInboxMessages` 末项）；ACK 前用的是 `console.log`，没有等待写入结果。本项只改「何时 ACK」，水位的取法保持现状，不得改坏。
  - 只改两条会 ACK 的路径：默认模式有未读时、`--all` 有收件时。按现有 `console.log` 的顺序把全部行拼成一段文本，每行以 `\n` 结尾，内容逐字节不变（包括 `\n--- Recent messages between other members ---` 前面的空行、`  Report:` 行和摘要行）。整段文本只调用一次 `process.stdout.write(text, cb)`。
  - 水位：`events` 只读一次，`proj` 只算一次，`up_to` 在写入之前就取定。旁人摘要的 seq 不计入水位，等待写入期间新到的消息也不计入。写成功后只追加一条 `inbox_read{from: handle, up_to}`，追加前不重新读取或投影。
  - 没有收件就不 ACK，这两条路径仍用 `console.log`，文本不变：`No unread messages.`（可附带摘要）和 `No messages.`。`--since`/`--from` 过滤分支、N9、`src/cli/main.ts` 的 `process.exit` 都不改。
  - 新增一个模块内私有 helper，不导出，也不新增参数或选项。它返回 Promise，只结算一次，以下三种情况都算失败：
    - `write` 同步抛错；
    - `cb(err)` 回调带错误；
    - 等待期间 `process.stdout` 发出 `'error'` 事件。

    只有 `cb` 被调用且不带错误才算成功。`write` 返回 `false` 只表示背压，照样等回调，不另等 `'drain'`。
  - 监听器清理：成功时立即移除临时加的 `'error'` 监听器。失败时把它保留到下一个宏任务（`setImmediate`）再移除，好接住紧随回调错误而来的 `'error'` 事件。迟到的通知不改变本次结算结果；这不保证移除监听器后仍能捕获未来的流错误。
  - 失败处理：抛出 `Error('stdout write failed; messages not acknowledged: <err.code||message>')`，由 `main` 的 catch 打印到 stderr 并返回 1。不追加 `inbox_read`，水位不推进，之后还会再次提醒。只写出一部分就失败也一样不 ACK。
  - 语义：`inbox_read` 只表示「输出已成功交给 stdout」，不表示有人读过。成功之后才出现的 stdout 错误不在本函数处理范围内，见 §7 的触发条件。多进程同时读仍按 §5.3「水位只前进」处理，不加锁。
  - 同步修改 `docs/design.md` §5.3 的 `crew msg read` 那一句：把「flush 成功后」改成「stdout 写入回调确认成功后（只表示已交给 stdout）；写失败时退出 1，不确认」。
  - 已否决：给 `main` 注入 writer 参数或改出口策略（属于新接口）；以最后打印的 seq 作为水位（会把旁人摘要算进去）；写完后重读事件再算水位（会把等待期间新到的消息算成已读）。
- **B1-3 投递一致性（复核拦下的修订稿，不可开工）**（`src/daemon/daemon.ts`、`src/daemon/delivery.ts`，只改内存态）
  - 本轮复核阻断：在途补键证据未覆盖 daemon 已采用的更新轮询结果；探针与发键后确认的验收边界不一致，部分红测可能因旧实现缺少新查询钩子而失败。下文保留为待修订稿，不作为实施依据。
  - **A 残留与未读解耦**（`MissionDaemon.recomputeInboxUnread`）
    - 未读为空的分支只在 `member.leftoverRequiresUnread` 为真时调用 `clearLeftoverState`；`unreadSince`、`stuckWarned`、`clearConfirmedRedelivery` 的处理照旧。
    - brief 残留只有两种解除方式：F 确认，或 `markMemberProcessGone`。
    - 残留期间，`checkAndDeliver` 的 leftover 分支无论被哪种方式唤醒都直接 `continue`，绝不调用 `sendText`。
  - **B §7.3 可选补键**（`executeDelivery`）：确认窗口结束且 `hasResidual` 为真时，依次取 token、现查一次 `getBlockStatusDetail`、再取 token。
    - token 为 null，或前后两次不相等：返回 `{unsubmitted, enterRetried:false}`，不发键。
    - 状态为 `working`：返回 `{confirmed, enterRetried:false}`。
    - 状态为 `idle` 或 `done`：沿用现有的补键和 200 ms 复核（`enterRetried:true`）。
    - 其他情况（`needs_you`、records 为空、查询失败、未知状态）：返回 `{unsubmitted, enterRetried:false}`。
    - 以下都不改：初次 Enter 和 `SUBMIT_DELAY`、窗口循环、`unverified` 的判定、`sendText` 前重读未读、不撤回 `sendText`（D5）。
  - **C 唯一新增接口**：`DeliveryContext.retryEnterToken?: () => number | null`。
    - 要求同步执行、不抛错；如果抛错按 null 处理；没有提供时视为 token 恒等。
    - daemon 在 `buildDeliveryContext` 中这样实现：`this.stopped || this.shouldDiscardDeliveryOutcome(member) ? null : member.statusEpoch`。
    - 以下情况都会让这次补键取消：stop；`member_left`（包括 `hasCommittedMemberLeft` 直接读日志发现的）；`pendingExitEvidence`（exit-suspected）；`processExited`；查询期间收到的任何 `program_status_changed`、`program_status_removed`、`child_exited`（这三种事件都会让 `statusEpoch++`）。因此迟到的 `idle` 不能让补键重新生效。
  - **D §7.4 只在 tick 里处理**
    - `checkAndDeliver` 增加一个私有选项 `{ fromTick?: boolean }`，只有 `tick()` 传 true。`onEventsFileChanged`、`handleRexEvent` 调用时，leftover 分支只 `continue`，不产生任何 Rex 调用。
    - 只有同时满足以下条件才启动 `runLeftoverTask`：`fromTick` 为真；`leftoverNoticeText` 存在；本次 tick 刚刷新的 `rexStatus` 属于 {`working`, `idle`, `done`}。
    - 删掉启动处的 `enterRetryCount < 2` 条件，预算判断移到 E 里。
  - **E `runLeftoverTask` 的执行顺序**（`retryLeftoverEnter` 的签名和实现都不改）
    - 守卫的定义：`ctx.retryEnterToken()` 非 null，且 `member.isLeftover && member.leftoverNoticeText === notice`。
    - ① 记下守卫值 t0；为 null 就返回。
    - ② 现查 `getBlockStatusDetail`。守卫值变了就返回；状态不是 `working`、`idle`、`done` 也返回。这一步不改缓存、不写事件、不计数。
    - ③ 做一次 `rex.capture(trim)`。守卫值变了就返回。如果 `!checkNoticeResidual(cap, notice, member.composerRows)`，走 F 确认。
    - ④ 仍有残留：状态是 `working` 或 `enterRetryCount >= 2` 时只观察，直接返回；否则先置 `keyStarted = true`，再同步调用 `retryLeftoverEnter`（它的第一步就是 `sendKey`）。
    - ⑤ 返回之后：如果已 stop、`shouldDiscardDeliveryOutcome` 为真或 `!member.isLeftover`，丢弃结果（不记账、不计数）；结果是 `confirmed` 走 F；其他结果 `enterRetryCount++`。
    - ⑥ catch：只有 `keyStarted` 为真且结果没被丢弃时才 `enterRetryCount++`。也就是说，`sendKey` 抛错或结果未知，按已发起一次计；探针失败、capture 抛错、没发键的路径都不计。finally 里置 `isDelivering = false`。
  - **F 确认**：抽成私有 helper，供 E③、E⑤ 共用，逻辑和原来的 confirmed 分支一样。
    - 先取出 `leftoverRequiresUnread` 和 `leftoverBatchMaxSeq`，然后 `clearLeftoverState`。
    - 是未读 notice 时调用 `applyConfirmedRedelivery`，最后 `recordDelivery(handle, 'confirmed')`。
    - brief 不设重投间隔；`hasDeliveredBriefNotice` 早已置真，所以不会再发 brief，下一条未读在 ready 后按常规投递。
  - **G 预算**
    - `runDeliveryTask` 的 unsubmitted 分支改为 `enterRetryCount = res.enterRetried ? 1 : 0`。
    - 每条 notice 合计补键不超过 2 次，Enter 总数不超过 3 次；`clearLeftoverState` 仍会把计数归零。
    - §7.3 补键时 `sendKey` 抛错，仍走 `runDeliveryTask` 现有的 catch（记 unverified，退避 120 s），不建立 leftover。
  - **H 不会迟到记账**：`isDelivering` 挡住了这个成员的新投递，所以任务执行途中残留只可能被清除、不会被重新建立。E 的守卫和 E⑤ 的检查保证：已清除的残留不会再被补键，也不会再记账。
  - **design 同步**
    - §7.3 第 5 步的 unsubmitted 改成：「notice 仍在底部 → 现查 `program_status`：`working` 记为 confirmed；明确 `idle`/`done` 且查询期间没有新状态、退出、离开或停止，才立即补发一次 enter；其他情况不补。仍残留就进入 `leftover`，写 `delivery{state:"unsubmitted"}`。」
    - §7.4 第一条改成：「leftover 只在 500 ms 定时 tick 中处理，期间不敲文本。每次先现查状态（`working`/`idle`/`done` 才继续），再 capture：残留消失 → confirmed；仍残留且状态为 `idle`/`done`、累计补键少于 2 次 → 补一次回车；否则只观察。累计次数包含 §7.3 那一次（如果发生过）；`sendKey` 一旦发起（包括抛错）就计一次。brief 残留不随未读清空而取消；未读残留在积压清空时取消。」
  - **已否决的方案**
    - 用 tick 刷新的结果直接授权补键：那次查询可能早于残留建立。
    - 把现查结果写回 `rexStatus`：会和 refresh 的 epoch 逻辑交错；改成只在 tick 处理后也不再需要。
    - 残留期间只凭 `working` 就确认：审批之后的 `working` 和本条 notice 没有因果关系。
    - 预算耗尽后清除残留或重新发文本。
    - 取消 §7.3 的立即补键。
    - 新增事件、状态、持久化计数或节流字段。
- **已否决**：
  - 要求 `--out` 为空目录，或在其中写 owner/lock 标记——属于新协议；
  - 新增 `--work-dir` 选项——属于兼容选项；
  - 只改 `process.exit`——不足以保证 ACK 晚于输出；
  - 残留出现就按 1 次补键计数——没发出的键不能计数。

## 3. 接口、数据与异常契约
- **bench**
  - 任一阶段失败：先由 `finally` 清理 scratch，再让原始错误冒泡，进程非 0 退出。
  - SIGKILL 等中断可能遗留 `.tmp-test/b7-work-*`，该目录已被 gitignore，可以接受。
- **msg read**：写入、快照水位和异常契约见 §2 B1-2，验收见 §4 V2。
- **delivery 不变量（B1-3 修订版）**
  - 每条 notice 只发 1 次 `sendText`。`sendKey('enter')` 的次数等于 1 加 `enterRetryCount`，后者不超过 2。只有实际发起了 `sendKey` 才计数，抛错也算发起。
  - 成员处于 `isLeftover` 时，任何唤醒方式都不会调用 `sendText`。
  - 每一次可选补键（§7.3 和 §7.4）都必须基于一次「本次发起的 `program_status` 查询」，结果明确是 `idle` 或 `done`，并且查询前后 `retryEnterToken` 不变（§7.4 还要求 capture 前后不变）。`working` 只能在 §7.3 中用于确认；未知、空、失败、`needs_you` 都不算 ready。
  - 额外 Rex 调用的上限：每个 tick、每个 leftover 成员最多 1 次 `program_status` 和 1 次 capture；非 leftover 成员为 0；日志唤醒和 Rex 事件唤醒对 leftover 都是 0。
  - 解除残留的方式：未读残留在未读清空时清除；brief 残留只能经 F 确认或 `markMemberProcessGone` 清除。残留被清除之后才完成的任务，结果全部丢弃。
  - 异常处理：`getBlockStatusDetail` 不抛错，失败按「不 ready」处理。发键前 capture 抛错不计数，下一个 tick 重来。§7.4 的 `sendKey` 抛错计一次。§7.3 抛错仍按现有逻辑记 unverified 并进入退避。
  - 状态只保存在内存，重启后丢失；这是现有边界。

## 4. 验证命令与可证伪完成断言
通用约定：
- 禁止使用 `/tmp`；测试统一用 `TMPDIR=$PWD/.tmp-test`；
- 缺陷回归用例必须在旧实现因目标断言失败、在新实现通过，失败输出存到 `.tmp-test/follow-up/<项>-red.log`；保持既有行为的对照允许原本即通过；
- 预计超过 1 分钟、超过 2GB 内存或大量读取 `/data_0` 时，先读 `~/.config/agents/slot.md`，把 `slot audit` 与 `slot status` 的输出记到项目日志，再用 `slot` 执行。本轮预计不需要。

- **V1** `TMPDIR=$PWD/.tmp-test bun test test/follow-up-bench-safety.test.ts`：退出 0，覆盖成功和注入失败。
  - 各场景使用 `.tmp-test/` 下独立的一次性输出目录，不使用历史测量目录；均用子进程运行 `bun scripts/bench-b7.ts --out <测试 mkdtemp 目录> --events 300 --ticks 2`。
  - 运行前在 `--out` 预置非产物哨兵：`home/keep.txt`、`tick-home-pair/keep.txt`、`tick-home-quad/keep.txt`、`append-work-300.ndjson`、`notes.txt`。成功场景另在产物路径预置普通同名文件用于验证覆盖，不把这些文件当作不变哨兵。
  - 成功场景：退出 0；非产物哨兵逐字节不变；`--out` 的条目恰好是「原有条目 ∪ 五个产物」，预置的普通产物文件被覆盖。固定名 `events-50k.ndjson` 有 300 条事件，`b7-results.json` 的 `meta.totalEvents` 和 `measurements.file.lines` 都是 300，`meta.ticks` 是 2。两份前缀日志分别按主日志 `split('\n').slice(0, n).join('\n') + '\n'`（`n` 为 1000 或 10000）逐字节核对；300 条时仍保留原规则产生的尾部空行。
  - 注入失败场景：预先把 `--out/b7-results.json` 建成目录，内放 `inner.txt`。断言非 0 退出且诊断明确指向写入该产物失败；不能以任意异常或超时通过。该目录仍在，所有非产物哨兵（含 `inner.txt`）逐字节不变。
  - 成功与失败均从 `[b7] work=...` 取得本次 scratch 的绝对路径，核对它是仓库 `.tmp-test/` 下的 `b7-work-*` 目录，且子进程结束后该路径不存在。
  - 在改动前的脚本上，成功场景必须失败（现有逻辑会删掉 `home` 与 `tick-home-*`）。
- **V2** `TMPDIR=$PWD/.tmp-test bun test test/follow-up-msg-read-ack.test.ts test/cli.test.ts test/b2-cli-contract.test.ts` 退出 0，`bun run typecheck` 退出 0。改动前跑一次新文件的受控 writer 用例，必须失败，输出存到 `.tmp-test/follow-up/B1-2-red.log`。
  - **夹具**：用 `.tmp-test/` 下的一次性 mission，读者固定为 `planner`。依次追加：
    - 先追加给 `planner` 的收件 A，seq 较低；
    - 再追加 `human→executor` 的旁人消息 O，seq 比 A 高。

    测试替换 `process.stdout.write` 和 `console.log`，在 `finally` 里还原，并断言 `process.stdout.listenerCount('error')` 在等一个 `setImmediate` 后回到基线。
  - **延迟回调**（默认模式和 `--all` 各一组）：writer 先记下 cb，返回 `false`。
    - 回调前：`inbox_read` 条数不变。
    - 在回调前追加给 `planner` 的新消息 B，再调用 `cb()`。
    - 回调后：`main` 返回 0；`write` 恰好被调用 1 次；文本与按旧 `console.log` 顺序拼出的期望值逐字节相等（默认模式含 O 的摘要，`--all` 不含）。
    - 恰好新增 1 条 `inbox_read`，其 `up_to` 等于 A.seq，不等于 O.seq 或 B.seq；`projectInbox` 中 B 仍是未读。
  - **失败**（默认模式和 `--all` 各覆盖三种）：同步抛 `EPIPE`、`cb(EPIPE)`、回调前 `process.stdout.emit('error', EPIPE)`。断言：返回 1，stderr 匹配 `/stdout write failed/`，`inbox_read` 条数不变，A 仍未读。
  - **无收件和过滤**：以下情况都不新增 `inbox_read`，stdout 文本与现状一致：
    - 默认模式无未读但有摘要（输出 `No unread messages.` 加摘要）；
    - `--all` 无收件（输出 `No messages.`）；
    - `--since 1`、`--from human`（仍输出原 stderr 提醒）。
  - **真实闭管道**：用 `bun:ffi` 调 `libc.so.6` 的 `pipe(2)` 建管道，和 `src/core/events.ts` 里 `flock` 的做法相同。
    - 为什么这样做和 FIFO 一样可靠：两端一次建好，不会卡在阻塞的 `open`，文件系统上也不留节点。
    - 先 `close` 读端，再把已打开的写端 fd 作为子进程 `bun src/cli/main.ts msg read` 的 stdout，stderr 用 `pipe` 接住；父进程在 spawn 之后立即关闭自己手里的写端 fd。
    - 如果 FFI 不可用，改用 FIFO：先以 `O_RDONLY|O_NONBLOCK` 打开读端，在读端仍打开时打开写端，再关闭全部读端，然后传写端 fd。
  - **正对照与判定**：每轮先用一个等价的独立夹具，以 `stdout: 'pipe'` 跑一遍，要求退出 0、输出含 A 的 body、恰好新增一条 `up_to=A.seq` 的 `inbox_read`。
    - 正对照没通过，就报「夹具/构建失败」，不计入闭管道结论。
    - 闭管道的子进程只接受两种结果：退出 1 且 stderr 匹配 `/stdout write failed/`，或 `signalCode === 'SIGPIPE'`。无论哪种，`inbox_read` 都不能变，A 都必须仍是未读。
    - 退出 0、退出 2 或 3、其他信号都算失败，并且要分开报告。
  - **有界与重复**：每个子进程最多运行 10 秒，超时就 kill 并判失败（单独标为 timeout）。在 `finally` 里关闭全部 fd（忽略 `EBADF`），确认子进程已经被 `await exited` 回收。闭管道一共跑 3 轮，每轮用新夹具，3 轮都要通过。
  - **既有测试的改造**：`test/cli.test.ts`（mission commands 用例和 `withCliCapture`）以及 `test/b2-cli-contract.test.ts` 的 `runCli`，在截获 `console.log` 之外再截获 `process.stdout.write`：把收到的块按 `\n` 拆成行，并入原来的数组，异步调用 `cb()`。原有断言的语义不改。
  - **交回 Root**（不得自行扩接口、加依赖或改协议）：
    - 真实闭管道下写回调报成功，之后才出 EPIPE 或 ACK 已经写入；
    - 本节所列符号或语义与代码实况不符；
    - V2 连续两次失败。

  靶向用例名、改动前后的输出、typecheck 结果都记到 `.tmp-test/follow-up/`。通过后由 reviewer 单独复核 ACK 的时序和水位，再进入 B1-3。
- **V3（复核拦下的验收草案）** 全部使用 FakeRex + FakeClock，不真实 sleep，结果是确定性的：一次运行必须 0 失败，不设容错率。
  - **命令**
    - **V3-snap**（实施前）：`git status --porcelain > .tmp-test/follow-up/B1-3-before.status`，再执行 `sha256sum test/daemon.test.ts test/b4-delivery-semantics.test.ts test/b3-member-liveness.test.ts > .tmp-test/follow-up/B1-3-tests.sha256`。
    - **V3-red**：在改动前的代码上执行 `TMPDIR=$PWD/.tmp-test bun test test/follow-up-brief-leftover.test.ts`，输出写入 `.tmp-test/follow-up/B1-3-red.log`。要求退出码非 0，标为 red 的用例都因为目标断言而失败（不能是超时或夹具错误），对照用例全部通过。
    - **V3-green**：执行 `TMPDIR=$PWD/.tmp-test bun test test/follow-up-brief-leftover.test.ts test/daemon.test.ts test/b4-delivery-semantics.test.ts test/b3-member-liveness.test.ts`，要求退出码 0；再执行 `bun run typecheck`，要求退出码 0。
    - **V3-scope**：`sha256sum -c .tmp-test/follow-up/B1-3-tests.sha256` 退出码 0（既有测试一字不改）。相对 `B1-3-before.status` 的新增改动，只允许出现在 `src/daemon/daemon.ts`、`src/daemon/delivery.ts`、`docs/design.md`、`docs/follow-up-spec.md`、`test/follow-up-brief-leftover.test.ts`。`appendEvent` 不得出现新的 type 或 state。
  - **夹具**
    - 仿照 b4 的 harness 用 `startMission` 建 pair 夹具，planner 固定为 `working`，所有计数都只统计 executor block。
    - **状态脚本：** 包装 `fakeRex.callBlock` 的 `program_status`。包装器只改返回值、不发事件；用 `tracked.rexStatus = 'idle'` 模拟缓存里的旧值。
    - **§7.3 最终现查的识别：** 指本次投递首个 Enter 之后至少 `CONFIRM_WINDOW` 时刻、在 executor capture 之后发出的第一次 executor `program_status`。投递必须从 tick 发起，用例要断言这个钩子恰好命中一次。
    - **§7.4 探针的识别：** 在没有任务执行的前提下打开开关之后，`tracked.isDelivering && tracked.isLeftover` 为真时的第一次 executor `program_status`。
    - 日志唤醒一律直接调用 `(daemon as any).onEventsFileChanged()`。
  - **用例**（标 red 的必须先失败）
    - **S1 brief 残留，立即补键 1 次（red）：** brief 留在 composer，最终现查为 `idle`。
      - 空未读的 tick 之后 `isLeftover` 仍为真，`leftoverRequiresUnread` 为假。
      - 在 `idle` 下再补恰好 1 次，executor 的 Enter 总数为 3；接下来 5 s 的 tick 里 Enter 不再增加。
      - 这期间追加一条未读，`sendText` 仍然只有 1 次。
    - **S2 立即补键 0 次 + 日志唤醒（red）：** 最终现查返回 `needs_you`。
      - 结果为 unsubmitted，`enterRetryCount` 为 0，Enter 为 1。
      - 把缓存强制设为 `idle` 后调用日志唤醒：不增加 Enter、capture 或 executor 的 `program_status`。
      - tick 时 Rex 仍报 `needs_you`：不发键。
      - 改为 `idle` 后，之后的 tick 恰好补 2 次，Enter 总数为 3，然后不再补；`sendText` 只有 1 次。
    - **S3 `executeDelivery` 直接调用（按状态逐一验证）：** 最终现查返回 `needs_you`、`{records:[]}`、callBlock 抛错、`'error'` 时，结果都是 `{unsubmitted, false}`，Enter 为 1（red）；返回 `working` 时结果是 `{confirmed, false}`，Enter 为 1（red）；返回 `idle` 时结果是 `{unsubmitted, true}`，Enter 为 2（对照）。
    - **S4 §7.4 用现查推翻缓存（red）：** 刷新后缓存是 `idle`，但 §7.4 探针返回 `needs_you`、空或抛错，或者发键前的 capture 抛错。这些情况下都不发键，`enterRetryCount` 不变；下一个 tick 探针为 `idle` 时才补键。
    - **S5 §7.4 探针期间被打断（red）：** 探针挂起（deferred）期间，分别触发：
      - (a) `simulateProcessExit(closeBlock:false)`；
      - (b) 追加 `member_left`；
      - (c) `daemon.stop()`；
      - (d) `setBlockProgramStatus(idle)` 发出新事件。

      然后释放探针并让它返回 `idle`。这一轮任务不发键，计数不变。a、b、c 之后 5 s 内 `sendKey` 和 `sendText` 都为 0；d 只允许在下一个 tick 的新探针之后才发键。
    - **S6 §7.3 现查期间被打断（red）：** 最终现查挂起期间触发 a 或 b，然后让它返回 `idle`。Enter 保持 1，`isLeftover` 为假，之后不再记录 `unsubmitted` 或 `confirmed`；5 s 内不再发文本、不再发键。
    - **S7 额度耗尽后由人工解除（red）：** 接着 S1 的状态（计数为 2）继续。
      - 5 s 内 Enter 和 `sendText` 都为 0；executor 的 capture 不超过 tick 次数，planner 的 capture 为 0。
      - Rex 报 `working` 但残留仍在：仍然是 leftover。
      - 模拟人提交：capture 变为 `'> '`，状态 `working`。下一个 tick 记录 `confirmed`，`isLeftover` 变为假，没有新增 Enter。
      - 再改回 `idle` 并追加一条未读：2 个 tick 内发出 `sendText`，内容匹配 `/new messages - run: crew msg read/`；brief 文本始终只有 1 次；新 Enter 只出现在这次新 `sendText` 之后。
      - 变体：残留在 `idle` 下消失，同样会确认。
    - **S8 任务途中被清除（red）：** 未读残留在 §7.4 补键发出之后，追加 `inbox_read`（`up_to` 为当前最大未读 seq），由 tick 清除残留。
      - 之后 retry 窗口里报 `working`：不记录 `confirmed`。
      - 变体：残留保持到窗口结束：`enterRetryCount` 保持 0。
      - 两种情况下 5 s 内都不再有 Enter。
    - **S9 `sendKey` 抛错计一次（对照）：** 计数为 1 时，§7.4 的 `sendKey` 抛错。之后计数为 2，后续只观察、不再发键。
    - **S10 未读被读空（对照）：** 未读残留在没有任务执行时被 `msg read` 清空，残留解除，不再补键；新的未读在 ready 后立即提醒。
- **B1 收口**：V1、V2、V3 各自通过独立复核后，把 16 个既有基线改动、全部获准且已复核的 B1 增量、本文 spec 和新增 V1–V3 测试纳入同一待验树（包括尚未跟踪的文件，普通 `git diff` 不足以证明树完整）。不在当前工作区额外跑全量测试。
- **B1 最终门禁**：只在上述待验树的独立检出中，依次各跑一次 `bun run test`、`bun run build`、`dist/crew --help`，三条都须退出 0；测试使用该检出的 `TMPDIR=$PWD/.tmp-test`。记录门禁前后待验快照及当前分支的 SHA/tree，核对测试的是同一待验树且当前分支未变。不向当前分支提交、不推送；不等待 B2。

## 5. 实施步骤（按依赖）
每项先提交实施 plan 供独立复核，plan 通过才放行该项实现；该项靶向验证通过后再做单项独立复核，复核通过才进入下一项。

- [x] 步骤 1：记录基线（`git status`、`git diff` 存入 `.tmp-test/follow-up/`），并核对 §2 引用的符号仍存在。验证：§4 通用约定。角色：scout
- [x] 步骤 2：B1-1 plan 通过后，先写 V1 并确认失败，再改脚本，同步脚本头注释和 design §13 的方法说明。V1 通过后独立复核删除边界和产物兼容性。角色：worker、reviewer
- [x] 步骤 3：B1-2 plan 独立复核通过才实施。修订后的 V2 通过后独立复核 ACK 顺序与水位。角色：worker、reviewer
- [ ] 步骤 4：B1-3 plan 独立复核通过才实施。修订后的 V3 通过后独立复核投递状态机。角色：worker、reviewer
- [ ] 步骤 5：B1 收口，准备完整待验树。验证：§4 B1 收口。角色：worker
- [ ] 步骤 6：在独立检出中跑一次 B1 最终门禁。验证：§4 B1 最终门禁。角色：worker

## 6. 第二批简表（仅为后续建议，另获批准后另排）
| 项 | 内容 | 验收要点 |
|---|---|---|
| B2-A | `CliRexAdapter.subscribeEvents`：每个子进程独立的 `TextDecoder` 与半行缓冲；`close` 也会触发重连；保留现有退避 | 中文分片解析正确；旧连接残留半行被丢弃；error→close 只重连 1 次；退避 1s→30s 封顶不变 |
| B2-B | TUI 在 append 前重读最新事件（已答 qid、已离开的收件人拒绝写入）；写失败时保留草稿 | 「CLI 先答、TUI 后按 Enter」不会写出第二条 answer；写失败时草稿还在 |
| B2-B' | Ink 出错时单独做终端清理 | render 抛错或 exit reject 时恢复屏幕和鼠标，移除信号监听，返回 1 |
| B2-C | 按 `created_at` 选最新 mission；快速入口检查已有候选时 Rex 探针失败不自动新建（`--new` 保留）；`CREW_HOME` 在调用端解析一次为绝对路径；启动失败只清理本次创建的目录 | 探针失败时退出 3 且不新建；子进程 env 中的 `CREW_HOME` 为绝对路径；已有目录及其哨兵不被删 |
| B2-D | 其余小缺陷按审计清单逐项修 | 每项一个先失败后通过的测试 |

## 7. 重新规划触发（任一出现即停工交回 Root）
- 修复需要新的协议、schema、锁、文件发布或目录所有权机制，或需要新增兼容选项；
- 事实与 spec 不符：符号或语义不一致；Bun 对闭管道的写入回调报成功，且没有错误也没有信号；spawn 失败的事件序列无法覆盖；小规模事件下 bench 跑不通；
- 同一成果连续两次独立审查不通过，或同一验证连续失败两次；
- 待用户决定的事项（`rex_session_id` fail closed）得到答复：单独补一节 spec，不并入进行中的批次。
