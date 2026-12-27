import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { expect, test } from 'vitest';
import { PACKAGE_RULES } from '../package-rules.mjs';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const packages = Object.keys(PACKAGE_RULES);
const eslint = new ESLint({ cwd: repository });

/** 違反したルール名。文法エラーで落ちたものを違反と取り違えないよう、ルール名のないものは理由を返す。 */
async function lint(path: string, code: string): Promise<(string | null)[]> {
  const [result] = await eslint.lintText(code, { filePath: join(repository, path) });
  return result!.messages.map(({ ruleId, message }) => ruleId ?? message);
}

test('every package is in the allow table, and declares exactly the packages it may import', () => {
  expect(readdirSync(join(repository, 'packages')).sort()).toEqual([...packages].sort());
  for (const [name, rule] of Object.entries(PACKAGE_RULES)) {
    const manifest = JSON.parse(
      readFileSync(join(repository, 'packages', name, 'package.json'), 'utf8'),
    );
    expect(manifest.name).toBe(`@veridia/${name}`);
    expect(manifest.dependencies ?? {}).toEqual(
      Object.fromEntries(rule.packages.map((target) => [`@veridia/${target}`, 'workspace:*'])),
    );
    for (const field of ['devDependencies', 'peerDependencies', 'optionalDependencies']) {
      expect(manifest).not.toHaveProperty(field);
    }
  }
});

/** 実際の設定を、許可された読み込みと違反だけを置いた作業場所で動かす。 */
function cruise(files: Readonly<Record<string, string>>): string[] {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'boundaries-')));
  for (const name of packages) {
    cpSync(
      join(repository, 'packages', name, 'package.json'),
      join(root, 'packages', name, 'package.json'),
    );
  }
  // どのパッケージからもほかのすべてが見える状態にして、表だけで拒否できることを確かめる。
  mkdirSync(join(root, 'node_modules/@veridia'), { recursive: true });
  for (const name of packages) {
    symlinkSync(
      join(root, 'packages', name),
      join(root, 'node_modules/@veridia', name),
      'junction',
    );
  }
  const placeholders = packages.map((name) => [`${name}/src/index.ts`, 'export const value = 1;']);
  for (const [path, code] of [...placeholders, ...Object.entries(files)] as [string, string][]) {
    mkdirSync(dirname(join(root, 'packages', path)), { recursive: true });
    writeFileSync(join(root, 'packages', path), code);
  }
  const cruiser = join(repository, 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs');
  const config = join(repository, '.dependency-cruiser.mjs');
  const { stdout, stderr } = spawnSync(
    process.execPath,
    [cruiser, '--config', config, '--output-type', 'json', 'packages/*/src'],
    { cwd: root, encoding: 'utf8' },
  );
  expect(stderr).toBe('');
  const violations: { from: string; to: string; rule: { name: string } }[] =
    JSON.parse(stdout).summary.violations;
  return violations.map(({ from, to, rule }) => `${rule.name}: ${from} -> ${to}`).sort();
}

test('imports in the allow table are accepted', () => {
  expect(
    cruise({
      'formal/src/index.ts': "import '@veridia/schema';",
      'core/src/index.ts':
        "import '@veridia/schema';\nimport '@veridia/formal';\nimport './artifact-store.ts';",
      'core/src/artifact-store.ts':
        "import 'node:crypto';\nimport 'node:path';\nimport './file-ops.ts';",
      'core/src/file-ops.ts': "import 'node:fs/promises';",
      'core/src/git-settings.ts': "import 'node:child_process';",
      'cli/src/index.ts':
        "import '@veridia/schema';\nimport '@veridia/formal';\nimport '@veridia/core';\nimport 'node:stream';\nimport 'node:util';",
    }),
  ).toEqual([]);
});

test('imports outside the allow table are rejected', () => {
  const violations = cruise({
    // 逆向きの依存。型だけの読み込みや再公開でも同じ。
    'schema/src/upward.ts': "import '@veridia/formal';",
    'schema/src/upward-type.ts':
      "import type { value } from '@veridia/core';\nexport type Value = typeof value;",
    'formal/src/upward.ts': "export * from '@veridia/core';",
    'core/src/upward.ts': "export const load = () => import('@veridia/cli');",
    // 公開していないファイルの直接参照。
    'cli/src/internal.ts': "import '../../core/src/file-ops.ts';",
    // 表にない標準モジュール。
    'schema/src/files.ts': "import 'node:fs';",
    'formal/src/process.ts': "import 'node:child_process';",
    'core/src/file-ops.ts': "import 'node:fs/promises';\nimport 'node:child_process';",
    'core/src/loader.ts': "import 'node:module';\nimport 'node:worker_threads';",
    'core/src/unprefixed.ts': "import 'fs';",
    'cli/src/files.ts': "import 'node:fs/promises';",
    // 安全な書き込みの迂回。
    'core/src/bypass.ts': "import './file-ops.ts';",
    // 存在しないものと循環。
    'cli/src/missing.ts': "import 'unknown-package';",
    'formal/src/loop-a.ts': "import './loop-b.ts';",
    'formal/src/loop-b.ts': "import './loop-a.ts';",
  });
  expect(violations).toEqual([
    'no-circular: packages/formal/src/loop-a.ts -> packages/formal/src/loop-b.ts',
    'no-unresolvable: packages/cli/src/missing.ts -> unknown-package',
    'not-in-allowed: packages/cli/src/files.ts -> fs/promises',
    'not-in-allowed: packages/cli/src/internal.ts -> packages/core/src/file-ops.ts',
    'not-in-allowed: packages/cli/src/missing.ts -> unknown-package',
    'not-in-allowed: packages/core/src/file-ops.ts -> child_process',
    'not-in-allowed: packages/core/src/loader.ts -> module',
    'not-in-allowed: packages/core/src/loader.ts -> worker_threads',
    'not-in-allowed: packages/core/src/unprefixed.ts -> fs',
    'not-in-allowed: packages/core/src/upward.ts -> packages/cli/src/index.ts',
    'not-in-allowed: packages/formal/src/process.ts -> child_process',
    'not-in-allowed: packages/formal/src/upward.ts -> packages/core/src/index.ts',
    'not-in-allowed: packages/schema/src/files.ts -> fs',
    'not-in-allowed: packages/schema/src/upward-type.ts -> packages/core/src/index.ts',
    'not-in-allowed: packages/schema/src/upward.ts -> packages/formal/src/index.ts',
    'only-store-touches-files: packages/cli/src/internal.ts -> packages/core/src/file-ops.ts',
    'only-store-touches-files: packages/core/src/bypass.ts -> packages/core/src/file-ops.ts',
  ]);
});

