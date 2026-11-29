import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const repoRoot = path.resolve(import.meta.dir, '..');
const tempRoot = path.join(repoRoot, '.tmp-test');
const artifacts = [
  'b7-results.json',
  'b7-results.md',
  'events-50k.ndjson',
  'events-1000.ndjson',
  'events-10000.ndjson',
];
const sentinels = {
  'home/keep.txt': 'keep home\n',
  'tick-home-pair/keep.txt': 'keep pair\n',
  'tick-home-quad/keep.txt': 'keep quad\n',
  'append-work-300.ndjson': 'keep append copy\n',
  'notes.txt': 'keep notes\n',
};

function withOutputFixture(check: (outDir: string) => void) {
  fs.mkdirSync(tempRoot, { recursive: true });
  const outDir = fs.mkdtempSync(path.join(tempRoot, 'b7-safety-out-'));
  try {
    for (const [relativePath, contents] of Object.entries(sentinels)) {
      const file = path.join(outDir, relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents);
    }
    check(outDir);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

function runBenchmark(outDir: string) {
  const child = spawnSync(process.execPath, [
    'scripts/bench-b7.ts', '--out', outDir, '--events', '300', '--ticks', '2',
  ], {
    cwd: repoRoot,
    env: { ...process.env, TMPDIR: tempRoot },
    encoding: 'utf-8',
    timeout: 10_000,
    killSignal: 'SIGKILL',
  });
  if (child.error) throw child.error; // Includes timeout; never accept it as a write failure.
  expect(child.signal).toBeNull();
  expect(typeof child.status).toBe('number');
  return child;
}

function expectSentinelsPreserved(outDir: string, expected: Record<string, string>) {
  for (const [relativePath, contents] of Object.entries(expected)) {
    const file = path.join(outDir, relativePath);
    expect(fs.existsSync(file), `benchmark must preserve non-artifact ${relativePath}`).toBe(true);
    expect(fs.readFileSync(file), `benchmark must not change ${relativePath}`).toEqual(Buffer.from(contents));
  }
}

function expectScratchRemoved(stdout: string) {
  const scratch = /^\[b7\] work=(.+)$/m.exec(stdout)?.[1];
  if (!scratch) throw new Error('benchmark did not log [b7] work=');
  expect(path.isAbsolute(scratch)).toBe(true);
  expect(path.dirname(scratch)).toBe(tempRoot);
  expect(path.basename(scratch)).toMatch(/^b7-work-.+$/);
  expect(fs.lstatSync(scratch, { throwIfNoEntry: false })).toBeUndefined();
}

test('bench-b7 preserves custom output and overwrites only the five artifacts on success', () => {
  withOutputFixture((outDir) => {
    const expectedEntries = [...fs.readdirSync(outDir), ...artifacts].sort();
    const previousArtifact = 'replace this old artifact\n';
    for (const artifact of artifacts) fs.writeFileSync(path.join(outDir, artifact), previousArtifact);

    const child = runBenchmark(outDir);
    expect(child.status, child.stderr).toBe(0);
    expectSentinelsPreserved(outDir, sentinels);
    expect(fs.readdirSync(outDir).sort()).toEqual(expectedEntries);
    for (const artifact of artifacts) {
      expect(fs.readFileSync(path.join(outDir, artifact), 'utf-8')).not.toBe(previousArtifact);
    }

    const mainLines = fs.readFileSync(path.join(outDir, 'events-50k.ndjson'), 'utf-8').split('\n');
    expect(mainLines).toHaveLength(301);
    expect(mainLines.at(-1)).toBe('');
    for (const line of mainLines.slice(0, -1)) JSON.parse(line);
    for (const n of [1000, 10_000]) {
      expect(fs.readFileSync(path.join(outDir, `events-${n}.ndjson`))).toEqual(
        Buffer.from(mainLines.slice(0, n).join('\n') + '\n'),
      );
    }

    const results = JSON.parse(fs.readFileSync(path.join(outDir, 'b7-results.json'), 'utf-8'));
    expect(results.meta.totalEvents).toBe(300);
    expect(results.meta.ticks).toBe(2);
    expect(results.measurements.file.lines).toBe(300);
    expect(fs.readFileSync(path.join(outDir, 'b7-results.md'), 'utf-8')).toMatch(/^# B7 测量原始汇总\n/);
    expectScratchRemoved(child.stdout);
  });
}, 15_000);

test('bench-b7 preserves custom output and removes scratch when writing b7-results.json fails', () => {
  withOutputFixture((outDir) => {
    const jsonDir = path.join(outDir, 'b7-results.json');
    const innerContents = 'keep directory contents\n';
    fs.mkdirSync(jsonDir);
    fs.writeFileSync(path.join(jsonDir, 'inner.txt'), innerContents);

    const child = runBenchmark(outDir);
    expect(child.status).not.toBe(0);
    expect(child.stderr).toMatch(/writeFileSync\([^\n]*b7-results\.json/);
    const diagnostic = child.stderr.split('\n').find((line) => line.startsWith('EISDIR:'));
    expect(diagnostic, child.stderr).toContain(jsonDir);
    expect(fs.statSync(jsonDir).isDirectory()).toBe(true);
    expectSentinelsPreserved(outDir, { ...sentinels, 'b7-results.json/inner.txt': innerContents });
    expectScratchRemoved(child.stdout);
  });
}, 15_000);
