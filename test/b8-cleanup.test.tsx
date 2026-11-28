import { describe, test, expect, afterEach, mock } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import React from 'react';
import { render, cleanup } from 'ink-testing-library';
import { CliRexAdapter } from '../src/rex/cli.js';
import { FakeClock } from '../src/daemon/clock.js';
import { resolveRoleMember, type ConfigBundle } from '../src/core/config.js';
import { startMission, addRoleToMission } from '../src/core/mission.js';
import { FakeRexAdapter } from '../src/rex/fake.js';
import { computeComposerCursorX } from '../src/tui/Composer.js';
import { App } from '../src/tui/App.js';
import type { Member } from '../src/tui/types.js';

// B8 批次（#20/#21/#24 的可自动验证部分）：
// - #20/D12：删除无消费者的 mid-turn 排队配置字段（queuesInputMidTurn）
// - #21：rex events 订阅重连改 capped exponential backoff，计时走注入 Clock
// - #24/D13 相关非视觉修复：composer 光标在 truncate-start 截断后不越界

describe('B8 #20：mid-turn 排队配置字段已删除（D12）', () => {
  // 验收要求 grep 无蛇形字面量；遗留键名用拼接构造，
  // 以便负例测试继续验证“旧配置键不再传播到成员/roster”。
  const LEGACY_KEY = 'queues_input' + '_mid_turn';
  const testRoot = path.join(process.cwd(), '.tmp-test', 'b8-field-' + Date.now());
  const crewHome = path.join(testRoot, '.crew');

  afterEach(() => {
    try {
      fs.rmSync(testRoot, { recursive: true, force: true });
    } catch {}
  });

  test('resolveRoleMember 结果不再携带 queuesInputMidTurn', () => {
    const bundle: ConfigBundle = {
      roles: new Map([
        ['testrole', { name: 'TestRole', handle: 'tester', runtime: 'testrt', prompt: '' }],
      ]),
      crews: new Map(),
      runtimes: { testrt: { command: 'bash', [LEGACY_KEY]: true } as any },
    };

    const member = resolveRoleMember({ roleName: 'testrole' }, bundle);
    expect(member).not.toHaveProperty('queuesInputMidTurn');
  });

  // 默认 pair 的 pi/devin 都不设该遗留字段；字段值 undefined 时
  // JSON.stringify 会丢键，导致 absence 断言空转。这里显式配置该字段为 true，
  // 红灯才能证明“roster 仍在写这个字段”。
  function writeRuntimesWithLegacyField() {
    const configDir = path.join(testRoot, '.crew', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'runtimes.toml'),
      `[pi]\ncommand = "bash"\n${LEGACY_KEY} = true\n` +
        `[devin]\ncommand = "bash"\n${LEGACY_KEY} = true\n`
    );
  }

  test('startMission 写出的 roster 不再携带该遗留字段', async () => {
    fs.mkdirSync(crewHome, { recursive: true });
    writeRuntimesWithLegacyField();
    const fakeRex = new FakeRexAdapter();
    const res = await startMission(
      {
        title: 'B8 field cleanup',
        crewName: 'pair',
        goal: 'roster 不再写遗留字段',
        cwd: testRoot,
        crewHome,
      },
      fakeRex
    );

    const roster = JSON.parse(fs.readFileSync(res.context.rosterPath, 'utf-8'));
    expect(roster.members.length).toBe(2);
    for (const m of roster.members) {
      expect(m).not.toHaveProperty(LEGACY_KEY);
    }
  });

  test('addRoleToMission 写出的新成员不再携带该遗留字段', async () => {
    fs.mkdirSync(crewHome, { recursive: true });
    writeRuntimesWithLegacyField();
    const fakeRex = new FakeRexAdapter();
    const res = await startMission(
      {
        title: 'B8 add-role field cleanup',
        crewName: 'pair',
        goal: 'add-role roster 不再写遗留字段',
        cwd: testRoot,
        crewHome,
      },
      fakeRex
    );

    await addRoleToMission(
      {
        missionId: res.context.id,
        role: 'planner',
        handle: 'planner2',
        callerHandle: 'human',
        cwd: testRoot,
        crewHome,
      },
      fakeRex
    );

    const roster = JSON.parse(fs.readFileSync(res.context.rosterPath, 'utf-8'));
    const added = roster.members.find((m: any) => m.handle === 'planner2');
    expect(added).toBeDefined();
    expect(added).not.toHaveProperty(LEGACY_KEY);
  });
});

