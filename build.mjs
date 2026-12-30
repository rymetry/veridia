import { chmod, stat } from 'node:fs/promises';
import { build } from 'esbuild';

const OUTPUT = 'packages/cli/dist/veridia.mjs';
const SIZE_LIMIT = 600_000;
// CJS 依存を ESM へまとめたとき、バンドル内の __require が標準モジュールを引けるようにする。
const BANNER = [
  '#!/usr/bin/env node',
  'import { createRequire as __createRequire } from "node:module";',
  'const require = __createRequire(import.meta.url);',
].join('\n');

await build({
  entryPoints: ['packages/cli/src/bin.ts'],
  outfile: OUTPUT,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22.13',
  banner: { js: BANNER },
});
await chmod(OUTPUT, 0o755);

const { size } = await stat(OUTPUT);
if (size >= SIZE_LIMIT) throw new Error(`CLI のバンドルが上限を超えました: ${size} バイト`);
