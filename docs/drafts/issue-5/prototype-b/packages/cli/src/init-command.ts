import {managedPath, openArtifactStore, planInitialization} from '@veridia/core';
import {SCHEMA_VERSION} from '@veridia/schema';
import type {Command} from './command.ts';
export const initCommand: Command = async (context) => {
  const store = await openArtifactStore(context.cwd);
  const [attributes, ignore, project] = await Promise.all(['.gitattributes', '.gitignore', 'qa/project.yaml'].map((path) => store.read(managedPath(path))));
  const changes = planInitialization({attributes, ignore, project}, Buffer.from(`schemaVersion: ${SCHEMA_VERSION}\n`));
  await store.apply(changes);
  const written = changes.filter((change) => change.kind === 'file').map(({path}) => path);
  return {exitCode: 0, data: {written}, text: written.length === 0 ? '変更はありません。' : written.map((path) => `書き込み\t${path}`).join('\n')};
};
