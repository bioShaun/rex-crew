# crew 实现执行手册

> **历史文档**：本手册是 M1–M5 分派开发期的执行记录，里程碑已全部交付，本文不再更新，仅作历史参考。当前开发与测试约定见仓库根 `AGENTS.md`，行为契约见 `docs/design.md`。

给负责安排 worker 的人（下称 Planner）用。契约是 `docs/design.md`，本手册只规定**怎么分派、怎么验收**，不重复设计内容。

## 0. 当前状态

- 仓库 `/project/glx/agent/crew-pair-cli`，`main` 分支。基线提交 `331f77c` 包含设计文档和原型；第二个提交加入本手册和默认启动命令。
- 已定：默认 crew `pair` = planner `pi --model tcuni/gpt-6.1-terra` + executor `devin --permission-mode dangerous --model swe-2`；数据根默认 `<cwd>/.crew/`。
- 提交身份沿用 tc-skills 仓库：`git -c user.name=tcuni-claw -c user.email=tcuni-claw@localhost commit ...`，提交信息用 `type(scope): 中文描述`。不改 git config。

## 1. 分派节奏

1. **一个里程碑一个 worker**，按 M1→M5 顺序串行，前一个验收通过并提交检查点后才派下一个。同一时间这个仓库只有一个写入者。
2. 每次派单 = §2 通用要求 + §3 对应里程碑的工单，整段贴给 worker（worker 看不到你和我的对话）。
3. worker 交回报告后，按 §4 验收；不通过时只针对失败项派返工，不扩大范围。
4. 验收通过：`git add -A && git commit`（检查点），并把 worker 报告里的"偏离与疑问"处理掉——改设计文档或记成后续项。spike 结论回写 `design.md` §13。

## 2. 通用要求（每张工单都贴）

```text
你是实现者。仓库 /project/glx/agent/crew-pair-cli，契约是 docs/design.md（先完整读，§12 是你的验收标准）。
设计文档与实现冲突或有缺口时：选最小且符合文档精神的做法，并在报告"偏离与疑问"里逐条列出；不要扩大范围。
不提交、不推送 git，不改 git config。

本机规则：
- 禁止把任何临时/测试文件写到 /tmp（tmpfs）。测试一律用仓库下 .tmp-test/，运行测试时 TMPDIR=$PWD/.tmp-test（写进 package.json 的 test script）。
- 单轮并行工具调用不超过 4 个。
- 预计超过 1 分钟或超过 2G 内存的命令，先读 ~/.config/agents/slot.md，用 slot <io|cpu|gpu|nf> -- <cmd> 提交。
- 新依赖精确锁版本，发布时间 ≥7 天；仓库根 bunfig.toml 保持 [install] minimumReleaseAge = 604800。

测试先行（硬性）：
1. 先只写测试并运行，失败输出存到 .tmp-test/<里程碑>-red.txt。失败原因必须是缺少被测行为（可以先建只抛 not implemented 的桩），不能是语法或导入错误。
2. 再实现，全部通过的输出存到 .tmp-test/<里程碑>-green.txt。
缺少有效红灯输出不予验收。

报告（最终回复，中文）：
1. 改动文件清单。
2. 验收映射：design.md §12 本里程碑每条验收项 → 测试文件::测试名（或冒烟步骤）。
3. 红灯关键片段（说明为什么是"缺行为"）与绿灯汇总，附两个文件路径。
4. 冒烟命令与实际输出。
5. 偏离与疑问。
6. 未完成项与限制。
```

## 3. 各里程碑工单

### M1 核心库与成员命令

