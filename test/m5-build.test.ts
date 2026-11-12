import { describe, test, expect } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

describe('M5 交付项 4: 单二进制构建配置 (design.md §11, §12)', () => {
  test('package.json 包含 build 脚本且 scripts/build.ts 配置单二进制与 react-devtools-core stub', () => {
    const pkgPath = path.join(process.cwd(), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));

    expect(pkg.scripts).toBeDefined();
    expect(pkg.scripts.build).toBeDefined();
    expect(pkg.scripts.build).toContain('scripts/build.ts');

    const buildScriptPath = path.join(process.cwd(), 'scripts', 'build.ts');
    expect(fs.existsSync(buildScriptPath)).toBe(true);
    const buildSrc = fs.readFileSync(buildScriptPath, 'utf-8');
    expect(buildSrc).toContain('compile:');
    expect(buildSrc).toContain('react-devtools-core');
    expect(buildSrc).toContain("'crew'");
  });
});
