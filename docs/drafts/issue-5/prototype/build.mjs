import {build} from 'esbuild';
import {stat} from 'node:fs/promises';
const outfile = 'packages/cli/dist/veridia.mjs';
await build({entryPoints: ['packages/cli/src/bin.ts'], outfile, bundle: true, platform: 'node', format: 'esm', target: 'node22.13', banner: {js: '#!/usr/bin/env node'}});
const {size} = await stat(outfile);
if (size >= 600_000) throw new Error(`CLI のバンドルが上限を超えました: ${size} bytes`);
