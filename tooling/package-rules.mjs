/**
 * @typedef {object} PackageRule
 * @property {readonly string[]} packages 読み込んでよいパッケージ。
 * @property {readonly string[]} modules 読み込んでよい Node 標準モジュール。
 * @property {Readonly<Record<string, readonly string[]>>} [files] 特定のファイルだけが読み込んでよい Node 標準モジュール。
 */

/**
 * ソースとして置いてよいファイル。.mts や *.spec.ts、. で始まる名前、node_modules/ の中などは、
 * Lint か変異テストが黙って対象から外すので、名前の形で拒否する。
 */
export const SOURCE_FILE = /^([a-z0-9-]+\/)*[a-z0-9-]+\.ts$/;

/** @type {Readonly<Record<string, PackageRule>>} パッケージごとの許可表。ここにない読み込みは、すべて拒否する。 */
export const PACKAGE_RULES = {
  schema: { packages: [], modules: [] },
  formal: { packages: ['schema'], modules: [] },
  core: {
    packages: ['schema', 'formal'],
    modules: ['node:crypto', 'node:path'],
    files: {
      'file-ops.ts': ['node:fs/promises', 'node:timers/promises'],
      'git-settings.ts': ['node:child_process'],
    },
  },
  cli: {
    packages: ['schema', 'formal', 'core'],
    modules: ['node:stream', 'node:util'],
    // 起動した側が渡した標準出力に書くためだけに使う。
    files: { 'complete-output.ts': ['node:fs'] },
  },
};
