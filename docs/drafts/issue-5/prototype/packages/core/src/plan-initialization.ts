import type {ChangeSet, FileSnapshot} from './artifact-store.ts';
import {ATTRIBUTE_SETTINGS, IGNORE_SETTINGS, type Setting} from './layout.ts';
import {OperationError} from './operation-error.ts';
import {isPrependable, prependMissingLines} from './prepend-lines.ts';
export type InitialState = {readonly ignore: FileSnapshot; readonly attributes: FileSnapshot; readonly artifactAttributes: FileSnapshot; readonly project: FileSnapshot; readonly byteSettings: readonly Setting[]};
/**
 * 現在の内容だけから、あるべき内容を決める。入出力はしない。
 * 1つ目は .gitignore だけ。これを先に終えると、後の書き込みが強制終了しても、一時ファイルが Git に載らない。
 * 2つ目は、変更が要らないファイルも含めて全部。処理中に消されたり変えられたりしたことに気づくため。
 */
export function planInitialization({ignore, attributes, artifactAttributes, project, byteSettings}: InitialState, projectFile: Uint8Array): readonly [ChangeSet, ChangeSet] {
  /** 足すものがなければ今の内容のまま。ファイルも足すものもなければ、作らない。 */
  const settings = (before: FileSnapshot, wanted: readonly Setting[]): ChangeSet['writes'] => {
    if (!isPrependable(before.bytes)) throw new OperationError('WORKSPACE_CONFLICT', `${before.path} が UTF-8 のテキストではないので、設定を足せません。`, {path: before.path});
    const bytes = prependMissingLines(before.bytes, wanted) ?? before.bytes;
    return bytes === undefined ? [] : [{before, bytes}];
  };
  const first = settings(ignore, IGNORE_SETTINGS);
  return [
    {writes: first},
    {writes: [
      ...first.map(({before: {path}, bytes}) => ({before: {path, bytes}, bytes})),
      ...settings(attributes, ATTRIBUTE_SETTINGS),
      ...settings(artifactAttributes, byteSettings),
      {before: project, bytes: project.bytes ?? projectFile},
    ]},
  ];
}
