import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {nodeFileOps, type FileOps} from './file-ops.ts';
import {TEMPORARY_PREFIX} from './layout.ts';
import {areaOf, isManagedPath, type Area, type ManagedPath} from './managed-path.ts';
import {OperationError} from './operation-error.ts';

/** 読んだときの内容。bytes がなければ、そのファイルはなかった。 */
export type FileSnapshot = {readonly path: ManagedPath; readonly bytes: Uint8Array | undefined};
/** 一覧を取ったときの内容。unexpected は、名前や種類が規則に合わないもの。 */
export type DirectorySnapshot = {readonly path: ManagedPath; readonly files: readonly ManagedPath[]; readonly unexpected: readonly string[]};
export type Snapshot = FileSnapshot | DirectorySnapshot;
export type ChangeSet = {
  /** before は、読んだときの内容。今の内容と違えば書かない。 */
  readonly writes: readonly {readonly before: FileSnapshot; readonly bytes: Uint8Array}[];
  /** 書かないが、変わっていたら書き込みをやめたいもの。 */
  readonly basis?: readonly Snapshot[];
};
/** 読むだけの入口。検査はこの型だけを受け取る。作業ツリーのほかに、コミットの内容も同じ形で読めるようにするため。 */
export interface ArtifactReader {
  read(path: ManagedPath): Promise<FileSnapshot>;
  list(directory: ManagedPath): Promise<DirectorySnapshot>;
}
export interface ArtifactStore extends ArtifactReader {
  apply(changeSet: ChangeSet): Promise<void>;
}
interface InitialStore extends ArtifactStore {
  apply(changeSet: ChangeSet, directories?: readonly ManagedPath[]): Promise<void>;
}

export const openArtifactReader = (cwd: string): Promise<ArtifactReader> => createArtifactStore(cwd, nodeFileOps, []);
/** 書けるのは area の中だけ。人間の正本を書くコマンドと、導出物を書くコマンドを取り違えない。 */
export const openArtifactStore = (cwd: string, area: 'tier1' | 'tier2'): Promise<ArtifactStore> => createArtifactStore(cwd, nodeFileOps, [area]);
/** 初期化だけが使う。core の外には公開しない。 */
export const openInitialStore = (cwd: string): Promise<InitialStore> => createArtifactStore(cwd, nodeFileOps, ['git', 'tier1']);

const same = (one: Uint8Array | undefined, other: Uint8Array | undefined) => (one === undefined || other === undefined ? one === other : Buffer.from(one).equals(other));
const entries = ({files, unexpected}: DirectorySnapshot) => [...files, '', ...unexpected].join('\n');

export async function createArtifactStore(cwd: string, ops: FileOps, areas: readonly Area[]): Promise<InitialStore> {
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
  async function list(directory: ManagedPath): Promise<DirectorySnapshot> {
    if ((await expectKind(directory, 'directory')) === 'absent') return {path: directory, files: [], unexpected: []};
    const files: ManagedPath[] = [];
    const unexpected: string[] = [];
    for (const name of (await ops.names(join(root, directory))).filter((text) => !text.startsWith('.')).sort()) {
      const path = `${directory}/${name}`;
      if (isManagedPath(path) && (await ops.kind(join(root, path))).kind === 'file') files.push(path);
      else unexpected.push(path);
    }
    return {path: directory, files, unexpected};
  }
  async function makeDirectories(path: string, created: string[]): Promise<void> {
    const segments = path.split('/');
    for (let end = 1; end <= segments.length; end++) {
      const current = segments.slice(0, end).join('/');
      if ((await expectKind(current, 'directory')) === 'absent') {
        if (await ops.makeDirectory(join(root, current))) created.push(current);
        await expectKind(current, 'directory');
      }
    }
  }
  /** wanted と同じ内容にすでになっていれば、目的は果たされているので衝突ではない。 */
  async function assertUnchanged(snapshot: Snapshot, wanted?: Uint8Array): Promise<void> {
    const {path} = snapshot;
    if ('files' in snapshot) {
      if (entries(await list(path)) === entries(snapshot)) return;
    } else {
      const {bytes} = await read(path);
      if (same(bytes, snapshot.bytes) || (wanted !== undefined && same(bytes, wanted))) return;
    }
    throw new OperationError('WORKSPACE_CONFLICT', `${path} が処理中に変更されました。`, {path});
  }

  return {
    read,
    list,
    async apply({writes, basis = []}, directories = []) {
      for (const {before: {path}} of writes) {
        if (!areas.some((area) => area === areaOf(path))) throw new Error(`${path} は、このコマンドが書いてよい場所ではありません。`);
      }
      // Windows と macOS は大文字と小文字を区別しない。
      if (new Set(writes.map(({before}) => before.path.toLowerCase())).size !== writes.length) throw new Error('同じファイルへの書き込みが重複しています。');
      const planned = writes.map(({before, bytes}) => ({before, bytes, target: join(root, before.path), temporary: join(root, before.path, '..', `${TEMPORARY_PREFIX}${randomUUID()}`)}));
      const assertAllUnchanged = async () => {
        for (const snapshot of basis) await assertUnchanged(snapshot);
        for (const {before, bytes} of planned) await assertUnchanged(before, bytes);
      };
      await assertAllUnchanged();
      for (const directory of directories) await expectKind(directory, 'directory');

      const applied: string[] = [];
      const created: string[] = [];
      try {
        const parents = writes.map(({before}) => before.path.split('/').slice(0, -1).join('/')).filter(Boolean);
        for (const directory of [...directories, ...parents]) await makeDirectories(directory, created);
        for (const {bytes, target, temporary} of planned) await ops.writeNew(temporary, bytes, (await ops.kind(target)).attributes);
        await assertAllUnchanged();
        for (const {before, bytes, target, temporary} of planned) {
          await assertUnchanged(before, bytes);
          await ops.rename(temporary, target);
          applied.push(before.path);
        }
      } catch (cause) {
        const removals = await Promise.allSettled(planned.map(({temporary}) => ops.remove(temporary)));
        const leftovers = planned.filter((_, index) => removals[index]?.status === 'rejected').map(({temporary}) => temporary);
        // 自分が作った空のディレクトリだけを、深いほうから消す。
        for (const directory of created.reverse()) await ops.removeEmptyDirectory(join(root, directory));
        const [code, message, details] = cause instanceof OperationError ? [cause.code, cause.message, cause.details] as const : ['WRITE_FAILED', '変更を書き込めませんでした。', {}] as const;
        throw new OperationError(code, message, {...details, applied, leftovers}, {cause});
      }
    },
  };
}
