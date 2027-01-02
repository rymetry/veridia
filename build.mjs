import { realpathSync } from 'node:fs';
import { chmod, readFile, stat } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const OUTPUT = 'packages/cli/dist/veridia.mjs';
const SIZE_LIMIT = 1_000_000;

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

/** @type {import('esbuild').BuildOptions & { metafile: true }} */
export const CLI_BUILD_OPTIONS = {
  entryPoints: ['packages/cli/src/bin.ts'],
  outfile: OUTPUT,
  bundle: true,
  metafile: true,
  platform: 'node',
  format: 'esm',
  target: 'node24.24',
  logOverride: { 'unsupported-require-call': 'error' },
  banner: { js: '#!/usr/bin/env node' },
  plugins: [yamlEsmPlugin],
};

async function buildCli() {
  const result = await build(CLI_BUILD_OPTIONS);
  await chmod(OUTPUT, 0o755);

  const outputMeta = result.metafile.outputs[OUTPUT];
  if (outputMeta === undefined) {
    throw new Error(`ビルド結果のメタデータが見つかりません: ${OUTPUT}`);
  }
  const nonBuiltinImports = outputMeta.imports
    .filter((entry) => !isBuiltin(entry.path))
    .map((entry) => entry.path);
  if (nonBuiltinImports.length > 0) {
    throw new Error(
      `標準モジュール以外の外部依存が含まれています: ${nonBuiltinImports.join(', ')}`,
    );
  }

  const { size } = await stat(OUTPUT);
  if (size >= SIZE_LIMIT) throw new Error(`CLI のバンドルが上限を超えました: ${size} バイト`);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isDirectRun) {
  await buildCli();
}
