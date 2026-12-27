/**
 * @typedef {object} PackageRule
 * @property {readonly string[]} packages 読み込んでよいパッケージ。
 * @property {readonly string[]} modules 読み込んでよい Node 標準モジュール。
 * @property {Readonly<Record<string, readonly string[]>>} [files] 特定のファイルだけが読み込んでよい Node 標準モジュール。
 */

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
  cli: { packages: ['schema', 'formal', 'core'], modules: ['node:stream', 'node:util'] },
};
