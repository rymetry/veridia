import {ARTIFACT_DIRECTORIES, GIT_FILES, PROJECT_FILE, type ArtifactDirectory} from './layout.ts';
import {OperationError} from './operation-error.ts';
/** このツールが読み書きしてよいファイル。kind は型の区別だけに使い、実行時にはない。 */
export type ManagedPath = string & {readonly kind: 'ManagedPath'};
/** Windows で作れない名前も拒否する。片方の OS で作った成果物が、もう片方で取り出せなくなる。 */
const NAME = /^(?!(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$))[a-z0-9]([a-z0-9._-]*[a-z0-9_-])?$/i;
const SHARED: readonly string[] = [...GIT_FILES, PROJECT_FILE];
/** 成果物のファイルなら、その置き場所。 */
export const directoryOf = (path: string): ArtifactDirectory | undefined => ARTIFACT_DIRECTORIES.find((directory) => path.startsWith(`${directory}/`) && NAME.test(path.slice(directory.length + 1)));
export const isManagedPath = (text: string): text is ManagedPath => SHARED.includes(text) || directoryOf(text) !== undefined;
export function managedPath(text: string): ManagedPath {
  if (!isManagedPath(text)) throw new OperationError('WORKSPACE_CONFLICT', `管理対象のパスではありません: ${text}`, {path: text});
  return text;
}
