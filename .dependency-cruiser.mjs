import { PACKAGE_RULES } from './tooling/package-rules.mjs';

/** 標準モジュールは、node: の有無のどちらで書かれても同じものとして扱う。 */
const builtin = (module) => ({
  path: `^(node:)?${module.slice('node:'.length)}$`,
  dependencyTypes: ['core'],
});

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** pnpm の .pnpm 配下へ解決される場合も含め、許可した外部ライブラリ直下だけを認める。 */
const library = (name) => ({
  path: `(^|/)node_modules/${escapeRegExp(name)}/(?:(?!node_modules/).)+$`,
  dependencyTypes: ['npm'],
});

const allowed = Object.entries(PACKAGE_RULES).flatMap(
  ([name, { packages, modules, libraries, files = {} }]) => {
    const source = `^packages/${name}/src/`;
    return [
      { from: { path: source }, to: { path: `${source}.+\\.ts$` } },
      ...packages.map((target) => ({
        from: { path: source },
        // 相対パスで読み込むと local になる。書き込みの入口の検査は、パッケージ名での読み込みだけを見る。
        to: { path: `^packages/${target}/src/index\\.ts$`, dependencyTypesNot: ['local'] },
      })),
      ...modules.map((module) => ({ from: { path: source }, to: builtin(module) })),
      ...libraries.map((lib) => ({ from: { path: source }, to: library(lib) })),
      ...Object.entries(files).flatMap(([file, only]) =>
        only.map((module) => ({
          from: { path: `${source}${file.replace('.', '\\.')}$` },
          to: builtin(module),
        })),
      ),
    ];
  },
);

export default {
  allowed,
  allowedSeverity: 'error',
  forbidden: [
    {
      name: 'resolver-never-spawns-or-writes-cache',
      comment: 'ソルバ探索からプロセス起動やキャッシュ書込へ直接・間接を問わず到達させない。',
      severity: 'error',
      from: { path: '^packages/formal/src/resolve-solver\\.ts$' },
      to: {
        path: '^packages/formal/src/(solver-process|runner|solver-cache|setup-solver)\\.ts$',
        reachable: true,
      },
    },
    {
      name: 'only-setup-installs-solver',
      comment: 'キャッシュ書き込みはワークスペース検査を経る導入処理に限定する。',
      severity: 'error',
      from: { path: '^packages/', pathNot: '^packages/formal/src/setup-solver\\.ts$' },
      to: { path: '^packages/formal/src/solver-cache\\.ts$' },
    },
    {
      name: 'only-store-touches-files',
      comment: '安全な書き込みを通らない経路を作らせない。',
      severity: 'error',
      from: { path: '^packages/', pathNot: '^packages/core/src/artifact-store\\.ts$' },
      to: { path: '^packages/core/src/file-ops\\.ts$' },
    },
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
    { name: 'no-unresolvable', severity: 'error', from: {}, to: { couldNotResolve: true } },
  ],
  options: {
    tsPreCompilationDeps: true,
    doNotFollow: { path: 'node_modules' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'types', 'default'],
    },
  },
};
