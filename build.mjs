import { chmod, stat } from 'node:fs/promises';
import { build } from 'esbuild';

const OUTPUT = 'packages/cli/dist/veridia.mjs';
const SIZE_LIMIT = 600_000;

await build({
  entryPoints: ['packages/cli/src/bin.ts'],
  outfile: OUTPUT,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22.13',
  banner: { js: '#!/usr/bin/env node' },
});
await chmod(OUTPUT, 0o755);

const { size } = await stat(OUTPUT);
if (size >= SIZE_LIMIT) throw new Error(`CLI のバンドルが上限を超えました: ${size} バイト`);
