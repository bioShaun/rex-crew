import runtimesToml from '../../defaults/runtimes.toml' with { type: 'text' };
import plannerToml from '../../defaults/roles/planner.toml' with { type: 'text' };
import plannerPrompt from '../../defaults/roles/planner.md' with { type: 'text' };
import executorToml from '../../defaults/roles/executor.toml' with { type: 'text' };
import executorPrompt from '../../defaults/roles/executor.md' with { type: 'text' };
import pairToml from '../../defaults/crews/pair.toml' with { type: 'text' };
import pairConventions from '../../defaults/crews/pair.md' with { type: 'text' };

/**
 * 内置 defaults 的编译时嵌入副本（B6/#18）。
 *
 * `bun build --compile` 会把这些 text import 固化进单二进制；源码模式则由 Bun
 * 直接读取仓库内 defaults 文件。config.ts 仍会在文件系统 defaults 存在时按原
 * 查找顺序覆盖这一层，因此这里只做最低优先级的内置兜底，不引入第二套手写配置。
 */
export const embeddedDefaultTexts = {
  runtimesToml,
  plannerToml,
  plannerPrompt,
  executorToml,
  executorPrompt,
  pairToml,
  pairConventions,
} as const;
