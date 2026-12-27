import { PACKAGE_RULES } from './tooling/package-rules.mjs';

/** 標準モジュールは、node: の有無のどちらで書かれても同じものとして扱う。 */
const builtin = (module) => ({
  path: `^(node:)?${module.slice('node:'.length)}$`,
  dependencyTypes: ['core'],
});

const allowed = Object.entries(PACKAGE_RULES).flatMap(
  ([name, { packages, modules, files = {} }]) => {
    const source = `^packages/${name}/src/`;
    return [
      { from: { path: source }, to: { path: `${source}.+\\.ts$` } },
      ...packages.map((target) => ({
        from: { path: source },
        to: { path: `^packages/${target}/src/index\\.ts$` },
      })),
      ...modules.map((module) => ({ from: { path: source }, to: builtin(module) })),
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
