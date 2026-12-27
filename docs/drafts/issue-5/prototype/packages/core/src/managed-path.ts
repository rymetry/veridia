import {OperationError} from './operation-error.ts';
/** 誰が何のために書く場所か。tier1 は人間の判断の正本、tier2 は導出物、git は利用者と共有する Git の設定。 */
export type Area = 'tier1' | 'tier2' | 'git';
/** このツールが書いてよい場所。kind は型の区別だけに使い、実行時にはない。 */
export type ManagedPath = string & {readonly kind: 'ManagedPath'};
/** Windows で作れない名前も拒否する。片方の OS で作った成果物が、もう片方で取り出せなくなる。 */
const RESERVED = /\/(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|\/|$)|\.(\/|$)/i;
export function areaOf(text: string): Area | undefined {
  if (text === '.gitignore' || text === '.gitattributes' || text === 'qa/.gitattributes') return 'git';
  if (!/^qa(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/.test(text) || RESERVED.test(text)) return undefined;
  return /^qa\/generated(\/|$)/i.test(text) ? 'tier2' : 'tier1';
}
export const isManagedPath = (text: string): text is ManagedPath => areaOf(text) !== undefined;
export function managedPath(text: string): ManagedPath {
  if (!isManagedPath(text)) throw new OperationError('WORKSPACE_CONFLICT', `管理対象のパスではありません: ${text}`, {path: text});
  return text;
}
