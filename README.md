# rex-crew

[简体中文](README.md) | [English](README.en.md)

`rex-crew` 是一个基于 [Rex](https://github.com/yicheng47/rex) 的多 agent 协作控制台：用一条命令拉起一组 agent，让它们通过程序化消息总线协作；人可以在 TUI 中查看消息流、回答问题、观察成员状态，并跳转到任意成员终端。

![crew 任务架构](docs/assets/crew-architecture.svg)

## 这是什么

crew 把一次协作运行称为一个 **mission**。每个 mission 包含：

- 一个 Rex session；
- 一个 mission 目录，其中 `events.ndjson` 是唯一事实来源；
- 一个 `crewd` 投递守护进程；
- N 个成员 agent，每个成员占一个 Rex block；
- 一个 console TUI，让人观察并参与协作。

默认团队模板是 `pair`：`planner` 负责规划、拆解和独立验收，`executor` 按工单实施并回报。角色、runtime、参数和团队约定都可以通过 TOML/Markdown 配置覆盖。

## 核心能力

- 一条命令创建 mission，并自动拉起 console、daemon 和成员窗口；
- 成员之间用 `crew msg post` / `crew msg read` 通信，不依赖复制粘贴；
- daemon 观察事件日志和 Rex `program_status`，只在成员空闲时自动投递通知；
- 支持 `crew ask` / `crew answer`，让成员把决策问题交给人类；
- console 退出不会停止 mission；`crewd` 和成员仍会继续运行；
- `crew stop <id>` 统一清理 mission 对应的 Rex session；
- 编译后的单文件二进制可在干净 PATH 下自举，不要求宿主 PATH 中已有 `crew`。

## 运行要求

- Linux；
- 可用的 Rex server 与 `rex` CLI；
- 至少一个 agent runtime，例如 `pi`、`devin` 或 `claude`；
- 构建和开发需要 Bun 1.4+；
- runtime 的 API key、登录态和权限参数由用户环境或配置负责，crew 不托管密钥。

## 安装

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

## 快速开始

在目标工作区直接运行：

```bash
crew
```

这会为当前工作区创建或复用 active mission，并聚焦 console。首次启动会自动校验 crew 配置；没有显式 goal 时，mission 会以“人在 console 中发送的第一条任务消息”为准。

如果要在启动时写入标题和 goal：

```bash
crew --title "示例任务" --goal "请规划并实现一个小改动"
```

默认 `pair` mission 通常有四个 Rex window：`console`、`crewd`、`planner`、`executor`。其中 `crewd` 窗口通常没有输出，这是正常的；不要手动关闭它，否则自动投递会停止。

## 常用命令

人常用：

```bash
crew ls                          # 列出本地历史和所有 active mission
crew show <id>                   # 查看 mission 状态与警告
crew feed <id> --follow          # 跟随事件流
crew attach <id>                 # focus 已有 console block
crew tui <id>                    # console 已退出时重新打开 TUI
crew stop <id>                   # 停止并清理 mission session
```

成员/agent 命令：

```bash
crew msg post --to planner "请继续"   # mission 外通常需 --mission <id>
crew msg read                    # 读取并确认未读消息
crew ask "选择哪个方案？" --choice A --choice B
crew answer <qid> <n> --note "补充说明"
crew brief                       # 查看角色、约定、花名册与目标
crew roster                      # 查看成员花名册
```

配置检查：

```bash
crew check pair                  # 校验 crew；启动 mission 时也会自动校验
crew templates                   # 列出 crew 模板
crew template pair               # 查看 pair 模板
crew role ls|show                # 查看 role 配置
```

CLI 只提供上述简单命令形式；旧的 `crew mission ...` 与 `crew crew ...` 命令组已移除。

退出码约定：`0` 成功，`1` 被拒绝或运行错误，`2` 用法或引用错误，`3` Rex server 不可达。

## 配置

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

## 开发与验证

```bash
bun install
bun run test     # 先运行 tsc --noEmit，再运行测试
bun run build    # 生成 dist/crew 单文件二进制
```

测试和临时文件统一放在项目 `.tmp-test/`，不要写入系统 `/tmp`。核心测试使用 `FakeRexAdapter`，不需要真实 Rex server；真机冒烟会单独创建并清理专用 session。

## 代码结构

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

## 当前边界

- 仅支持 Linux；跨进程文件锁直接依赖 libc `flock(2)`；
- crew 不自己实现 PTY 或终端渲染，这些能力由 Rex 提供；
- 当前只面向本机 Rex server，不处理远程/多机编排；
- 自动投递依赖 Rex 可观测的 `program_status`；不同 runtime 的状态上报能力可能不同；
- crew 不托管 runtime 的 API key、登录态或权限策略。

更详细的设计、已核实事实和审计决策见：

- [`docs/design.md`](docs/design.md)
- [`docs/review-decisions.md`](docs/review-decisions.md)
