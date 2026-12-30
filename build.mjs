import { chmod, readFile, stat } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';

const OUTPUT = 'packages/cli/dist/veridia.mjs';
const SIZE_LIMIT = 600_000;

// yaml の Node CJS エントリは LOG_STREAM / LOG_TOKENS で標準出力へデバッグ出力を行うため、
// 配布バンドルでは環境変数を参照しない純 ESM の default エントリを使う。
const yamlEsmPlugin = {
  name: 'yaml-esm',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^yaml$/ }, async (args) => {
      const resolved = await pluginBuild.resolve('yaml/package.json', {
        kind: 'import-statement',
        resolveDir: args.resolveDir,
      });
      if (resolved.errors.length > 0) return { errors: resolved.errors };
      const pkg = JSON.parse(await readFile(resolved.path, 'utf8'));
      const entry = pkg.exports?.['.']?.default;
      if (typeof entry !== 'string') {
        return { errors: [{ text: 'yaml パッケージの ESM エントリが見つかりません' }] };
      }
      return { path: join(dirname(resolved.path), entry) };
    });
  },
};

const result = await build({
  entryPoints: ['packages/cli/src/bin.ts'],
  outfile: OUTPUT,
  bundle: true,
  metafile: true,
  platform: 'node',
  format: 'esm',
  target: 'node22.13',
  banner: { js: '#!/usr/bin/env node' },
  plugins: [yamlEsmPlugin],
});
await chmod(OUTPUT, 0o755);

const outputMeta = result.metafile.outputs[OUTPUT];
const nonBuiltinImports = (outputMeta?.imports ?? [])
  .filter((entry) => !isBuiltin(entry.path))
  .map((entry) => entry.path);
if (nonBuiltinImports.length > 0) {
  throw new Error(`標準モジュール以外の外部依存が含まれています: ${nonBuiltinImports.join(', ')}`);
}

const { size } = await stat(OUTPUT);
if (size >= SIZE_LIMIT) throw new Error(`CLI のバンドルが上限を超えました: ${size} バイト`);
