import type {ChangeSet, FileSnapshot} from './artifact-store.ts';
import {ARTIFACT_ATTRIBUTE_SETTINGS, ATTRIBUTE_SETTINGS, IGNORE_SETTINGS, type Setting} from './layout.ts';
import {OperationError} from './operation-error.ts';
import {isPrependable, prependMissingLines} from './prepend-lines.ts';
export type InitialState = {readonly ignore: FileSnapshot; readonly attributes: FileSnapshot; readonly artifactAttributes: FileSnapshot; readonly project: FileSnapshot};
/**
 * 現在の内容だけから、必要な変更を決める。入出力はしない。
 * 1つ目は .gitignore だけ。これを先に終えると、後の書き込みが強制終了しても、一時ファイルが Git に載らない。
 */
export function planInitialization({ignore, attributes, artifactAttributes, project}: InitialState, projectFile: Uint8Array): readonly [ChangeSet, ChangeSet] {
  const settings = (before: FileSnapshot, wanted: readonly Setting[]): ChangeSet['writes'] => {
    if (!isPrependable(before.bytes)) throw new OperationError('WORKSPACE_CONFLICT', `${before.path} が UTF-8 のテキストではないので、設定を足せません。`, {path: before.path});
    const bytes = prependMissingLines(before.bytes, wanted);
    return bytes === undefined ? [] : [{before, bytes}];
  };
  return [
    {writes: settings(ignore, IGNORE_SETTINGS)},
    {writes: [
      ...settings(attributes, ATTRIBUTE_SETTINGS),
      ...settings(artifactAttributes, ARTIFACT_ATTRIBUTE_SETTINGS),
      ...(project.bytes === undefined ? [{before: project, bytes: projectFile}] : []),
    ]},
  ];
}
