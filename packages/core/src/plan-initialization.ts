import type { ChangeSet, FileChange, FileSnapshot } from './artifact-store.ts';
import type { AttributeSettings } from './git-state.ts';
import type { Setting } from './layout.ts';
import { OperationError } from './operation-error.ts';
import { isPrependable, prependMissingLines } from './prepend-lines.ts';

export type InitialState = {
  readonly ignore: FileSnapshot;
  readonly attributes: FileSnapshot;
  readonly artifactAttributes: FileSnapshot;
  readonly project: FileSnapshot;
};

/** ファイルに足す設定。 */
export type ApplicableSettings = {
  readonly ignore: readonly Setting[];
  readonly attributes: AttributeSettings;
};

/** 足すものがなければ今の内容のまま。ファイルも足すものもなければ、作らない。 */
function withSettings(before: FileSnapshot, settings: readonly Setting[]): readonly FileChange[] {
  const { path, bytes: existing = Buffer.of() } = before;
  if (!isPrependable(existing)) {
    throw new OperationError(
      'WORKSPACE_CONFLICT',
      `${path} が UTF-8 のテキストではないので、設定を足せません。`,
      { path },
    );
  }
  const bytes = prependMissingLines(existing, settings) ?? before.bytes;
  return bytes ? [{ before, bytes }] : [];
}

/**
 * 現在の内容だけから、あるべき内容を決める。入出力はしない。
 * 1つ目は .gitignore だけ。これを先に終えると、後の書き込みを強制終了しても、一時ファイルが Git に載らない。
 * 2つ目は、変更が要らないファイルも含めて全部。処理中に消されたり変えられたりしたことに気づくため。
 */
export function planInitialization(
  { ignore, attributes, artifactAttributes, project }: InitialState,
  settings: ApplicableSettings,
  projectFile: Uint8Array,
): readonly [ChangeSet, ChangeSet] {
  const first = withSettings(ignore, settings.ignore);
  const settled = first.map(({ before: { path }, bytes }) => ({ before: { path, bytes }, bytes }));
  return [
    { writes: first },
    {
      writes: [
        ...settled,
        ...withSettings(attributes, settings.attributes.collapse),
        ...withSettings(artifactAttributes, settings.attributes.bytes),
        { before: project, bytes: project.bytes ?? projectFile },
      ],
    },
  ];
}