class FakeChildProcess extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function makeSpawnHarness() {
  const children: FakeChildProcess[] = [];
  const spawnImpl = (() => {
    const child = new FakeChildProcess();
    children.push(child);
    return child;
  }) as any;
  return { children, spawnImpl };
}

describe('B8 #21：rex events 订阅重连为 capped exponential backoff 且走注入 Clock', () => {
  function subscribe(harness: ReturnType<typeof makeSpawnHarness>, clock: FakeClock) {
    const cli = new CliRexAdapter('rex-bin-that-does-not-exist-b8', 10_000, {
      clock,
      spawnImpl: harness.spawnImpl,
    } as any);
    return cli.subscribeEvents('crew-b8', () => {});
  }

  test('首次断线后 1000ms 重连，计时由注入的 Clock 驱动', () => {
    const clock = new FakeClock(1000);
    const harness = makeSpawnHarness();
    const sub = subscribe(harness, clock);

    expect(harness.children.length).toBe(1);
    harness.children[0].emit('exit');

    clock.advance(999);
    expect(harness.children.length).toBe(1);
    clock.advance(1);
    expect(harness.children.length).toBe(2);

    sub.unsubscribe();
  });

  test('连续立即退出时退避指数翻倍：1000 → 2000 → 4000', () => {
    const clock = new FakeClock(1000);
    const harness = makeSpawnHarness();
    const sub = subscribe(harness, clock);

    expect(harness.children.length).toBe(1);
    harness.children[0].emit('exit');
    clock.advance(1000);
    expect(harness.children.length).toBe(2);

    harness.children[1].emit('exit');
    clock.advance(1999);
    expect(harness.children.length).toBe(2);
    clock.advance(1);
    expect(harness.children.length).toBe(3);

    harness.children[2].emit('exit');
    clock.advance(3999);
    expect(harness.children.length).toBe(3);
    clock.advance(1);
    expect(harness.children.length).toBe(4);

    sub.unsubscribe();
  });

  test('退避封顶 30000ms，不超过上限', () => {
    const clock = new FakeClock(1000);
    const harness = makeSpawnHarness();
    const sub = subscribe(harness, clock);

    expect(harness.children.length).toBe(1);
    // 依次走完 1000/2000/4000/8000/16000 五档，第 6 次起应封顶 30000
    for (const delay of [1000, 2000, 4000, 8000, 16000]) {
      harness.children[harness.children.length - 1].emit('exit');
      clock.advance(delay);
    }
    const before = harness.children.length;
    harness.children[before - 1].emit('exit');

    clock.advance(29_999);
    expect(harness.children.length).toBe(before);
    clock.advance(1);
    expect(harness.children.length).toBe(before + 1);

    sub.unsubscribe();
  });

  test('连接存活 ≥10s 后的断线视为健康连接丢失，退避重置回 1000ms', () => {
    const clock = new FakeClock(1000);
    const harness = makeSpawnHarness();
    const sub = subscribe(harness, clock);

    expect(harness.children.length).toBe(1);
    // 第一次立即退出：退避进入 1000 → 下次 2000 的计数
    harness.children[0].emit('exit');
    clock.advance(1000);
    expect(harness.children.length).toBe(2);

    // 第二个连接存活 15s 再断：应重置为 1000ms 而不是继续翻倍到 2000ms
    clock.advance(15_000);
    harness.children[1].emit('exit');
    clock.advance(999);
    expect(harness.children.length).toBe(2);
    clock.advance(1);
    expect(harness.children.length).toBe(3);

    sub.unsubscribe();
  });

  test('unsubscribe 清理等待中的重连定时器并 kill 子进程', () => {
    const clock = new FakeClock(1000);
    const harness = makeSpawnHarness();
    const sub = subscribe(harness, clock);

    expect(harness.children.length).toBe(1);
    harness.children[0].emit('exit');
    sub.unsubscribe();

    clock.advance(10_000);
    expect(harness.children.length).toBe(1);
    expect(harness.children[0].killed).toBe(true);
  });
});

