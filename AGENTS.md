# crew 开发与测试约定 (AGENTS.md)

本项目是基于 Rex 的多 agent 协作控制台。里程碑 M1–M5 已全部交付：M1 核心库与成员侧命令、M2 Rex 适配层与 mission 生命周期、M3 daemon 状态与自动化消息投递、M4 console 控制台（Ink TUI：Feed、Roles、Composer、键盘交互与实时日志/Rex 事件对接）、M5 CLI 完善与打包。当前处于 review 后的清理批次阶段（B1–B8，见 `docs/review-decisions.md`）。

## 1. 关键命令

- **运行测试**（`test` script 已先跑 `tsc --noEmit` 类型检查，再执行测试）：
  ```bash
  bun run test
  # 仅跑测试（跳过 typecheck）：
  TMPDIR=$PWD/.tmp-test bun test
  ```
- **类型检查**：
  ```bash
  bun run typecheck
  ```
- **CLI 入口**：
  ```bash
  ./src/cli/main.ts --help
  ```

## 2. 核心约定与安全规则

1. **临时与测试文件目录**：
   - **禁止**向系统的 `/tmp`（tmpfs）写入任何临时文件或测试产物。
   - 所有测试临时文件统一置于项目根目录下的 `.tmp-test/`。
   - 执行测试时必须确保环境变量 `TMPDIR=$PWD/.tmp-test`（已配置进 `package.json` 的 `test` script）。

2. **跨进程文件锁 (flock)**：
   - Bun 原生不提供 `fs.flock` API，因此核心库 `src/core/events.ts` 使用 `bun:ffi` 加载 `libc.so.6` 的 `flock(2)` 系统调用。
   - `events.ndjson` 在写入每条事件前均获取 `LOCK_EX` 排他锁，并在写完后立即 `LOCK_UN` 解锁并关闭文件描述符。
   - `daemon.lock` 使用非阻塞 `LOCK_EX | LOCK_NB` 保证单实例运行，避免同一个 mission 被多个 daemon 并发接管。
   - 支持并发多进程安全追加，并自带残缺尾行（incomplete trailing line）修复能力（截断至最后一个换行符）。

3. **时钟与时序测试 (Clock 抽象)**：
   - 所有时序逻辑（SUBMIT_DELAY 300ms、CONFIRM_WINDOW 1500ms、starting 宽限、轮询间隔等）统一注入 `Clock` 接口。
   - 单元测试使用 `FakeClock` 脚本化快进推进时间，测试严禁真实 sleep。

4. **Rex 适配层与 FakeRex**：
   - 单元测试运行在 `FakeRexAdapter`（`src/rex/fake.ts`）上，保证测试快速且完全脱敏脱耦。
   - 真机交互通过 `CliRexAdapter`（`src/rex/cli.ts`）调用 `rex` 命令行。
   - `rex` 没有原生 `--env` 参数，采用 Unix 标准 `rex run ... -- env KEY=VAL ... <cmd>` 注入环境变量。
   - 支持 `subscribeEvents` 长流式订阅会话事件并在断线时自动重连。

5. **配置查找顺序**：
   - 内置 `defaults/` -> `~/.config/crew/` -> `<cwd>/.crew/config/`，后者按名称覆盖前者。

6. **退出码规范 (§10)**：
   - `0`：成功
   - `1`：被拒绝或运行错误
   - `2`：用法或引用错误（如未知 handle、参数错误）
   - `3`：Rex server 不可达
