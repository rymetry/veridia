// 許可表。ここにない import はすべて拒否する。
const packages = {
  schema: {packages: [], modules: []},
  formal: {packages: ['schema'], modules: []},
  core: {packages: ['schema', 'formal'], modules: ['node:crypto', 'node:fs/promises', 'node:path']},
  cli: {packages: ['schema', 'formal', 'core'], modules: ['node:util', 'node:stream']},
};
const allowed = Object.entries(packages).flatMap(([name, {packages: internal, modules}]) => {
  const from = {path: `^packages/${name}/src/`};
  return [
    {from, to: {path: `^packages/${name}/src/`}},
    ...internal.map((target) => ({from, to: {path: `^packages/${target}/src/index\\.ts$`}})),
    ...modules.map((module) => ({from, to: {path: `^(node:)?${module.slice(5)}$`, dependencyTypes: ['core']}})),
  ];
});
export default {
  allowed,
  allowedSeverity: 'error',
  forbidden: [
    {name: 'no-circular', severity: 'error', from: {}, to: {circular: true}},
    {name: 'no-unresolvable', severity: 'error', from: {}, to: {couldNotResolve: true}},
  ],
  options: {tsPreCompilationDeps: true, doNotFollow: {path: 'node_modules'}, enhancedResolveOptions: {exportsFields: ['exports'], conditionNames: ['import', 'types', 'default']}},
};
