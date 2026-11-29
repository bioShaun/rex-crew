# rex-crew

`rex-crew` 是一个基于 [Rex](https://github.com/yicheng47/rex) 的多 agent 协作控制台：用一条命令拉起一组 agent，让它们通过程序化消息总线协作；人可以在 TUI 中查看消息流、回答问题、观察成员状态，并跳转到任意成员终端。

`rex-crew` is a Rex-based multi-agent collaboration console. It starts a team of agents with one command, coordinates them through a programmatic message bus, and gives the human operator a TUI for the message feed, questions, member status, and terminal focus jumping.

![crew mission architecture / crew 任务架构](docs/assets/crew-architecture.svg)

---

## 中文

### 这是什么

crew 把一次协作运行称为一个 **mission**。每个 mission 包含：

- 一个 Rex session；
- 一个 mission 目录，其中 `events.ndjson` 是唯一事实来源；
- 一个 `crewd` 投递守护进程；
- N 个成员 agent，每个成员占一个 Rex block；
- 一个 console TUI，让人观察并参与协作。

默认团队模板是 `pair`：`planner` 负责规划、拆解和独立验收，`executor` 按工单实施并回报。角色、runtime、参数和团队约定都可以通过 TOML/Markdown 配置覆盖。

### 核心能力

- 一条命令创建 mission，并自动拉起 console、daemon 和成员窗口；
- 成员之间用 `crew msg post` / `crew msg read` 通信，不依赖复制粘贴；
- daemon 观察事件日志和 Rex `program_status`，只在成员空闲时自动投递通知；
- 支持 `crew ask` / `crew answer`，让成员把决策问题交给人类；
- console 退出不会停止 mission；`crewd` 和成员仍会继续运行；
- `crew mission stop <id>` 统一清理 mission 对应的 Rex session；
- 编译后的单文件二进制可在干净 PATH 下自举，不要求宿主 PATH 中已有 `crew`。

### 运行要求

- Linux；
- 可用的 Rex server 与 `rex` CLI；
- 至少一个 agent runtime，例如 `pi`、`devin` 或 `claude`；
- 构建和开发需要 Bun 1.4+；
- runtime 的 API key、登录态和权限参数由用户环境或配置负责，crew 不托管密钥。

### 安装

```bash
git clone git@github.com:bioShaun/rex-crew.git
cd rex-crew
bun install
bun run build

# 安装到用户 PATH；也可以改成 symlink 或其他分发方式
mkdir -p ~/.local/bin
install -m 0755 dist/crew ~/.local/bin/crew
```

编译二进制会把 `dirname(process.execPath)` 前置到 console、daemon 和成员进程的 PATH 中，因此成员窗口里可以直接运行 `crew`。

### 快速开始

检查默认 `pair` crew：

```bash
crew crew check pair
```

最简单的方式是在目标工作区直接运行：

```bash
crew
```

这会为当前工作区创建或复用 active mission，并聚焦 console。没有显式 goal 时，mission 会以“人在 console 中发送的第一条任务消息”为准。

也可以显式创建 mission：

```bash
crew mission start \
  --crew pair \
  --title "示例任务" \
  --goal "请规划并实现一个小改动"
```

默认 `pair` mission 通常有四个 Rex window：`console`、`crewd`、`planner`、`executor`。其中 `crewd` 窗口通常没有输出，这是正常的；不要手动关闭它，否则自动投递会停止。

### 常用命令

```bash
crew mission ls                  # 列出本地 mission
crew mission show <id>           # 查看 mission 状态与警告
crew tui <id>                    # 重新打开 console
crew mission attach <id>         # focus 已有 console block
crew mission stop <id>           # 停止并清理 mission session

crew msg post --to planner "请继续"   # mission 内成员使用；mission 外通常需 --mission <id>
crew msg read                    # 成员读取并确认未读消息
crew ask "选择哪个方案？" --choice A --choice B
crew answer <qid> <n> --note "补充说明"

crew roster                      # 查看成员花名册
crew crew ls|show|check          # 查看或校验 crew 模板
crew role ls|show                # 查看 role 配置
```

退出码约定：`0` 成功，`1` 被拒绝或运行错误，`2` 用法或引用错误，`3` Rex server 不可达。

### 配置

配置按名称覆盖，查找顺序为：

1. 内置 `defaults/`；
2. `~/.config/crew/`；
3. 当前工作区 `<cwd>/.crew/config/`。

常见配置文件：

```text
~/.config/crew/runtimes.toml
~/.config/crew/roles/planner.toml
~/.config/crew/roles/planner.md
~/.config/crew/crews/pair.toml
~/.config/crew/crews/pair.md
```

示例：为 executor 指定 runtime 参数时，把参数显式写进 role 或 slot 的 `args`。crew 不会自动添加权限放宽参数；是否使用 bypass/dangerous 模式完全由用户配置决定。

### 开发与验证

```bash
bun install
bun run test     # 先运行 tsc --noEmit，再运行测试
bun run build    # 生成 dist/crew 单文件二进制
```

测试和临时文件统一放在项目 `.tmp-test/`，不要写入系统 `/tmp`。核心测试使用 `FakeRexAdapter`，不需要真实 Rex server；真机冒烟会单独创建并清理专用 session。

### 代码结构

```text
src/core/      事件日志、收件箱投影、定址、配置、mission 元数据
src/rex/       Rex 适配层、CLI 实现、FakeRex 测试实现
src/daemon/    投递路由、ready 判定、投递状态与成员存活 reconcile
src/tui/       Ink console：Feed、Roles、Composer、鼠标与键盘交互
src/cli/       crew CLI 入口与子命令分发
defaults/      内置 roles、crews 与 runtimes 配置
test/          bun test 测试
docs/          设计文档、审计决策与后续规范
```

### 当前边界

- 仅支持 Linux；跨进程文件锁直接依赖 libc `flock(2)`；
- crew 不自己实现 PTY 或终端渲染，这些能力由 Rex 提供；
- 当前只面向本机 Rex server，不处理远程/多机编排；
- 自动投递依赖 Rex 可观测的 `program_status`；不同 runtime 的状态上报能力可能不同；
- crew 不托管 runtime 的 API key、登录态或权限策略。

更详细的设计、已核实事实和审计决策见：

- [`docs/design.md`](docs/design.md)
- [`docs/review-decisions.md`](docs/review-decisions.md)

---

## English

### What it is

crew calls one collaborative run a **mission**. Each mission consists of:

- one Rex session;
- one mission directory, where `events.ndjson` is the single source of truth;
- one `crewd` delivery daemon;
- N member agents, each running in its own Rex block;
- one console TUI through which the human observes and participates.

The default crew template is `pair`: `planner` plans, decomposes, and independently reviews the work, while `executor` implements scoped work items and reports back. Roles, runtimes, arguments, and team conventions can be overridden through TOML/Markdown configuration.

### Key features

- Start a mission with one command, including console, daemon, and member windows;
- Members communicate through `crew msg post` / `crew msg read` instead of copy-paste;
- The daemon watches the event log and Rex `program_status`, and only delivers notices when a member is ready;
- `crew ask` / `crew answer` let members escalate decisions to the human;
- Closing the console does not stop the mission; `crewd` and members keep running;
- `crew mission stop <id>` cleans up the mission's Rex session;
- The compiled single-file binary can bootstrap itself in a clean PATH and does not require a pre-existing `crew` executable in the host PATH.

### Requirements

- Linux;
- A working Rex server and `rex` CLI;
- At least one agent runtime, such as `pi`, `devin`, or `claude`;
- Bun 1.4+ for building and development;
- Runtime API keys, login state, and permission flags are owned by the user environment or configuration; crew does not manage secrets.

### Installation

```bash
git clone git@github.com:bioShaun/rex-crew.git
cd rex-crew
bun install
bun run build

# Install into the user PATH; a symlink or another distribution method also works
mkdir -p ~/.local/bin
install -m 0755 dist/crew ~/.local/bin/crew
```

The compiled binary prepends `dirname(process.execPath)` to the PATH of the console, daemon, and member processes, so member windows can invoke `crew` directly.

### Quick start

Check the default `pair` crew:

```bash
crew crew check pair
```

The simplest entry point is to run this in the target workspace:

```bash
crew
```

This creates or reuses an active mission for the current workspace and focuses its console. If no explicit goal is provided, the mission treats the first task message sent by the human in the console as the goal.

You can also create a mission explicitly:

```bash
crew mission start \
  --crew pair \
  --title "Example task" \
  --goal "Plan and implement a small change"
```

A default `pair` mission normally has four Rex windows: `console`, `crewd`, `planner`, and `executor`. The `crewd` window is normally blank; do not close it manually, or automatic delivery will stop.

### Common commands

```bash
crew mission ls                  # List local missions
crew mission show <id>           # Show mission status and warnings
crew tui <id>                    # Reopen the console
crew mission attach <id>         # Focus the existing console block
crew mission stop <id>           # Stop and clean up the mission session

crew msg post --to planner "Please continue"   # Inside a mission; outside usually needs --mission <id>
crew msg read                    # Read and acknowledge unread member messages
crew ask "Which option?" --choice A --choice B
crew answer <qid> <n> --note "Additional context"

crew roster                      # Show the mission roster
crew crew ls|show|check          # Inspect or validate crew templates
crew role ls|show                # Inspect role configuration
```

Exit codes: `0` success, `1` rejected or runtime error, `2` usage or reference error, `3` Rex server unreachable.

### Configuration

Configuration is resolved in this order, with later entries overriding earlier ones by name:

1. Built-in `defaults/`;
2. `~/.config/crew/`;
3. Workspace-local `<cwd>/.crew/config/`.

Common configuration files:

```text
~/.config/crew/runtimes.toml
~/.config/crew/roles/planner.toml
~/.config/crew/roles/planner.md
~/.config/crew/crews/pair.toml
~/.config/crew/crews/pair.md
```

To customize executor runtime arguments, write them explicitly into the role or slot `args`. crew never adds permission-relaxing flags automatically; bypass or dangerous modes are entirely user-controlled configuration choices.

### Development and verification

```bash
bun install
bun run test     # Runs tsc --noEmit first, then the test suite
bun run build    # Builds the single-file binary at dist/crew
```

Tests and temporary files belong in the project-local `.tmp-test/` directory, not in the system `/tmp`. Core tests run against `FakeRexAdapter` and do not require a real Rex server; real-machine smoke tests create and clean up dedicated sessions separately.

### Repository structure

```text
src/core/      Event log, inbox projection, addressing, configuration, mission metadata
src/rex/       Rex adapter, CLI implementation, FakeRex test implementation
src/daemon/    Delivery routing, readiness, delivery state, member-liveness reconciliation
src/tui/       Ink console: Feed, Roles, Composer, mouse and keyboard interaction
src/cli/       crew CLI entry point and subcommand dispatch
defaults/      Built-in roles, crews, and runtime configuration
test/          bun test suites
docs/          Design document, audit decisions, and follow-up specifications
```

### Current boundaries

- Linux only; cross-process file locking directly uses libc `flock(2)`;
- crew does not implement PTYs or terminal rendering itself; Rex provides those capabilities;
- The current scope is a local Rex server, not remote or multi-machine orchestration;
- Automatic delivery depends on observable Rex `program_status`; reporting capabilities vary by runtime;
- crew does not manage runtime API keys, login state, or permission policy.

For detailed design decisions, verified Rex behavior, and audit outcomes, see:

- [`docs/design.md`](docs/design.md)
- [`docs/review-decisions.md`](docs/review-decisions.md)
