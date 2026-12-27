import type {ChangeSet, FileSnapshot} from './artifact-store.ts';
import {GIT_ATTRIBUTES_LINES, GIT_IGNORE_LINES, PROJECT_FILE, TIER_DIRECTORIES} from './layout.ts';
import {managedPath} from './managed-path.ts';
import {prependMissingLines} from './prepend-lines.ts';
export const initializedFiles = () => ({ignore: managedPath('.gitignore'), attributes: managedPath('.gitattributes'), project: managedPath(PROJECT_FILE)});
export type InitialState = {readonly ignore: FileSnapshot; readonly attributes: FileSnapshot; readonly project: FileSnapshot};
/** 現在の内容だけから、必要な変更を決める。入出力はしない。 */
export function planInitialization({ignore, attributes, project}: InitialState, projectFile: Uint8Array): ChangeSet {
  // .gitignore を最初に置く。後の書き込みが強制終了しても、一時ファイルが Git に載らない。
  const wanted = [
    {path: ignore.path, bytes: prependMissingLines(ignore.bytes, GIT_IGNORE_LINES)},
    {path: attributes.path, bytes: prependMissingLines(attributes.bytes, GIT_ATTRIBUTES_LINES)},
    {path: project.path, bytes: project.bytes === undefined ? projectFile : undefined},
  ];
  return {
    basis: [ignore, attributes, project],
    directories: TIER_DIRECTORIES.map((path) => managedPath(path)),
    writes: wanted.flatMap(({path, bytes}) => (bytes === undefined ? [] : [{path, bytes}])),
  };
}