```text
任务：实现 design.md §12 M1（不碰 Rex）。
可写：package.json、bun.lock、bunfig.toml、tsconfig.json、src/core/**、src/cli/**、defaults/**、test/**、AGENTS.md（新建，写开发/测试命令与关键约定）、.gitignore（只追加）。
不做：src/rex、src/daemon、src/tui、mission start。测试需要的 mission 目录用 src/core/mission.ts 的内部函数直接创建。
要点：
- 不需要 ink/react。TOML 先核实 Bun 内置能力（Bun.TOML.parse / import .toml）。
- flock：先核实 Bun 下可靠的跨进程排他锁方案（如 bun:ffi 调 libc flock），报告写明理由；必须通过 2 进程×200 条并发追加测试。
- defaults/：roles/planner.{toml,md}、roles/executor.{toml,md}、crews/pair.{toml,md}、runtimes.toml（至少 pi、devin、claude），args 按 §4.2，提示词用附录 A/B。
- 入口 src/cli/main.ts，package.json 加 bin "crew"；退出码按 §10。
- 冒烟在 .tmp-test/smoke/ 下：post（human→planner、planner→executor、广播）、read（--all、--since 不确认）、ask/answer、brief、roster、crew check pair。
```

### M2 Rex 适配层与 mission 生命周期

```text
任务：实现 design.md §12 M2。
先做 spike（结论写进报告，供 Planner 回写 §13）：
- Q1：在自己新建的 Rex session 里分别启动 `pi --model tcuni/gpt-6.1-terra` 和 `devin --permission-mode dangerous --model swe-2`，空闲、发一条极短提示让它忙、再空闲，用 `rex events -s <session> --json` 和 `rex block call ... program_status` 记录两者上报的原始 JSON。pi 不上报时，给出 §8.1 第 2/3 级的替代方案建议。
- 核实 `rex new` 的 --window、`rex run` 的 --label/--focus=false/-c/--json 的实际输出格式，以及 env 注入方式。
可写：src/rex/**、src/core/mission.ts、src/cli/**、test/**、AGENTS.md。
Rex 安全边界：只创建、操作、kill 你自己创建的 session（标签以 crew- 或 crew-spike- 开头）；不得向任何其他 session/block 发送按键或文本，不得 kill 它们（用户正在用的 session 有"代码""探针设计""其他"）。结束后 kill 掉自己创建的所有 session。
真机冒烟的 cwd 用 /project/tmp/crew-smoke/<YYYYMMDD-HHMM>/（新建空目录；devin 是 dangerous 模式，绝不能在真实项目目录里跑），提示词只用极短任务。
报告附 rex session inspect --json 摘要与 events.ndjson 前 10 行。
```

### M3 daemon 投递

```text
任务：实现 design.md §12 M3（§7 全部规则）。
可写：src/daemon/**、src/rex/**（仅补适配接口）、src/core/**（仅补必要接口）、src/cli/**、test/**、AGENTS.md。
要点：
- 所有时序逻辑注入时钟，并在 FakeRex 上用脚本化的状态和屏幕测试，测试里不要真的 sleep 几十秒。
- 每个 readiness 和每种投递结果各至少一个测试，报告里逐一映射。
- 真机冒烟同 M2 的安全边界与 cwd 规则：human→planner→executor→planner 走完一轮，全程不手动碰成员 pane；记录 Q4（输入框行数、回车被吞情况）。
```

### M4 console

```text
任务：实现 design.md §12 M4，以当时一次性原型的布局和交互为准，但按 §11 的模块重新组织（src/tui/**）。（注：原型目录已完成使命并删除，见 design §9.4。）
依赖：ink@8.0.0、react@19.3.1、string-width@8.3.0（与原型一致）；组件测试库须满足 7 天规则。
可写：src/tui/**、src/cli/**、src/core/**（仅补读取接口）、test/**、package.json、bun.lock、AGENTS.md。
人工项（Rex.app 上的输入法候选框、Enter 跳转、24/50 行）由 Planner 或用户亲自做，worker 只需在报告里写好操作步骤。
```

### M5 收尾

