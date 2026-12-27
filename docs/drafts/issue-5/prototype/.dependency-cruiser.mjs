// 許可表。ここにない import はすべて拒否する。
const packages = {
  schema: {packages: [], modules: []},
  formal: {packages: ['schema'], modules: []},
  core: {packages: ['schema', 'formal'], modules: ['node:crypto', 'node:path'], files: {'file-ops': ['node:fs/promises'], 'git-settings': ['node:child_process']}},
  cli: {packages: ['schema', 'formal', 'core'], modules: ['node:util', 'node:stream']},
};
const allowed = Object.entries(packages).flatMap(([name, {packages: internal, modules, files = {}}]) => {
  const from = {path: `^packages/${name}/src/`};
  return [
    {from, to: {path: `^packages/${name}/src/.+\\.ts$`}},
    ...internal.map((target) => ({from, to: {path: `^packages/${target}/src/index\\.ts$`}})),
    ...modules.map((module) => ({from, to: {path: `^(node:)?${module.slice(5)}$`, dependencyTypes: ['core']}})),
    ...Object.entries(files).flatMap(([file, only]) => only.map((module) => ({from: {path: `^packages/${name}/src/${file}\\.ts$`}, to: {path: `^(node:)?${module.slice(5)}$`, dependencyTypes: ['core']}}))),
  ];
});
export default {
  allowed,
  allowedSeverity: 'error',
  forbidden: [
    {name: 'only-store-touches-files', severity: 'error', from: {path: '^packages/[^/]+/src/', pathNot: '^packages/core/src/artifact-store\\.ts$'}, to: {path: '^packages/core/src/file-ops\\.ts$'}},
    {name: 'no-circular', severity: 'error', from: {}, to: {circular: true}},
    {name: 'no-unresolvable', severity: 'error', from: {}, to: {couldNotResolve: true}},
  ],
  options: {tsPreCompilationDeps: true, doNotFollow: {path: 'node_modules'}, enhancedResolveOptions: {exportsFields: ['exports'], conditionNames: ['import', 'types', 'default']}},
};
