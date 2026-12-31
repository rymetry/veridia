/**
 * @typedef {object} PackageRule
 * @property {readonly string[]} packages 読み込んでよいパッケージ。
 * @property {readonly string[]} modules 読み込んでよい Node 標準モジュール。
 * @property {readonly string[]} libraries 読み込んでよい外部ライブラリ。
 * @property {Readonly<Record<string, readonly string[]>>} [files] 特定のファイルだけが読み込んでよい Node 標準モジュール。
 */

/**
 * ソースとして置いてよいファイル。.mts や *.spec.ts、. で始まる名前、node_modules/ の中などは、
 * Lint か変異テストが黙って対象から外すので、名前の形で拒否する。
 */
export const SOURCE_FILE = /^([a-z0-9-]+\/)*[a-z0-9-]+\.ts$/;

/** @type {Readonly<Record<string, PackageRule>>} パッケージごとの許可表。ここにない読み込みは、すべて拒否する。 */
export const PACKAGE_RULES = {
  schema: { packages: [], modules: [], libraries: ['zod'] },
  formal: {
    packages: ['schema'],
    modules: ['node:crypto', 'node:path', 'node:url'],
    libraries: [],
    files: {
      'resolve-solver.ts': ['node:fs/promises', 'node:process'],
      'solver-process.ts': [
        'node:child_process',
        'node:perf_hooks',
        'node:process',
        'node:timers',
      ],
      'solver-archives.ts': ['node:zlib'],
      'solver-cache.ts': [
        'node:fs/promises',
        'node:https',
        'node:perf_hooks',
        'node:timers',
      ],
    },
  },
  core: {
    packages: ['schema', 'formal'],
    modules: ['node:crypto', 'node:path'],
    libraries: ['yaml'],
    files: {
      'file-ops.ts': ['node:fs/promises', 'node:timers/promises'],
      'git-settings.ts': ['node:child_process'],
      // SQLite の排他を保つため、node:fs/promises は明示入力を読む子プロセス内だけで使う。
      'input-file.ts': ['node:child_process', 'node:process', 'node:util'],
      'sqlite-index.ts': [
        'node:child_process',
        'node:fs/promises',
        'node:process',
        'node:sqlite',
        'node:timers/promises',
      ],
      'yaml-parser.ts': ['node:util'],
    },
  },
  cli: {
    packages: ['schema', 'formal', 'core'],
    modules: ['node:stream', 'node:util'],
    libraries: [],
    // 起動した側が渡した標準出力に書くためだけに使う。
    files: { 'complete-output.ts': ['node:fs'] },
  },
};