test.each([
  ['a global that is not in the table', "fetch('https://example.invalid');", 'no-undef'],
  ['process', 'process.exit(1);', 'no-undef'],
  ['globalThis', 'globalThis.name;', 'no-restricted-globals'],
  [
    'a declared global',
    'declare const process: { exit(): void };\nprocess.exit();',
    'no-restricted-syntax',
  ],
  ['a declared global scope', 'declare global { var name: string }', 'no-restricted-syntax'],
  ['eval', "eval('1');", 'no-eval'],
  ['Function', "new Function('return 1');", 'no-new-func'],
  ['the current time', 'export const now = new Date();', 'no-restricted-syntax'],
  ['the current time as a number', 'export const now = Date.now();', 'no-restricted-syntax'],
  ['the current time as text', 'export const now = Date();', 'no-restricted-syntax'],
  ['an unseeded random number', 'export const value = Math.random();', 'no-restricted-syntax'],
  [
    'an import whose target is computed',
    'export const load = (path: string) => import(path);',
    'no-restricted-syntax',
  ],
  [
    'a dynamic import of the store',
    "export const load = () => import('@veridia/core');",
    'no-restricted-syntax',
  ],
  ['a file of another package', "import '../../core/src/file-ops.ts';", 'no-restricted-imports'],
  ['a development asset', "export const path = '.agents/hooks/pre-push';", 'no-restricted-syntax'],
  [
    'a development asset on Windows',
    String.raw`export const path = 'C:\\work\\.claude\\settings.json';`,
    'no-restricted-syntax',
  ],
  [
    'a development asset in a template',
    'export const path = (root: string) => `${root}/.codex`;',
    'no-restricted-syntax',
  ],
  [
    'the store of another command',
    "import { openArtifactStore } from '@veridia/core';\nopenArtifactStore;",
    'no-restricted-imports',
  ],
  [
    'the initializer',
    "import { initializeWorkspace } from '@veridia/core';\ninitializeWorkspace;",
    'no-restricted-imports',
  ],
  [
    'every export of core at once',
    "import * as core from '@veridia/core';\ncore;",
    'no-restricted-imports',
  ],
  ['a comment that turns a rule off', '/* eslint-disable */\nprocess.exit(1);', 'no-undef'],
])('source code may not use %s', async (_, code, rule) => {
  expect(new Set(await lint('packages/cli/src/probe.ts', code))).toContain(rule);
});

test('a source file that the checks do not cover is rejected', async () => {
  const extensions = ['mts', 'cts', 'tsx', 'js', 'mjs', 'cjs', 'jsx'];
  const results = await Promise.all(
    extensions.map((extension) => lint(`packages/core/src/probe.${extension}`, 'export {};')),
  );
  expect(results).toEqual(extensions.map(() => ['no-restricted-syntax']));
});

test('what the rules allow is accepted, and only in its own file', async () => {
  const cases = {
    ordinary: [
      'packages/core/src/probe.ts',
      "export const at = new Date(0);\nexport const bytes = Buffer.from('x');",
    ],
    similarName: ['packages/core/src/probe.ts', "export const path = 'docs/my.agents/.claudette';"],
    entryPoint: [
      'packages/cli/src/main.ts',
      'export const now = () => new Date();\nprocess.exitCode = 0;',
    ],
    store: [
      'packages/cli/src/run-cli.ts',
      "import { openArtifactStore } from '@veridia/core';\nopenArtifactStore;",
    ],
    initializer: [
      'packages/cli/src/init-command.ts',
      "import { initializeWorkspace } from '@veridia/core';\ninitializeWorkspace;",
    ],
    storeElsewhere: [
      'packages/cli/src/init-command.ts',
      "import { openArtifactStore } from '@veridia/core';\nopenArtifactStore;",
    ],
    initializerElsewhere: [
      'packages/cli/src/run-cli.ts',
      "import { initializeWorkspace } from '@veridia/core';\ninitializeWorkspace;",
    ],
  } as const;
  const results = await Promise.all(
    Object.entries(cases).map(async ([name, [path, code]]) => [name, await lint(path, code)]),
  );
  expect(Object.fromEntries(results)).toEqual({
    ordinary: [],
    similarName: [],
    entryPoint: [],
    store: [],
    initializer: [],
    storeElsewhere: ['no-restricted-imports'],
    initializerElsewhere: ['no-restricted-imports'],
  });
});
