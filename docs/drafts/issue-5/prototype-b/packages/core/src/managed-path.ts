import {OperationError} from './operation-error.ts';
declare const validated: unique symbol;
/** このツールが書いてよい場所。成果物 (qa/) と、Git の設定2つだけ。 */
export type ManagedPath = string & {readonly [validated]: true};
export function managedPath(text: string): ManagedPath {
  if (text !== '.gitignore' && text !== '.gitattributes' && !/^qa(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/.test(text)) {
    throw new OperationError('WORKSPACE_CONFLICT', `管理対象のパスではありません: ${text}`, {path: text});
  }
  return text as ManagedPath;
}
