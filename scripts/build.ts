import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Compile the crew CLI into a standalone binary at dist/crew.
 * Stubs optional `react-devtools-core` imported by Ink's devtools loader
 * so `--compile` succeeds without modifying node_modules.
 */
async function build(): Promise<void> {
  const rootDir = path.resolve(import.meta.dir, '..');
  const distDir = path.join(rootDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });

  const outfile = path.join(distDir, 'crew');
  const entrypoint = path.join(rootDir, 'src/cli/main.ts');

  const res = await Bun.build({
    entrypoints: [entrypoint],
    compile: {
      outfile,
    },
    plugins: [
      {
        name: 'stub-react-devtools-core',
        setup(build) {
          build.onResolve({ filter: /^react-devtools-core$/ }, () => ({
            path: 'react-devtools-core',
            namespace: 'stub-devtools',
          }));
          build.onLoad({ filter: /.*/, namespace: 'stub-devtools' }, () => ({
            contents: 'export default { initialize() {}, connectToDevTools() {} };',
            loader: 'js',
          }));
        },
      },
    ],
  });

  if (!res.success) {
    for (const log of res.logs) {
      console.error(log);
    }
    process.exit(1);
  }

  console.log(`Built standalone binary: ${outfile}`);
}

await build();
