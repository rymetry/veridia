import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { expect, test } from 'vitest';
import { PACKAGE_RULES, SOURCE_FILE } from '../package-rules.mjs';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const packages = Object.keys(PACKAGE_RULES);
const eslint = new ESLint({ cwd: repository });

/** 違反したルール名。文法エラーで落ちたものを違反と取り違えないよう、ルール名のないものは理由を返す。 */
async function lint(path: string, code: string): Promise<(string | null)[]> {
  const [result] = await eslint.lintText(code, { filePath: join(repository, path) });
  const { messages } = result!;
  // 規則が警告に弱まっていると、違反があっても pnpm lint が成功する。
  expect(messages.filter(({ ruleId, severity }) => ruleId && severity !== 2)).toEqual([]);
  return messages.map(({ ruleId, message }) => ruleId ?? message);
}

const PINNED_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

test('every package is in the allow table, and declares exactly the packages it may import', () => {
  // 別のブランチが残した node_modules や、macOS が作る .DS_Store は、パッケージではない。
  const existing = readdirSync(join(repository, 'packages')).filter((name) =>
    existsSync(join(repository, 'packages', name, 'package.json')),
  );
  expect(existing.sort()).toEqual([...packages].sort());
  for (const [name, rule] of Object.entries(PACKAGE_RULES)) {
    const manifest = JSON.parse(
      readFileSync(join(repository, 'packages', name, 'package.json'), 'utf8'),
    );
    expect(manifest.name).toBe(`@veridia/${name}`);
    expect(manifest.dependencies ?? {}).toEqual({
      ...Object.fromEntries(rule.packages.map((target) => [`@veridia/${target}`, 'workspace:*'])),
      ...Object.fromEntries(
        rule.libraries.map((lib) => [lib, expect.stringMatching(PINNED_VERSION)]),
      ),
    });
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
  for (const [name, rule] of Object.entries(PACKAGE_RULES)) {
    for (const lib of rule.libraries) {
      const link = join(root, 'node_modules', lib);
      if (existsSync(link)) continue;
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(
        realpathSync.native(join(repository, 'packages', name, 'node_modules', lib)),
        link,
        'junction',
      );
    }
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
  const violations: {
    from: string;
    to: string;
    unresolvedTo?: string;
    rule: { name: string; severity: string };
  }[] = JSON.parse(stdout).summary.violations;
  // error でない違反は、見つかっても pnpm lint が成功する。
  expect(violations.filter(({ rule }) => rule.severity !== 'error')).toEqual([]);
  return violations
    .map(({ from, to, unresolvedTo, rule }) => {
      // 外部ライブラリの解決先には作業場所からの相対パスや版番号が入るので、解決できた場合だけ元の読み込み名で表す。
      const target = /(^|\/)node_modules\//.test(to) ? (unresolvedTo ?? to) : to;
      return `${rule.name}: ${from} -> ${target}`;
    })
    .sort();
}

test('imports in the allow table are accepted', () => {
  expect(
    cruise({
      'schema/src/index.ts': "import 'zod';\nimport 'zod/mini';",
      'formal/src/index.ts': "import '@veridia/schema';",
      'core/src/index.ts':
        "import '@veridia/schema';\nimport '@veridia/formal';\nimport 'yaml';\nimport './artifact-store.ts';",
      'core/src/artifact-store.ts':
        "import 'node:crypto';\nimport 'node:path';\nimport './file-ops.ts';",
      'core/src/file-ops.ts': "import 'node:fs/promises';",
      'core/src/git-settings.ts': "import 'node:child_process';",
      'core/src/input-file.ts':
        "import 'node:child_process';\nimport 'node:process';\nimport 'node:util';",
      'core/src/sqlite-index.ts':
        "import 'node:child_process';\nimport 'node:fs/promises';\nimport 'node:process';\nimport 'node:timers/promises';\nexport const load = () => import('node:sqlite');",
      'core/src/yaml-parser.ts': "import 'node:util';",
      'cli/src/index.ts':
        "import '@veridia/schema';\nimport '@veridia/formal';\nimport '@veridia/core';\nimport 'node:stream';\nimport 'node:util';",
      'cli/src/complete-output.ts': "import 'node:fs';",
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
    // 公開しているファイルでも、相対パスでは読み込めない。
    'cli/src/relative.ts': "import '../../core/src/index.ts';",
    'cli/src/relative-dynamic.ts': "export const load = () => import('./../../core/src/index.ts');",
    // 表にない標準モジュール。
    'schema/src/files.ts': "import 'node:fs';",
    'formal/src/process.ts': "import 'node:child_process';",
    'core/src/file-ops.ts': "import 'node:fs/promises';\nimport 'node:child_process';",
    'core/src/files.ts': "import 'node:fs/promises';",
    'core/src/input-file.ts': "import 'node:fs/promises';",
    'core/src/other.ts': "export const load = () => import('node:sqlite');",
    'core/src/loader.ts': "import 'node:module';\nimport 'node:worker_threads';",
    'core/src/unprefixed.ts': "import 'fs';",
    'core/src/util-leak.ts': "import 'node:util';",
    'cli/src/files.ts': "import 'node:fs/promises';",
    'cli/src/files-sync.ts': "import 'node:fs';",
    'schema/src/bad-lib.ts': "import 'yaml';",
    'core/src/bad-lib.ts': "import 'zod';\nimport 'zod/mini';",
    'cli/src/bad-lib.ts': "import 'yaml';",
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
    'not-in-allowed: packages/cli/src/bad-lib.ts -> yaml',
    'not-in-allowed: packages/cli/src/files-sync.ts -> fs',
    'not-in-allowed: packages/cli/src/files.ts -> fs/promises',
    'not-in-allowed: packages/cli/src/internal.ts -> packages/core/src/file-ops.ts',
    'not-in-allowed: packages/cli/src/missing.ts -> unknown-package',
    'not-in-allowed: packages/cli/src/relative-dynamic.ts -> packages/core/src/index.ts',
    'not-in-allowed: packages/cli/src/relative.ts -> packages/core/src/index.ts',
    'not-in-allowed: packages/core/src/bad-lib.ts -> zod',
    'not-in-allowed: packages/core/src/bad-lib.ts -> zod/mini',
    'not-in-allowed: packages/core/src/file-ops.ts -> child_process',
    'not-in-allowed: packages/core/src/files.ts -> fs/promises',
    'not-in-allowed: packages/core/src/input-file.ts -> fs/promises',
    'not-in-allowed: packages/core/src/loader.ts -> module',
    'not-in-allowed: packages/core/src/loader.ts -> worker_threads',
    'not-in-allowed: packages/core/src/other.ts -> node:sqlite',
    'not-in-allowed: packages/core/src/unprefixed.ts -> fs',
    'not-in-allowed: packages/core/src/upward.ts -> packages/cli/src/index.ts',
    'not-in-allowed: packages/core/src/util-leak.ts -> util',
    'not-in-allowed: packages/formal/src/process.ts -> child_process',
    'not-in-allowed: packages/formal/src/upward.ts -> packages/core/src/index.ts',
    'not-in-allowed: packages/schema/src/bad-lib.ts -> yaml',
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
  [
    'a dynamic import of its own files',
    "export const load = () => import('./artifact-store.ts');",
    'no-restricted-syntax',
  ],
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

test.each(packages)('the source of every package is checked: %s', async (name) => {
  expect(await lint(`packages/${name}/src/probe.ts`, 'process.exit(1);')).toEqual(['no-undef']);
});

test.each(['bin', 'main'])('the entry point %s follows the other rules', async (name) => {
  const code = 'export const load = (path: string) => import(path);';
  expect(await lint(`packages/cli/src/${name}.ts`, code)).toEqual(['no-restricted-syntax']);
});

test('every source file has a name that the checks cover', () => {
  const files = packages.flatMap((name) => {
    const source = join(repository, 'packages', name, 'src');
    return readdirSync(source, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory() && entry.name !== '.DS_Store')
      .map((entry) => relative(source, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
  });
  expect(files).toContain('artifact-store.ts');
  expect(files.filter((path) => !SOURCE_FILE.test(path))).toEqual([]);
});

test.each([
  ...['mts', 'cts', 'tsx', 'js', 'mjs', 'cjs', 'jsx', 'd.ts'].map((name) => `probe.${name}`),
  'scenario.spec.ts',
  'scenario.test.ts',
  '__tests__/probe.ts',
  'inner/__tests__/probe.ts',
  'parser.spec.v2/probe.ts',
  '.probe.ts',
  '.inner/probe.ts',
  'node_modules/probe.ts',
])('a name that a check would leave out is refused: %s', (path) => {
  expect(SOURCE_FILE.test(path)).toBe(false);
});

test.each(['probe.ts', 'inner/probe-2.ts', 'inner/deeper/probe.ts'])(
  'an ordinary name is accepted: %s',
  (path) => {
    expect(SOURCE_FILE.test(path)).toBe(true);
  },
);

test('what the rules allow is accepted', async () => {
  const cases = [
    [
      'packages/core/src/probe.ts',
      "export const at = new Date(0);\nexport const bytes = Buffer.from('x');",
    ],
    ['packages/core/src/inner/probe.ts', "import '../managed-path.ts';"],
    ['packages/core/src/probe.ts', "export const path = 'docs/my.agents/.claudette';"],
    ['packages/cli/src/main.ts', 'export const now = () => new Date();\nprocess.exitCode = 0;'],
    ['packages/schema/src/index.ts', "export * from './feature/index.ts';"],
    ['packages/cli/src/probe.ts', "import * as report from './report/index.ts';\nreport;"],
    ['packages/core/src/probe.ts', "export * from './report/index.ts';"],
  ] as const;
  const results = await Promise.all(cases.map(([path, code]) => lint(path, code)));
  expect(results).toEqual(cases.map(() => []));
});

test('a directory is checked whatever its name is', async () => {
  expect(await lint('packages/core/src/dist/probe.ts', 'process.exit(1);')).toEqual(['no-undef']);
});

const OPENERS = {
  createArtifactStore: './artifact-store.ts',
  openArtifactStore: './artifact-store.ts',
  openInitialStore: './artifact-store.ts',
  initializeWorkspace: './initialize-workspace.ts',
};

test.each([
  ['packages/cli/src/run-cli.ts', ['openArtifactStore']],
  ['packages/cli/src/init-command.ts', ['initializeWorkspace']],
  ['packages/cli/src/other-command.ts', []],
  ['packages/core/src/index.ts', ['openArtifactStore', 'initializeWorkspace']],
  ['packages/core/src/initialize-workspace.ts', ['openInitialStore']],
  ['packages/core/src/prove.ts', []],
  ['packages/core/src/inner/prove.ts', []],
])('the store is opened only where it is expected: %s', async (path, expected) => {
  const accepted = await Promise.all(
    Object.entries(OPENERS).map(async ([opener, source]) => {
      const file = path.includes('/inner/') ? `.${source}` : source;
      const target = path.startsWith('packages/cli/') ? '@veridia/core' : file;
      const violations = await lint(path, `export { ${opener} } from '${target}';`);
      if (violations.length > 0) expect(violations).toEqual(['no-restricted-imports']);
      return violations.length === 0 ? [opener] : [];
    }),
  );
  expect(accepted.flat()).toEqual(expected);
});

test('a file of core cannot reach the store through the public entry or a namespace', async () => {
  const codes = [
    "export { openArtifactStore } from './index.ts';",
    "export { openInitialStore } from './artifact-store.js';",
    "export { openInitialStore } from '../src/artifact-store.ts';",
    "import * as store from './artifact-store.ts';\nstore;",
    "export * from './artifact-store.ts';",
  ];
  const results = await Promise.all(codes.map((code) => lint('packages/core/src/prove.ts', code)));
  expect(results).toEqual(codes.map(() => ['no-restricted-imports']));
});

test('a file of core may read, and may name the types of the store', async () => {
  const code = [
    "import { openArtifactReader, type ArtifactStore } from './artifact-store.ts';",
    'export type Store = ArtifactStore;',
    'export const read = openArtifactReader;',
  ].join('\n');
  expect(await lint('packages/core/src/prove.ts', code)).toEqual([]);
});

test('solver discovery may read files but cannot reach a process or cache writer', () => {
  const allowed = {
    'formal/src/resolve-solver.ts':
      "import 'node:fs/promises'; import 'node:process'; import './solver-paths.ts';",
    'formal/src/solver-paths.ts': "import 'node:path'; import './solver-archives.ts';",
    'formal/src/solver-archives.ts': "import 'node:zlib'; import 'node:crypto';",
    'formal/src/solver-cache.ts': "import 'node:https'; import './resolve-solver.ts';",
    'formal/src/solver-process.ts': "import 'node:child_process'; import 'node:timers';",
  };
  expect(cruise(allowed)).toEqual([]);
  expect(cruise({
    ...allowed,
    'formal/src/resolve-solver.ts': "import './solver-process.ts'; import './solver-paths.ts';",
    'formal/src/solver-paths.ts': "import './solver-cache.ts';",
    'formal/src/solver-cache.ts': "import 'node:https';",
  })).toEqual([
    'only-setup-installs-solver: packages/formal/src/solver-paths.ts -> packages/formal/src/solver-cache.ts',
    'resolver-never-spawns-or-writes-cache: packages/formal/src/resolve-solver.ts -> packages/formal/src/solver-cache.ts',
    'resolver-never-spawns-or-writes-cache: packages/formal/src/resolve-solver.ts -> packages/formal/src/solver-process.ts',
  ]);
});

test.each([
  ['core/src/index.ts', '@veridia/formal'],
  ['core/src/initialize-workspace.ts', '@veridia/formal'],
  ['cli/src/run-cli.ts', '@veridia/formal'],
  ['formal/src/runner.ts', './index.ts'],
  ['formal/src/runner.ts', './setup-solver.ts'],
  ['formal/src/inner/caller.ts', '../setup-solver.ts'],
  ['formal/src/caller.ts', '../src/setup-solver.ts'],
])('prevents bypassing workspace protection in %s via %s', async (file, source) => {
  for (const statement of ['import { setupSolver as open }', 'export { setupSolver }', 'import * as all', 'export *']) {
    expect(await lint(`packages/${file}`, `${statement} from '${source}';`))
      .toEqual(['no-restricted-imports']);
  }
});

test('only the protected caller and public re-export have access to setup', async () => {
  expect(await lint('packages/core/src/prepare-solver.ts',
    "import { setupSolver } from '@veridia/formal';")).toEqual([]);
  expect(await lint('packages/formal/src/index.ts',
    "export { setupSolver } from './setup-solver.ts';")).toEqual([]);
  expect(await lint('packages/cli/src/probe.ts',
    "import type { SolverEnvironment } from '@veridia/formal';")).toEqual([]);
  expect(await lint('packages/core/src/prepare-solver.ts',
    "import { openInitialStore } from './artifact-store.ts';")).toEqual(['no-restricted-imports']);
});

test('only solver setup can import or re-export the cache writer', () => {
  const writer = {
    'formal/src/solver-cache.ts': 'export const installSolver = () => {};',
    'formal/src/setup-solver.ts': "import { installSolver } from './solver-cache.ts'; installSolver();",
  };
  expect(cruise(writer)).toEqual([]);
  expect(cruise({
    ...writer,
    'formal/src/index.ts': "export { installSolver } from './solver-cache.ts';",
    'formal/src/other.ts': "import { installSolver } from './solver-cache.ts'; installSolver();",
  })).toEqual([
    'only-setup-installs-solver: packages/formal/src/index.ts -> packages/formal/src/solver-cache.ts',
    'only-setup-installs-solver: packages/formal/src/other.ts -> packages/formal/src/solver-cache.ts',
  ]);
});
