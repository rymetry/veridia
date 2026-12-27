import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {nodeFileOps, type FileOps} from './file-ops.ts';
import {TEMPORARY_PREFIX} from './layout.ts';
import {managedPath, type ManagedPath} from './managed-path.ts';
import {OperationError} from './operation-error.ts';

/** 読んだときの内容。bytes がなければ、そのファイルはなかった。 */
export type FileSnapshot = {readonly path: ManagedPath; readonly bytes: Uint8Array | undefined};
/** 一覧を取ったときの内容。ファイルの増減も、判断の根拠にできる。 */
export type DirectorySnapshot = {readonly path: ManagedPath; readonly files: readonly ManagedPath[]};
export type Snapshot = FileSnapshot | DirectorySnapshot;
export type ChangeSet = {
  /** 判断の根拠にした内容。書かないものも含める。1つでも変わっていれば何も書かない。 */
  readonly basis: readonly Snapshot[];
  readonly directories?: readonly ManagedPath[];
  readonly writes: readonly {readonly path: ManagedPath; readonly bytes: Uint8Array}[];
};
export interface ArtifactStore {
  read(path: ManagedPath): Promise<FileSnapshot>;
  list(directory: ManagedPath): Promise<DirectorySnapshot>;
  apply(changeSet: ChangeSet): Promise<void>;
}

export const openArtifactStore = (cwd: string): Promise<ArtifactStore> => createArtifactStore(cwd, nodeFileOps);

export async function createArtifactStore(cwd: string, ops: FileOps): Promise<ArtifactStore> {
  const root = await ops.resolve(cwd);

  async function expectKind(path: string, wanted: 'file' | 'directory'): Promise<'absent' | 'present'> {
    const segments = path.split('/');
    for (let end = 1; end <= segments.length; end++) {
      const current = segments.slice(0, end).join('/');
      const {kind} = await ops.kind(join(root, current));
      if (kind === 'absent') return 'absent';
      const expected = end === segments.length ? wanted : 'directory';
      if (kind !== expected) throw new OperationError('WORKSPACE_CONFLICT', `${current} が通常の${expected === 'file' ? 'ファイル' : 'ディレクトリ'}ではありません。`, {path: current});
    }
    return 'present';
  }
  async function read(path: ManagedPath): Promise<FileSnapshot> {
    return {path, bytes: (await expectKind(path, 'file')) === 'absent' ? undefined : await ops.read(join(root, path))};
  }
  async function makeDirectories(path: string): Promise<void> {
    const segments = path.split('/');
    for (let end = 1; end <= segments.length; end++) {
      const current = segments.slice(0, end).join('/');
      if ((await expectKind(current, 'directory')) === 'absent') {
        await ops.makeDirectory(join(root, current));
        await expectKind(current, 'directory');
      }
    }
  }
  async function list(directory: ManagedPath): Promise<DirectorySnapshot> {
    if ((await expectKind(directory, 'directory')) === 'absent') return {path: directory, files: []};
    const names = (await ops.names(join(root, directory))).filter((name) => !name.startsWith('.')).sort();
    const files = names.map((name) => managedPath(`${directory}/${name}`));
    for (const file of files) await expectKind(file, 'file');
    return {path: directory, files};
  }
  async function isUnchanged(snapshot: Snapshot): Promise<boolean> {
    if ('files' in snapshot) return (await list(snapshot.path)).files.join('\n') === snapshot.files.join('\n');
    const {bytes} = await read(snapshot.path);
    return bytes === undefined || snapshot.bytes === undefined ? bytes === snapshot.bytes : Buffer.from(bytes).equals(snapshot.bytes);
  }
  async function assertUnchanged(snapshot: Snapshot): Promise<void> {
    const {path} = snapshot;
    if (!(await isUnchanged(snapshot))) throw new OperationError('WORKSPACE_CONFLICT', `${path} が処理中に変更されました。`, {path});
  }

  return {
    read,
    list,
    async apply({basis, directories = [], writes}) {
      const known = new Map(basis.flatMap((snapshot) => ('files' in snapshot ? [] : [[snapshot.path, snapshot]])));
      // Windows と macOS は大文字と小文字を区別しない。
      if (new Set(writes.map(({path}) => path.toLowerCase())).size !== writes.length) throw new Error('同じファイルへの書き込みが重複しています。');
      const planned = writes.map(({path, bytes}) => {
        const snapshot = known.get(path);
        if (!snapshot) throw new Error(`${path} を読まずに書こうとしました。`);
        return {path, bytes, snapshot, temporary: join(root, path, '..', `${TEMPORARY_PREFIX}${randomUUID()}`)};
      });
      for (const snapshot of basis) await assertUnchanged(snapshot);
      for (const directory of directories) await expectKind(directory, 'directory');

      const applied: string[] = [];
      try {
        for (const directory of [...directories, ...writes.map(({path}) => path.split('/').slice(0, -1).join('/')).filter(Boolean)]) await makeDirectories(directory);
        for (const {path, bytes, temporary} of planned) await ops.writeNew(temporary, bytes, (await ops.kind(join(root, path))).mode);
        for (const snapshot of basis) await assertUnchanged(snapshot);
        for (const {path, snapshot, temporary} of planned) {
          await assertUnchanged(snapshot);
          await ops.rename(temporary, join(root, path));
          applied.push(path);
        }
      } catch (cause) {
        const removals = await Promise.allSettled(planned.map(({temporary}) => ops.remove(temporary)));
        const leftovers = planned.filter((_, index) => removals[index]?.status === 'rejected').map(({temporary}) => temporary);
        const [code, message, details] = cause instanceof OperationError ? [cause.code, cause.message, cause.details] as const : ['WRITE_FAILED', '変更を書き込めませんでした。', {}] as const;
        throw new OperationError(code, message, {...details, applied, leftovers}, {cause});
      }
    },
  };
}
