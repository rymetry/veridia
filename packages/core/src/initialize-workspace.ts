import { openInitialStore } from './artifact-store.ts';
import {
  applicableByteSettings,
  findRecordedVariants,
  inspectGitSettings,
  type Environment,
  type GitSettings,
} from './git-settings.ts';
import {
  ARTIFACT_ATTRIBUTES_FILE,
  ARTIFACT_DIRECTORIES,
  ATTRIBUTES_FILE,
  IGNORE_FILE,
  PROJECT_FILE,
} from './layout.ts';
import { managedPath, type ManagedPath } from './managed-path.ts';
import { interrupted, OperationError } from './operation-error.ts';
import { planInitialization, type InitialState } from './plan-initialization.ts';

export type InitializedFile = {
  readonly path: ManagedPath;
  readonly status: 'created' | 'updated' | 'unchanged';
};

export type Initialization = {
  readonly files: readonly InitializedFile[];
  readonly git: GitSettings;
};

export async function initializeWorkspace(
  cwd: string,
  env: Environment,
  projectFile: Uint8Array,
): Promise<Initialization> {
  const store = await openInitialStore(cwd);
  const variants = await findRecordedVariants(cwd, env);
  const [variant] = variants ?? [];
  if (variant) {
    const { standard, recorded } = variant;
    throw new OperationError(
      'WORKSPACE_CONFLICT',
      `Git が ${standard} を ${recorded} という名前で記録しています。git mv で ${recorded} を別の名前に変え、もう一度 git mv で ${standard} に変えてください。`,
      { path: recorded },
    );
  }
  const state: InitialState = {
    ignore: await store.read(managedPath(IGNORE_FILE)),
    attributes: await store.read(managedPath(ATTRIBUTES_FILE)),
    artifactAttributes: await store.read(managedPath(ARTIFACT_ATTRIBUTES_FILE)),
    project: await store.read(managedPath(PROJECT_FILE)),
  };
  const byteSettings = variants && (await applicableByteSettings(cwd, env));
  // 確かめられなければ、利用者が改行を決めているかもしれないので、改行の行は足さない。
  const [first, rest] = planInitialization(state, byteSettings ?? [], projectFile);
  // 2段目が必ず止まる状態なら、1段目も書かない。
  for (const directory of ARTIFACT_DIRECTORIES) await store.list(directory);

  const settled = await store.apply(first);
  const applied = await store.apply(rest, ARTIFACT_DIRECTORIES).catch((cause: unknown) => {
    // 1段目で書いたものも、適用済みとして報告する。
    throw interrupted(cause, settled, []);
  });

  const written = [...settled, ...applied];
  // 同時に動いた別の処理が先に作ったファイルも、あるべきものとして報告する。
  const planned = rest.writes.map(({ before }) => before.path);
  const files = Object.values(state)
    .filter(({ path }) => planned.includes(path))
    .map(({ path, bytes }): InitializedFile => {
      if (!written.includes(path)) return { path, status: 'unchanged' };
      return { path, status: bytes === undefined ? 'created' : 'updated' };
    });
  const git = await inspectGitSettings(cwd, env);
  // 改行の行を足すかを決められなかったときは、今の答えを使わない。実行した人だけの設定で保たれているのかもしれない。
  return { files, git: byteSettings ? git : { ...git, bytesPreserved: 'unverified' } };
}
