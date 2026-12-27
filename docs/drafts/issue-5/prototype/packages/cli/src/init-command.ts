import {initializedFiles, inspectGitSettings, openArtifactStore, planInitialization} from '@veridia/core';
import {SCHEMA_VERSION} from '@veridia/schema';
import type {Command} from './command.ts';
export const initCommand: Command = async (context) => {
  const store = await openArtifactStore(context.cwd);
  const paths = initializedFiles();
  const state = {ignore: await store.read(paths.ignore), attributes: await store.read(paths.attributes), project: await store.read(paths.project)};
  const changeSet = planInitialization(state, Buffer.from(`schemaVersion: ${SCHEMA_VERSION}\n`));
  await store.apply(changeSet);
  const written = new Set(changeSet.writes.map(({path}) => path));
  const files = Object.values(state).map(({path, bytes}) => ({path, status: !written.has(path) ? 'unchanged' : bytes === undefined ? 'created' : 'updated'}));
  const git = await inspectGitSettings(context.cwd, context.env);
  const warnings = [
    ...(git.cacheIgnored === 'overridden' ? ['.gitignore の既存の指定が .veridia/ の除外を打ち消しています。'] : []),
    ...(git.generatedCollapsed === 'overridden' ? ['.gitattributes の既存の指定が qa/generated/ の折りたたみを打ち消しています。'] : []),
  ];
  return {exitCode: 0, data: {files, git, warnings}, text: [...files.map(({path, status}) => `${status}\t${path}`), ...warnings.map((text) => `警告\t${text}`)].join('\n')};
};
