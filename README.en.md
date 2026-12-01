# rex-crew

[简体中文](README.md) | [English](README.en.md)

`rex-crew` is a [Rex](https://github.com/yicheng47/rex)-based multi-agent collaboration console. It starts a team of agents with one command, coordinates them through a programmatic message bus, and gives the human operator a TUI for the message feed, questions, member status, and terminal focus jumping.

![crew mission architecture](docs/assets/crew-architecture.svg)

## What it is

crew calls one collaborative run a **mission**. Each mission consists of:

- one Rex session;
- one mission directory, where `events.ndjson` is the single source of truth;
- one `crewd` delivery daemon;
- N member agents, each running in its own Rex block;
- one console TUI through which the human observes and participates.

The default crew template is `pair`: `planner` plans, decomposes, and independently reviews the work, while `executor` implements scoped work items and reports back. Roles, runtimes, arguments, and team conventions can be overridden through TOML/Markdown configuration.

## Key features

- Start a mission with one command, including console, daemon, and member windows;
- Members communicate through `crew msg post` / `crew msg read` instead of copy-paste;
- The daemon watches the event log and Rex `program_status`, and only delivers notices when a member is ready;
- `crew ask` / `crew answer` let members escalate decisions to the human;
- Closing the console does not stop the mission; `crewd` and members keep running;
- `crew stop <id>` cleans up the mission's Rex session;
- The compiled single-file binary can bootstrap itself in a clean PATH and does not require a pre-existing `crew` executable in the host PATH.

## Requirements

- Linux;
- A working Rex server and `rex` CLI;
- At least one agent runtime, such as `pi`, `devin`, or `claude`;
- Bun 1.4+ for building and development;
- Runtime API keys, login state, and permission flags are owned by the user environment or configuration; crew does not manage secrets.

## Installation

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

## Quick start

Run this in the target workspace:

```bash
crew
```

This creates or reuses an active mission for the current workspace and focuses its console. The first start validates the crew configuration automatically. If no explicit goal is provided, the mission treats the first task message sent by the human in the console as the goal.

To provide a title and goal at startup:

```bash
crew --title "Example task" --goal "Plan and implement a small change"
```

A default `pair` mission normally has four Rex windows: `console`, `crewd`, `planner`, and `executor`. The `crewd` window is normally blank; do not close it manually, or automatic delivery will stop.

## Common commands

For the human operator:

```bash
crew ls                          # List local history and all active missions
crew show <id>                   # Show mission status and warnings
crew feed <id> --follow          # Follow the event feed
crew attach <id>                 # Focus the existing console block
crew tui <id>                    # Reopen the TUI after the console has exited
crew stop <id>                   # Stop and clean up the mission session
```

For mission members/agents:

```bash
crew msg post --to planner "Please continue"   # Outside a mission usually needs --mission <id>
crew msg read                    # Read and acknowledge unread messages
crew ask "Which option?" --choice A --choice B
crew answer <qid> <n> --note "Additional context"
crew brief                       # Show role, conventions, roster, and goal
crew roster                      # Show the mission roster
```

Configuration checks:

```bash
crew check pair                  # Validate a crew; mission startup also validates it automatically
crew templates                   # List crew templates
crew template pair               # Show the pair template
crew role ls|show                # Inspect role configuration
```

The CLI exposes only the simple command forms above; the old `crew mission ...` and `crew crew ...` command groups have been removed.

Exit codes: `0` success, `1` rejected or runtime error, `2` usage or reference error, `3` Rex server unreachable.

## Configuration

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

## Development and verification

```bash
bun install
bun run test     # Runs tsc --noEmit first, then the test suite
bun run build    # Builds the single-file binary at dist/crew
```

Tests and temporary files belong in the project-local `.tmp-test/` directory, not in the system `/tmp`. Core tests run against `FakeRexAdapter` and do not require a real Rex server; real-machine smoke tests create and clean up dedicated sessions separately.

## Repository structure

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

## Current boundaries

- Linux only; cross-process file locking directly uses libc `flock(2)`;
- crew does not implement PTYs or terminal rendering itself; Rex provides those capabilities;
- The current scope is a local Rex server, not remote or multi-machine orchestration;
- Automatic delivery depends on observable Rex `program_status`; reporting capabilities vary by runtime;
- crew does not manage runtime API keys, login state, or permission policy.

For detailed design decisions, verified Rex behavior, and audit outcomes, see:

- [`docs/design.md`](docs/design.md)
- [`docs/review-decisions.md`](docs/review-decisions.md)
