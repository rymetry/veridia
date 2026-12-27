import {openInitialStore} from './artifact-store.ts';
import {missingByteSettings} from './git-settings.ts';
import {ARTIFACT_DIRECTORIES, PROJECT_FILE} from './layout.ts';
import {managedPath, type ManagedPath} from './managed-path.ts';
import {OperationError} from './operation-error.ts';
import {planInitialization} from './plan-initialization.ts';
export type InitializedFile = {readonly path: string; readonly status: 'created' | 'updated' | 'unchanged'};
export async function initializeWorkspace(cwd: string, env: Readonly<Record<string, string | undefined>>, projectFile: Uint8Array): Promise<readonly InitializedFile[]> {
  const store = await openInitialStore(cwd);
  const state = {
    ignore: await store.read(managedPath('.gitignore')),
    attributes: await store.read(managedPath('.gitattributes')),
    artifactAttributes: await store.read(managedPath('qa/.gitattributes')),
    project: await store.read(managedPath(PROJECT_FILE)),
  };
  const [first, rest] = planInitialization({...state, byteSettings: await missingByteSettings(cwd, env)}, projectFile);
  // 後の段で止まるとわかっているなら、最初の段も書かない。
  for (const directory of ARTIFACT_DIRECTORIES) await store.list(directory);
  const applied: ManagedPath[] = [...await store.apply(first)];
  try {
    applied.push(...await store.apply(rest, ARTIFACT_DIRECTORIES));
  } catch (error) {
    // 1段目で書いたものも、適用済みとして報告する。
    if (!(error instanceof OperationError)) throw error;
    const later = 'applied' in error.details && Array.isArray(error.details.applied) ? error.details.applied : [];
    throw new OperationError(error.code, error.message, {...error.details, applied: [...applied, ...later]}, {cause: error});
  }
  return Object.values(state).filter(({path, bytes}) => bytes !== undefined || applied.includes(path)).map(({path, bytes}) => ({path, status: !applied.includes(path) ? 'unchanged' : bytes === undefined ? 'created' : 'updated'}));
}
