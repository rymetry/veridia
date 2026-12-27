import {openInitialStore} from './artifact-store.ts';
import {PROJECT_FILE, TIER_DIRECTORIES} from './layout.ts';
import {managedPath} from './managed-path.ts';
import {OperationError} from './operation-error.ts';
import {planInitialization} from './plan-initialization.ts';
export type InitializedFile = {readonly path: string; readonly status: 'created' | 'updated' | 'unchanged'};
export async function initializeWorkspace(cwd: string, projectFile: Uint8Array): Promise<readonly InitializedFile[]> {
  const store = await openInitialStore(cwd);
  const state = {
    ignore: await store.read(managedPath('.gitignore')),
    attributes: await store.read(managedPath('.gitattributes')),
    artifactAttributes: await store.read(managedPath('qa/.gitattributes')),
    project: await store.read(managedPath(PROJECT_FILE)),
  };
  const [first, rest] = planInitialization(state, projectFile);
  await store.apply(first, TIER_DIRECTORIES.map((path) => managedPath(path)));
  const paths = (changes: typeof first) => changes.writes.map(({before}) => before.path);
  try {
    await store.apply(rest);
  } catch (error) {
    // 1つ目で書いたものも、適用済みとして報告する。
    if (error instanceof OperationError && 'applied' in error.details && Array.isArray(error.details.applied)) throw new OperationError(error.code, error.message, {...error.details, applied: [...paths(first), ...error.details.applied]}, {cause: error});
    throw error;
  }
  const written: ReadonlySet<string> = new Set([...paths(first), ...paths(rest)]);
  return Object.values(state).map(({path, bytes}) => ({path, status: !written.has(path) ? 'unchanged' : bytes === undefined ? 'created' : 'updated'}));
}