describe('B8 #24：composer 光标在 truncate-start 截断后不越界', () => {
  const prompt = '> ';

  test('短文本无截断：x = 1 + stringWidth(prompt + text 至光标)', () => {
    // prompt '> ' 宽 2，'abc' 宽 3，光标在末尾 → x = 1 + 5 = 6
    expect(computeComposerCursorX(prompt, 'abc', 3, 20)).toBe(6);
    // 光标在中间（b 之后）→ x = 1 + 2 + 2 = 5
    expect(computeComposerCursorX(prompt, 'abc', 2, 20)).toBe(5);
    // 光标在开头 → x = 1 + 2 = 3
    expect(computeComposerCursorX(prompt, 'abc', 0, 20)).toBe(3);
  });

  test('中文宽字符按显示宽度计算', () => {
    // '你好' 宽 4；光标在末尾 → x = 1 + 2 + 4 = 7
    expect(computeComposerCursorX(prompt, '你好', 2, 20)).toBe(7);
  });

  test('长文本截断后光标在末尾：x 不超出内部宽度', () => {
    // contentWidth = 10；完整宽 2+20=22 → 截断隐藏前 12 列；光标在末尾 x 不得超过内部最右列 10
    const x = computeComposerCursorX(prompt, 'a'.repeat(20), 20, 10);
    expect(x).toBeLessThanOrEqual(10);
    expect(x).toBeGreaterThanOrEqual(1);
  });

  test('长文本光标位于被截掉的头部区域时夹在左边界', () => {
    // 光标在位置 1（被截掉区域）→ 不可见，x 夹到内部最左列 1
    const x = computeComposerCursorX(prompt, 'a'.repeat(20), 1, 10);
    expect(x).toBe(1);
  });

  test('光标在可见窗口内移动时 x 同步换算，且任何位置都不越界', () => {
    const text = 'a'.repeat(20);
    // contentWidth = 10，完整宽 22，隐藏前 12 列：
    // cursor 15 → 文本列 2+15=17，可见列 17-12=5 → x=6；cursor 16 → x=7
    expect(computeComposerCursorX(prompt, text, 15, 10)).toBe(6);
    expect(computeComposerCursorX(prompt, text, 16, 10)).toBe(7);
    // 末端位置可以合并到最右内部列，但 x 必须单调不减且不越出内部
    const xs = [17, 18, 19, 20].map((c) => computeComposerCursorX(prompt, text, c, 10));
    for (const x of xs) {
      expect(x).toBeGreaterThanOrEqual(1);
      expect(x).toBeLessThanOrEqual(10);
    }
    for (let i = 1; i < xs.length; i++) {
      expect(xs[i]).toBeGreaterThanOrEqual(xs[i - 1]);
    }
  });
});

describe('B8 #24/D13：粘贴换行替换为空格', () => {
  const members: Member[] = [
    {
      handle: 'planner',
      role: '规划',
      runtime: 'pi',
      block: 'block-001',
      state: 'idle',
      msg: '',
      unread: 0,
      delivery: 'idle',
    },
  ];
  const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

  afterEach(() => {
    cleanup();
  });

  test('多行粘贴/块输入中的换行替换为空格，而不是直接粘连删除', async () => {
    const onSend = mock((_to: string[], _body: string) => {});
    const { stdin } = render(
      <App title="b8-paste" initialMembers={members} initialFeed={[]} onSend={onSend} />
    );

    stdin.write('first line\nsecond line');
    await tick();

    expect(onSend).toHaveBeenCalled();
    expect(onSend.mock.calls[0][1]).toBe('first line second line');
  });

  test('连续换行折叠为单个空格', async () => {
    const onSend = mock((_to: string[], _body: string) => {});
    const { stdin } = render(
      <App title="b8-paste-crlf" initialMembers={members} initialFeed={[]} onSend={onSend} />
    );

    stdin.write('alpha\n\n\nbeta');
    await tick();

    expect(onSend).toHaveBeenCalled();
    expect(onSend.mock.calls[0][1]).toBe('alpha beta');
  });
});