```text
任务：实现 design.md §12 M5。
单二进制：`bun run build`（内部为 `bun build --compile` + `react-devtools-core` stub），产物放 dist/（已被 git 忽略）。
用编译产物在干净 PATH 下重跑 M3 真机冒烟（安全边界与 cwd 规则同 M2）。
```

## 4. 验收清单（Planner 亲自做，不以 worker 的报告为准）

每个里程碑都做：

1. **冻结状态**：`git status --short`、`git diff --stat`，对照工单的"可写"范围；动了 `docs/design.md` 或当时的原型目录即为越界。
2. **核对红灯**：打开 `.tmp-test/<里程碑>-red.txt`，确认失败原因是"缺行为"（断言不符、not implemented），而不是 SyntaxError、Cannot find module。缺这个文件就不验收。
3. **亲自重跑**：`bun test`（经 package.json 的 test script，确保 TMPDIR 已指向 `.tmp-test`）。结果必须与 green 文件一致。
4. **逐条对映射**：§12 的每条验收项都要有对应测试，并打开抽查 2–3 个，确认断言真的在测那条规则，不是空测试或只测了正常路径。
5. **抽查冒烟**：自己跑报告里的 1–2 条冒烟命令，看输出是否一致。
6. **检查 /tmp**：`ls -lt /tmp | head`，确认 worker 没有往 /tmp 写东西。
7. **Rex 现场（M2 起）**：`rex ls` 里没有遗留的 `crew-*` session，用户原有的 session 都还在。

各里程碑另外重点看：

| 里程碑 | 重点 |
|---|---|
| M1 | 并发测试确实起了两个**进程**（不是同进程里的两个 Promise）；`--since`/`--from` 读完后已读水位没变；广播不进自己的收件箱 |
| M2 | spike 里 pi、devin 的原始 JSON 在报告中；成员 pane 的环境变量真的注入了（在成员 pane 里 `crew roster` 能认出自己）；冒烟目录在 `/project/tmp/crew-smoke/` 下 |
| M3 | 测试用的是注入时钟而不是真实 sleep；"busy 时到达的消息在 idle 后**恰好一次**投递"的测试数了 send 次数；daemon 重启恢复的测试真的杀掉并重启了进程 |
| M4 | 你亲自在 Rex.app 上试三项：中文输入法候选框位置、Enter 跳到成员窗口、24 行和 50 行终端；结论回写 §13 Q2/Q3 |
| M5 | 编译产物在 `env -i PATH=/usr/bin:/bin` 之类的干净环境下能跑 |

## 5. 注意事项

- **devin 的 dangerous 模式**：任何真机冒烟都只在 `/project/tmp/crew-smoke/` 下的新目录里跑，提示词限定为极短任务。worker 在真实项目里拉起 pair 属于越界。
- **Rex 是共享资源**：worker 和你用的是同一个 Rex server，Rex.app 里会出现它创建的 session。约定标签前缀 `crew-`/`crew-spike-`，验收时清点。
- **Q1 决定 M3 的走向**：如果 pi 不上报 `program_status`，planner 的空闲判断只能靠"输出安静"兜底，投递会更慢、更容易判错。M2 的 spike 结论出来后先看一眼，必要时调整 M3 工单（例如先做 hook 方案，或者把默认 planner 换成会上报状态的 runtime）。
- **Bun 的坑**：flock 没有现成 API（M1 spike）；`bun build` 打包 ink 需要 stub `react-devtools-core`；Bun 的 `os.tmpdir()` 默认是 `/tmp`，必须靠 TMPDIR 覆盖。
- **不要让 worker 在原型上扩展**：原型的状态管理全在一个组件里，只适合演示；M4 要按 `src/tui/` 重新拆分。
- **设计文档的修改权在你**：worker 只能在报告里提偏离和疑问，由你决定改文档还是改实现，防止契约悄悄漂移。
- **上下文**：每个里程碑派一个新 worker，不要让同一个 worker 连做多个里程碑。返工可以复用同一个 worker。
