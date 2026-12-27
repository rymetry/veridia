import type {Change} from './artifact-store.ts';
import {GIT_ATTRIBUTES_LINES, GIT_IGNORE_LINES, PROJECT_FILE, TIER_DIRECTORIES} from './layout.ts';
import {managedPath} from './managed-path.ts';
import {prependMissingLines} from './prepend-lines.ts';
export type InitialState = {readonly attributes: Uint8Array | undefined; readonly ignore: Uint8Array | undefined; readonly project: Uint8Array | undefined};
/** 現在の内容だけから、必要な変更を決める。入出力はしない。 */
export function planInitialization(state: InitialState, projectFile: Uint8Array): Change[] {
  const changes: Change[] = TIER_DIRECTORIES.map((path) => ({kind: 'directory', path: managedPath(path)}));
  for (const [path, basedOn, lines] of [['.gitattributes', state.attributes, GIT_ATTRIBUTES_LINES], ['.gitignore', state.ignore, GIT_IGNORE_LINES]] as const) {
    const bytes = prependMissingLines(basedOn, lines);
    if (bytes) changes.push({kind: 'file', path: managedPath(path), bytes, basedOn});
  }
  if (!state.project) changes.push({kind: 'file', path: managedPath(PROJECT_FILE), bytes: projectFile, basedOn: undefined});
  return changes;
}
