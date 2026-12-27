import { openInitialStore } from './artifact-store.ts';
import { applicableByteSettings, type Environment } from './git-settings.ts';
import {
  ARTIFACT_ATTRIBUTES_FILE,
  ARTIFACT_DIRECTORIES,
  ATTRIBUTES_FILE,
  IGNORE_FILE,
  PROJECT_FILE,
} from './layout.ts';
import { managedPath, type ManagedPath } from './managed-path.ts';
import { OperationError } from './operation-error.ts';
import { planInitialization, type InitialState } from './plan-initialization.ts';

export type InitializedFile = {
  readonly path: ManagedPath;
  readonly status: 'created' | 'updated' | 'unchanged';
};

export async function initializeWorkspace(
  cwd: string,
  env: Environment,
  projectFile: Uint8Array,
): Promise<readonly InitializedFile[]> {
  const store = await openInitialStore(cwd);
  const state: InitialState = {
    ignore: await store.read(managedPath(IGNORE_FILE)),
    attributes: await store.read(managedPath(ATTRIBUTES_FILE)),
    artifactAttributes: await store.read(managedPath(ARTIFACT_ATTRIBUTES_FILE)),
    project: await store.read(managedPath(PROJECT_FILE)),
  };
  const [first, rest] = planInitialization(
    state,
    await applicableByteSettings(cwd, env),
    projectFile,
  );
  // 2段目が必ず止まる状態なら、1段目も書かない。
  for (const directory of ARTIFACT_DIRECTORIES) await store.list(directory);

  const settled = await store.apply(first);
  const applied = await store.apply(rest, ARTIFACT_DIRECTORIES).catch((error: unknown) => {
    if (!(error instanceof OperationError)) throw error;
    // 1段目で書いたものも、適用済みとして報告する。
    const applied = [...settled, ...(error.details.applied ?? [])];
    throw new OperationError(
      error.code,
      error.message,
      { ...error.details, applied },
      { cause: error },
    );
  });

  const written = [...settled, ...applied];
  return Object.values(state)
    .filter(({ path, bytes }) => bytes !== undefined || written.includes(path))
    .map(({ path, bytes }) => {
      if (!written.includes(path)) return { path, status: 'unchanged' };
      return { path, status: bytes === undefined ? 'created' : 'updated' };
    });
}
