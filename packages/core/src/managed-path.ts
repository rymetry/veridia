import {
  ARTIFACT_ATTRIBUTES_FILE,
  ARTIFACT_DIRECTORIES,
  ATTRIBUTES_FILE,
  IGNORE_FILE,
  PROJECT_FILE,
  type ArtifactDirectory,
} from './layout.ts';
import { OperationError } from './operation-error.ts';

/** このツールが読み書きしてよいファイル。kind は型の区別だけに使い、実行時にはない。 */
export type ManagedPath = string & { readonly kind: 'ManagedPath' };

const SINGLE_FILES: readonly string[] = [
  IGNORE_FILE,
  ATTRIBUTES_FILE,
  ARTIFACT_ATTRIBUTES_FILE,
  PROJECT_FILE,
];
const NAME = /^[a-z0-9][a-z0-9._-]*$/i;
/** Windows で作れない名前。片方の OS で作った成果物が、もう片方で取り出せなくなるのを防ぐ。 */
const UNPORTABLE_NAME = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)|\.$/i;

export function managedPathKey(path: string): string {
  // mutator-disable-next-line MethodExpression: 管理パスは ASCII のため、大文字にそろえても重複判定は変わらない。
  return path.toLowerCase();
}

/** 成果物のファイルなら、その置き場所。 */
export function directoryOf(path: string): ArtifactDirectory | undefined {
  return ARTIFACT_DIRECTORIES.find((directory) => {
    const name = path.slice(directory.length + 1);
    return path === `${directory}/${name}` && NAME.test(name) && !UNPORTABLE_NAME.test(name);
  });
}

export function isManagedPath(text: string): text is ManagedPath {
  return SINGLE_FILES.includes(text) || directoryOf(text) !== undefined;
}

export function managedPath(text: string): ManagedPath {
  if (!isManagedPath(text)) {
    throw new OperationError('WORKSPACE_CONFLICT', `管理対象のパスではありません: ${text}`, {
      path: text,
    });
  }
  return text;
}
