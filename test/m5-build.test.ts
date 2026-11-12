import { describe, test, expect } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

describe('M5 交付项 4: 单二进制构建配置 (design.md §11, §12)', () => {
  test('package.json 包含正确的 build 脚本定义', () => {
    const pkgPath = path.join(process.cwd(), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));

    expect(pkg.scripts).toBeDefined();
    expect(pkg.scripts.build).toBeDefined();
    expect(pkg.scripts.build).toContain('bun build src/cli/main.ts --compile --external react-devtools-core --outfile dist/crew');
  });
});
