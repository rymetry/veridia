import { openInitialStore } from './artifact-store.ts';
import {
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
  IGNORE_SETTINGS,
  PROJECT_FILE,
  STANDARD_DIRECTORIES,
} from './layout.ts';
import { managedPath, type ManagedPath } from './managed-path.ts';
import { interrupted } from './operation-error.ts';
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
  const { place, recorded = [], ignore, attributes } = (await readGitState(cwd, env)) ?? {};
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
  const settings = {
    ignore: ignore ?? IGNORE_SETTINGS.map(({ setting }) => setting),
    // 利用者が改行を決めているかもしれないので、改行の行は足さない。
    attributes: attributes ?? { collapse: ATTRIBUTE_SETTINGS, bytes: [] },
  };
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
  const git = place ? await inspectGitSettings(cwd, env, place) : UNVERIFIED;
  const { localFilesIgnored, generatedCollapsed, bytesPreserved } = UNVERIFIED;
  // 足してよいかを決められなかった設定は、効いていても、確かめられたとは言わない。
  return {
    files,
    git: {
      ...git,
      ...(ignore ? {} : { localFilesIgnored }),
      ...(attributes ? {} : { generatedCollapsed, bytesPreserved }),
    },
  };
}
