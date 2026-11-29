/**
 * B7 效率测量（review-decisions.md #12/#13/#14）。
 *
 * 用约 5 万条事件的合成日志测量：
 *   - readEvents 全量解析耗时（#12 tick 的主要成本来源之一）
 *   - daemon 单 tick 端到端耗时（FakeRex + FakeClock，成员 working，无投递动作）
 *   - appendEvent 单条 / 批量耗时（#14：锁内全量读求 seq）
 *   - capture 字符串处理成本（#13：checkNoticeResidual 在 F15 体积 capture 上的成本）
 *   - spawnSync 进程启动底价（真实环境里每 tick 每成员 program_status 的开销下界）
 *
 * 用法：
 *   bun scripts/bench-b7.ts [--out .tmp-test/b7-bench] [--events 50000] [--seed 42] [--ticks 30]
 *
 * 产物：
 *   <out>/b7-results.json   全部原始样本与汇总
 *   <out>/b7-results.md     汇总表格（markdown）
 *   <out>/events-50k.ndjson 合成日志（历史文件名，记录 --events 条事件）
 *   <out>/events-{1000,10000}.ndjson  用于缩放测量的前缀日志
 *
 * 上述产物可覆盖同名普通文件，--out 中其他内容保持不变。
 * 临时 mission 和 append 副本放在仓库 .tmp-test/b7-work-* 下；启动时打印
 * [b7] work=<绝对路径>，正常结束或出错时只递归清理本次临时目录。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appendEvent, readEvents } from '../src/core/events.js';
import { projectInbox } from '../src/core/inbox.js';
import { startMission } from '../src/core/mission.js';
import { MissionDaemon } from '../src/daemon/daemon.js';
import { FakeClock } from '../src/daemon/clock.js';
import { checkNoticeResidual } from '../src/daemon/readiness.js';
import { FakeRexAdapter } from '../src/rex/fake.js';

// ---------- 参数 ----------

function argValue(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const OUT_DIR = path.resolve(process.cwd(), argValue('--out', '.tmp-test/b7-bench'));
const TOTAL_EVENTS = parseInt(argValue('--events', '50000'), 10);
const SEED = parseInt(argValue('--seed', '42'), 10);
const TICKS = parseInt(argValue('--ticks', '30'), 10);

// ---------- 工具 ----------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Stats {
  n: number;
  mean: number;
  median: number;
  min: number;
  max: number;
  p95: number;
}

function stats(samples: number[]): Stats {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = samples.reduce((a, b) => a + b, 0);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return {
    n: samples.length,
    mean: sum / samples.length,
    median: pick(0.5),
    min: sorted[0],
    max: sorted[sorted.length - 1],
    p95: pick(0.95),
  };
}

function fmt(s: Stats): string {
  return `median=${s.median.toFixed(2)}ms mean=${s.mean.toFixed(2)}ms p95=${s.p95.toFixed(2)}ms min=${s.min.toFixed(2)} max=${s.max.toFixed(2)} (n=${s.n})`;
}

function timeIt(fn: () => void, iterations: number, warmup = 2): number[] {
  for (let i = 0; i < warmup; i++) fn();
  const samples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  return samples;
}

// ---------- 合成事件日志 ----------

const WORDS =
  'the quick brown fox jumps over lazy dog implement refactor module pipeline verify schema events daemon rex block capture deliver notice inbox roster mission state payload async await'.split(
    ' '
  );

function randomBody(rand: () => number, minLen: number, maxLen: number): string {
  const target = minLen + Math.floor(rand() * (maxLen - minLen));
  const parts: string[] = [];
  let len = 0;
  while (len < target) {
    const w = WORDS[Math.floor(rand() * WORDS.length)];
    parts.push(w);
    len += w.length + 1;
  }
  return parts.join(' ').slice(0, target);
}

function generateEvents(totalEvents: number, seed: number, joinedSeqs: Record<string, number>): string {
  const rand = mulberry32(seed);
  const handles = Object.keys(joinedSeqs); // ['planner', 'executor']
  const lines: string[] = [];
  let seq = 0;
  const push = (obj: Record<string, any>) => {
    seq += 1;
    const ts = new Date(1764200000000 + seq * 1370).toISOString();
    lines.push(JSON.stringify({ seq, ts, ...obj }));
  };

  push({ type: 'mission_started', title: 'b7-bench', crew: 'pair', goal_path: '/x/goal.md' });
  for (const h of handles) {
    push({ type: 'member_joined', handle: h, role: h, runtime: 'pi', block_id: `block:fake-${h}` });
  }

  const watermark: Record<string, number> = {};
  const questionSeqs: number[] = [];
  const missionStates = ['working', 'needs_you', 'settled', 'working'];
  const deliveryStates = ['confirmed', 'confirmed', 'unverified', 'confirmed', 'unsubmitted', 'stuck'];
  let mi = 0;
  let di = 0;

  while (seq < totalEvents - 4) {
    const r = rand();
    if (r < 0.75) {
      // message：60% 定向、30% 广播、10% human 发出
      const fromRoll = rand();
      const from = fromRoll < 0.1 ? 'human' : handles[Math.floor(rand() * handles.length)];
      const toRoll = rand();
      const to =
        toRoll < 0.3 ? [] : [handles[Math.floor(rand() * handles.length)]];
      push({
        type: 'message',
        from,
        to,
        body: randomBody(rand, 60, 300),
      });
    } else if (r < 0.83) {
      push({
        type: 'member_status',
        handle: handles[Math.floor(rand() * handles.length)],
        state: ['idle', 'working', 'done'][Math.floor(rand() * 3)],
        msg: randomBody(rand, 10, 60),
        source: rand() < 0.5 ? 'poll' : 'rex_event',
      });
    } else if (r < 0.88) {
      push({
        type: 'delivery',
        handle: handles[Math.floor(rand() * handles.length)],
        state: deliveryStates[di++ % deliveryStates.length],
      });
    } else if (r < 0.94) {
      const h = handles[Math.floor(rand() * handles.length)];
      const prev = watermark[h] ?? joinedSeqs[h] ?? 1;
      const up = Math.min(seq - 1, prev + 1 + Math.floor(rand() * 40));
      if (up > prev) {
        watermark[h] = up;
        push({ type: 'inbox_read', from: h, up_to: up });
      } else {
        push({ type: 'message', from: h, to: [], body: randomBody(rand, 60, 200) });
      }
    } else if (r < 0.96) {
      push({
        type: 'question',
        from: handles[Math.floor(rand() * handles.length)],
        qid: seq + 1,
        body: randomBody(rand, 40, 120),
        choices: ['yes', 'no'],
      });
      questionSeqs.push(seq);
    } else if (r < 0.98 && questionSeqs.length > 0) {
      push({
        type: 'answer',
        from: 'human',
        qid: questionSeqs[Math.floor(rand() * questionSeqs.length)],
        choice: 'yes',
        note: randomBody(rand, 0, 40),
      });
    } else {
      push({ type: 'mission_state', state: missionStates[mi++ % missionStates.length] });
    }
  }

  // 末尾保证两成员各有未读定向消息（真实稳态：有积压但成员忙）
  for (const h of handles) {
    push({ type: 'message', from: 'human', to: [h], body: randomBody(rand, 60, 200) });
  }
  while (seq < totalEvents) {
    push({ type: 'message', from: 'human', to: [], body: randomBody(rand, 60, 200) });
  }

  return lines.join('\n') + '\n';
}

// F15：rex capture --trim 实测 4001 行 / 184014 字节（2000 行 80 列输出后的 screen+scrollback）
function generateCaptureText(seed: number): string {
  const rand = mulberry32(seed);
  const lines: string[] = [];
  let total = 0;
  for (let i = 0; i < 4001; i++) {
    const len = 20 + Math.floor(rand() * 60);
    const line = randomBody(rand, len, len + 1).padEnd(len, 'x').slice(0, len);
    lines.push(line);
    total += len + 1;
  }
  return lines.join('\n');
}

// ---------- daemon tick 测量（按 crew 场景复用） ----------

interface TickMeasurement {
  stats: Stats;
  samples: number[];
  warmupTicks: number;
  stableLines: number;
  memberCount: number;
  fileBytes: number;
  lines: number;
}

async function measureDaemonTick(options: {
  crewName: string;
  homeDir: string;
  ticks: number;
  /** 额外写入 <home>/.crew/config/ 的配置文件（相对路径 → 内容），用于自定义 crew */
  configFiles?: Record<string, string>;
  /**
   * 两次测量之间的真实间隔（ms）。生产环境 tick 间隔 500ms，事件循环空窗期
   * GC 可以在测量窗口外工作；gap=0 的背靠背测量把上一 tick 的垃圾压力计入
   * 下一 tick，是偏悲观的上界；gap>0 更接近生产形态。
   */
  gapMs?: number;
}): Promise<TickMeasurement> {
  fs.mkdirSync(options.homeDir, { recursive: true });
  if (options.configFiles) {
    for (const [rel, content] of Object.entries(options.configFiles)) {
      const target = path.join(options.homeDir, '.crew', 'config', rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
  }
  const fakeRex = new FakeRexAdapter();
  const missionRes = await startMission(
    {
      title: `b7-bench-${options.crewName}`,
      crewName: options.crewName,
      goal: 'benchmark',
      cwd: options.homeDir,
      crewHome: path.join(options.homeDir, '.crew'),
      bootstrapInput: { compiled: true, execPath: process.execPath, pathEnv: process.env.PATH },
    },
    fakeRex
  );
  const ctx = missionRes.context;
  const roster = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
  const joinedSeqs: Record<string, number> = {};
  for (const m of roster.members) joinedSeqs[m.handle] = m.joined_seq;

  const synth = generateEvents(TOTAL_EVENTS, SEED, joinedSeqs);
  fs.writeFileSync(ctx.eventsPath, synth);
  const fileBytes = fs.statSync(ctx.eventsPath).size;
  const lines = synth.split('\n').length - 1;

  for (const m of roster.members) {
    fakeRex.setBlockProgramStatus(m.block_id, { records: [{ state: 'working' }] });
    fakeRex.setBlockCapture(m.block_id, 'working...');
  }
  const daemon = new MissionDaemon({
    missionId: ctx.id,
    cwd: options.homeDir,
    crewHome: path.join(options.homeDir, '.crew'),
    rex: fakeRex,
    clock: new FakeClock(1000000),
  });
  const anyDaemon = daemon as any;

  // 预热 tick：首个 tick 会写 member_status/mission_state（状态从 undefined 迁移），
  // 等到连续两个 tick 文件行数不变才算进入稳态，保证测量的是“无变化稳态 tick”。
  let prevLines = -1;
  let warmupTicks = 0;
  for (let i = 0; i < 10; i++) {
    await anyDaemon.tick();
    warmupTicks++;
    const lineCount = fs.readFileSync(ctx.eventsPath, 'utf-8').split('\n').length - 1;
    if (lineCount === prevLines) break;
    prevLines = lineCount;
  }
  const stableLines = fs.readFileSync(ctx.eventsPath, 'utf-8').split('\n').length - 1;
  if (stableLines !== prevLines) {
    throw new Error(`daemon tick(${options.crewName}) 未进入稳态（仍有事件写入），测量无效`);
  }

  const samples: number[] = [];
  for (let i = 0; i < options.ticks; i++) {
    const t0 = performance.now();
    await anyDaemon.tick();
    samples.push(performance.now() - t0);
    if (options.gapMs) {
      await new Promise((resolve) => setTimeout(resolve, options.gapMs));
    }
  }
  await daemon.stop();

  return {
    stats: stats(samples),
    samples,
    warmupTicks,
    stableLines,
    memberCount: Object.keys(joinedSeqs).length,
    fileBytes,
    lines,
  };
}

// ---------- 主流程 ----------

async function main() {
  const tempRoot = path.resolve(import.meta.dir, '..', '.tmp-test');
  fs.mkdirSync(tempRoot, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(tempRoot, 'b7-work-'));
  try {
    console.log(`[b7] work=${workDir}`);
    await runBenchmark(workDir);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function runBenchmark(workDir: string) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const results: Record<string, any> = {
    meta: {
      date: new Date().toISOString(),
      bun: Bun.version,
      platform: `${process.platform}/${process.arch}`,
      cpu: undefined as string | undefined,
      totalEvents: TOTAL_EVENTS,
      seed: SEED,
      ticks: TICKS,
      cwd: process.cwd(),
    },
    measurements: {} as Record<string, any>,
  };
  try {
    results.meta.cpu = fs
      .readFileSync('/proc/cpuinfo', 'utf-8')
      .split('\n')
      .find((l) => l.startsWith('model name'))
      ?.split(':')[1]
      ?.trim();
  } catch {}

  console.log(`[b7] out=${OUT_DIR} events=${TOTAL_EVENTS} seed=${SEED}`);

  // 1. 用 startMission + FakeRex 建一个真实布局的 mission（pair = planner + executor）
  const benchHome = path.join(workDir, 'home');
  fs.mkdirSync(benchHome, { recursive: true });
  const fakeRex = new FakeRexAdapter();
  const missionRes = await startMission(
    {
      title: 'b7-bench',
      crewName: 'pair',
      goal: 'benchmark',
      cwd: benchHome,
      crewHome: path.join(benchHome, '.crew'),
      bootstrapInput: { compiled: true, execPath: process.execPath, pathEnv: process.env.PATH },
    },
    fakeRex
  );
  const ctx = missionRes.context;
  const roster = JSON.parse(fs.readFileSync(ctx.rosterPath, 'utf-8'));
  const joinedSeqs: Record<string, number> = {};
  for (const m of roster.members) joinedSeqs[m.handle] = m.joined_seq;
  console.log(`[b7] mission=${ctx.id} members=${Object.keys(joinedSeqs).join(',')} joinedSeqs=${JSON.stringify(joinedSeqs)}`);

  // 2. 生成合成事件并覆盖 events.ndjson
  const synth = generateEvents(TOTAL_EVENTS, SEED, joinedSeqs);
  fs.writeFileSync(ctx.eventsPath, synth);
  const eventsCopy = path.join(OUT_DIR, 'events-50k.ndjson');
  fs.writeFileSync(eventsCopy, synth);
  const fileBytes = fs.statSync(ctx.eventsPath).size;
  const lineCount = synth.split('\n').length - 1;
  results.measurements.file = {
    bytes: fileBytes,
    lines: lineCount,
    avgBytesPerLine: fileBytes / lineCount,
  };
  console.log(`[b7] synth log: lines=${lineCount} bytes=${fileBytes} avg=${(fileBytes / lineCount).toFixed(1)}B/line`);

  // 缩放曲线用的小日志（前缀截取，ndjson 行独立，前缀仍是合法日志）
  const allLines = synth.split('\n');
  const smallSizes = [1000, 10000];
  for (const n of smallSizes) {
    fs.writeFileSync(
      path.join(OUT_DIR, `events-${n}.ndjson`),
      allLines.slice(0, n).join('\n') + '\n'
    );
  }

  // 3. readEvents 全量解析
  for (const n of [...smallSizes, TOTAL_EVENTS]) {
    const p = n === TOTAL_EVENTS ? ctx.eventsPath : path.join(OUT_DIR, `events-${n}.ndjson`);
    const samples = timeIt(() => {
      readEvents(p);
    }, 20, 3);
    results.measurements[`readEvents_${n}`] = { samples, stats: stats(samples) };
    console.log(`[b7] readEvents(${n}): ${fmt(stats(samples))}`);
  }

  // 4. projectInbox 投影（每成员每 tick 一次）
  {
    const events = readEvents(ctx.eventsPath);
    for (const h of Object.keys(joinedSeqs)) {
      const samples = timeIt(() => {
        projectInbox(events, h, joinedSeqs[h]);
      }, 20, 3);
      results.measurements[`projectInbox_${h}`] = { samples, stats: stats(samples) };
      console.log(`[b7] projectInbox(${h}): ${fmt(stats(samples))}`);
    }
  }

  // 5. appendEvent 单条/批量（在副本上测，避免污染基准文件）
  for (const n of [...smallSizes, TOTAL_EVENTS]) {
    const src = n === TOTAL_EVENTS ? eventsCopy : path.join(OUT_DIR, `events-${n}.ndjson`);
    const workCopy = path.join(workDir, `append-work-${n}.ndjson`);
    fs.copyFileSync(src, workCopy);
    // 预热 2 条后再测 60 条
    for (let i = 0; i < 2; i++) {
      appendEvent(workCopy, { type: 'message', from: 'bench', to: [], body: 'warmup' });
    }
    const samples: number[] = [];
    const batchT0 = performance.now();
    for (let i = 0; i < 60; i++) {
      const t0 = performance.now();
      appendEvent(workCopy, { type: 'message', from: 'bench', to: [], body: `batch item ${i}` });
      samples.push(performance.now() - t0);
    }
    const batchMs = performance.now() - batchT0;
    results.measurements[`appendEvent_${n}`] = {
      samples,
      stats: stats(samples),
      batch60Ms: batchMs,
    };
    console.log(`[b7] appendEvent(${n} events file): ${fmt(stats(samples))} batch60=${batchMs.toFixed(1)}ms`);
    fs.rmSync(workCopy, { force: true });
  }

  // 6. daemon 单 tick（FakeRex/FakeClock，成员 working → 有未读积压但不投递，稳态无写入）
  //    场景 A：默认 pair（2 成员）；场景 B：自定义 quad（4 成员）验证成员数边际成本。
  {
    const quadCrewFiles: Record<string, string> = {
      'crews/quad.toml': [
        'name = "quad"',
        'description = "b7 bench: 4-member crew"',
        'conventions = "quad.md"',
        '',
        '[[slot]]',
        'role = "planner"',
        '',
        '[[slot]]',
        'role = "executor"',
        '',
        '[[slot]]',
        'role = "planner"',
        'handle = "reviewer"',
        '',
        '[[slot]]',
        'role = "executor"',
        'handle = "scribe"',
        '',
      ].join('\n'),
      'crews/quad.md': '# quad bench conventions\n',
    };

    const scenarios: Array<{
      key: string;
      crewName: string;
      gapMs: number;
      configFiles?: Record<string, string>;
    }> = [
      { key: 'daemon_tick_pair_gap0', crewName: 'pair', gapMs: 0 },
      { key: 'daemon_tick_pair_gap30', crewName: 'pair', gapMs: 30 },
      { key: 'daemon_tick_quad_gap0', crewName: 'quad', gapMs: 0, configFiles: quadCrewFiles },
      { key: 'daemon_tick_quad_gap30', crewName: 'quad', gapMs: 30, configFiles: quadCrewFiles },
    ];

    for (const sc of scenarios) {
      const m = await measureDaemonTick({
        crewName: sc.crewName,
        homeDir: path.join(workDir, `tick-home-${sc.key}`),
        ticks: TICKS,
        configFiles: sc.configFiles,
        gapMs: sc.gapMs,
      });
      results.measurements[sc.key] = {
        samples: m.samples,
        stats: m.stats,
        warmupTicks: m.warmupTicks,
        stableLines: m.stableLines,
        members: m.memberCount,
        fileBytes: m.fileBytes,
        lines: m.lines,
        gapMs: sc.gapMs,
        // 参考分解：单 tick 内 readEvents 被调用的次数（tick 一次 + refreshBlockStatuses 一次）
        readEventsCallsPerTick: 2,
      };
      console.log(
        `[b7] ${sc.key}(${m.memberCount} members, ${m.lines} events): ${fmt(m.stats)} warmupTicks=${m.warmupTicks}`
      );
    }
  }

  // 7. capture 字符串处理（#13）：F15 体积 capture 上 checkNoticeResidual 的成本
  {
    const captureText = generateCaptureText(SEED);
    const captureBytes = Buffer.byteLength(captureText, 'utf-8');
    const notice = '[crew] 2 new messages - run: crew msg read';
    const samples = timeIt(() => {
      checkNoticeResidual(captureText, notice, 3);
    }, 200, 10);
    results.measurements.checkNoticeResidual_f15 = {
      samples,
      stats: stats(samples),
      captureBytes,
    };
    console.log(`[b7] checkNoticeResidual(capture=${captureBytes}B): ${fmt(stats(samples))}`);

    // 全串比较（executeDelivery 中 currentCapture !== preCapture）
    const other = captureText + ' ';
    const cmpSamples = timeIt(() => {
      void (captureText !== other);
    }, 200, 10);
    results.measurements.captureStringCompare_f15 = { samples: cmpSamples, stats: stats(cmpSamples) };

    // 单次投递确认窗口内的字符串成本估算：CONFIRM_WINDOW 1500ms / 100ms ≈ 15 次 capture 检查
    const perDelivery = stats(samples).mean * 15;
    results.measurements.captureConfirmWindowEstimate = {
      capturesPerDelivery: 15,
      estimatedMs: perDelivery,
    };
    console.log(`[b7] capture 确认窗口字符串成本估算: ~${perDelivery.toFixed(2)}ms/次投递（15 次检查）`);
  }

  // 8. spawnSync 进程启动底价（每 tick 每成员 program_status 的真实开销下界；
  //    真实 rex 调用还含 server 往返，只会更贵）
  {
    const samples = timeIt(() => {
      spawnSync('/bin/true', [], { encoding: 'utf-8' });
    }, 200, 10);
    results.measurements.spawnSyncTrue = { samples, stats: stats(samples) };
    console.log(`[b7] spawnSync(/bin/true) floor: ${fmt(stats(samples))}`);
  }

  // 9. 汇总输出
  fs.writeFileSync(path.join(OUT_DIR, 'b7-results.json'), JSON.stringify(results, null, 2));

  const md: string[] = [];
  md.push('# B7 测量原始汇总');
  md.push('');
  md.push(`- 日期: ${results.meta.date}`);
  md.push(`- Bun: ${results.meta.bun}  CPU: ${results.meta.cpu}  平台: ${results.meta.platform}`);
  md.push(`- 事件数: ${TOTAL_EVENTS}  seed: ${SEED}  tick 样本: ${TICKS}`);
  md.push(`- 日志: lines=${lineCount} bytes=${fileBytes} avg=${(fileBytes / lineCount).toFixed(1)}B/line`);
  md.push('');
  md.push('| 测量项 | median | mean | p95 | min | max | n |');
  md.push('|---|---|---|---|---|---|---|');
  for (const [key, val] of Object.entries(results.measurements) as Array<[string, { stats?: Stats }]>) {
    if (!val.stats) continue;
    const s = val.stats;
    md.push(
      `| ${key} | ${s.median.toFixed(2)}ms | ${s.mean.toFixed(2)}ms | ${s.p95.toFixed(2)}ms | ${s.min.toFixed(2)}ms | ${s.max.toFixed(2)}ms | ${s.n} |`
    );
  }
  md.push('');
  fs.writeFileSync(path.join(OUT_DIR, 'b7-results.md'), md.join('\n'));
  console.log(`[b7] results written: ${path.join(OUT_DIR, 'b7-results.json')} / b7-results.md`);
}

await main();
