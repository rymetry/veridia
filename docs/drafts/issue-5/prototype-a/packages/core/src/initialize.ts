import {artifactPath, gitArtifactStore} from './artifact-store.ts';
import {GIT_ATTRIBUTES_LINES, GIT_IGNORE_LINES, PROJECT_FILE, TIER_DIRECTORIES} from './layout.ts';
import {prependMissingLines} from './prepend-lines.ts';
import type {WorkspaceFiles} from './workspace-files.ts';
export type EntryStatus = 'created' | 'updated' | 'unchanged';
export type InitializeReport = {readonly entries: readonly {readonly path: string; readonly status: EntryStatus}[]};

export async function initializeWorkspace(files: WorkspaceFiles, projectFile: Uint8Array): Promise<InitializeReport> {
  const store = gitArtifactStore(files);
  // 種類の衝突は、最初の書き込みより前にすべて見つける。
  const attributes = await files.read('.gitattributes');
  const ignore = await files.read('.gitignore');
  const project = await store.read(artifactPath(PROJECT_FILE));
  for (const directory of TIER_DIRECTORIES) await files.list(directory);

  const entries: {path: string; status: EntryStatus}[] = [];
  for (const path of TIER_DIRECTORIES) entries.push({path, status: (await files.ensureDirectory(path)) ? 'created' : 'unchanged'});
  for (const [path, existing, lines] of [['.gitattributes', attributes, GIT_ATTRIBUTES_LINES], ['.gitignore', ignore, GIT_IGNORE_LINES]] as const) {
    const next = prependMissingLines(existing, lines);
    if (next) await files.replace(path, next);
    entries.push({path, status: next ? (existing ? 'updated' : 'created') : 'unchanged'});
  }
  // 最後に置く。このファイルがあれば、初期化は終わっている。
  if (!project) await store.write(artifactPath(PROJECT_FILE), projectFile);
  entries.push({path: PROJECT_FILE, status: project ? 'unchanged' : 'created'});
  return {entries};
}
