import { openInitialStore } from './artifact-store.ts';
import {
  createGitRunner,
  inspectGitSettings,
  UNVERIFIED,
  type Environment,
  type GitSettings,
} from './git-settings.ts';
import {
  assertNotRecorded,
  assertStandardNames,
  assertVisible,
  readGitState,
} from './git-state.ts';
import {
  ARTIFACT_ATTRIBUTES_FILE,
  ARTIFACT_DIRECTORIES,
  ATTRIBUTE_SETTINGS,
  ATTRIBUTES_FILE,
  IGNORE_FILE,
  PROJECT_FILE,
  STANDARD_DIRECTORIES,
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
  // 待っている間に env が書き換えられても、呼び出したときの内容で動かす。
  const git = createGitRunner(cwd, env);
  const store = await openInitialStore(cwd);
  const found = await readGitState(git, store.isWorkspace);
  // worktree では、.git はファイルになる。
  const repository = found ? undefined : await store.findUpward('.git');
  if (repository !== undefined) {
    // 何が記録されているか分からないまま書くと、記録された内容を失うことがある。
    throw new OperationError(
      'WORKSPACE_CONFLICT',
      `${repository} がありますが、Git に問い合わせられません。git status が動くようにしてから、もう一度実行してください。`,
    );
  }
  const { place, recorded = [], attributes } = found ?? {};
  if (place?.ignoresCase) assertStandardNames(recorded);
  const state: InitialState = {
    ignore: await store.read(managedPath(IGNORE_FILE)),
    attributes: await store.read(managedPath(ATTRIBUTES_FILE)),
    artifactAttributes: await store.read(managedPath(ARTIFACT_ATTRIBUTES_FILE)),
    project: await store.read(managedPath(PROJECT_FILE)),
  };
  const missingFiles = Object.values(state).filter(({ bytes }) => bytes === undefined);
  assertNotRecorded(recorded, (path) =>
    missingFiles.some((file) => `${path}/`.startsWith(`${file.path}/`)),
  );
  // 2段目が必ず止まる状態なら、1段目も書かない。
  for (const directory of STANDARD_DIRECTORIES) {
    if (await store.hasDirectory(directory)) continue;
    assertNotRecorded(recorded, (path) => path === directory);
  }
  // 利用者が改行を決めているかもしれないので、分からないときは改行の行を足さない。
  const settings = attributes ?? { collapse: ATTRIBUTE_SETTINGS, bytes: [] };
  const [first, rest] = planInitialization(state, settings, projectFile);
  assertVisible(
    recorded,
    [...first.writes, ...rest.writes]
      .filter(({ before, bytes }) => before.bytes !== bytes)
      .map(({ before }) => before.path),
  );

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
  const inspected = place ? await inspectGitSettings(git, place) : UNVERIFIED;
  if (attributes) return { files, git: inspected };
  // 足してよいかを決められなかった設定は、効いていても、確かめられたとは言わない。
  const { generatedCollapsed, bytesPreserved } = UNVERIFIED;
  return { files, git: { ...inspected, generatedCollapsed, bytesPreserved } };
}
