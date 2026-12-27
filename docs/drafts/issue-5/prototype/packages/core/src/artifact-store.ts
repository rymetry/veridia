import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {nodeFileOps, type FileOps} from './file-ops.ts';
import {TEMPORARY_PREFIX, type ArtifactDirectory} from './layout.ts';
import {directoryOf, isManagedPath, type ManagedPath} from './managed-path.ts';
import {OperationError} from './operation-error.ts';

/** 読んだときの内容。bytes がなければ、そのファイルはなかった。 */
export type FileSnapshot = {readonly path: ManagedPath; readonly bytes: Uint8Array | undefined};
/** 一覧を取ったときの内容。unexpected は、名前や種類が規則に合わないもの。 */
export type DirectorySnapshot = {readonly path: ArtifactDirectory; readonly files: readonly ManagedPath[]; readonly unexpected: readonly string[]};
export type Snapshot = FileSnapshot | DirectorySnapshot;
export type ChangeSet = {
  /** before は、読んだときの内容。今の内容が before でも bytes でもなければ、何も書かない。 */
  readonly writes: readonly {readonly before: FileSnapshot; readonly bytes: Uint8Array}[];
  /** 書かないが、変わっていたら書き込みをやめたいもの。 */
  readonly basis?: readonly Snapshot[];
};
/** 読むだけの入口。検査はこの型だけを受け取る。作業ツリーのほかに、コミットの内容も同じ形で読めるようにするため。 */
export interface ArtifactReader {
  read(path: ManagedPath): Promise<FileSnapshot>;
  list(directory: ArtifactDirectory): Promise<DirectorySnapshot>;
}
export interface ArtifactStore extends ArtifactReader {
  /** 置き換えたファイルを返す。すでに bytes と同じ内容だったものは、触らないので含まない。 */
  apply(changeSet: ChangeSet): Promise<readonly ManagedPath[]>;
}
interface InitialStore extends ArtifactStore {
  apply(changeSet: ChangeSet, directories?: readonly ArtifactDirectory[]): Promise<readonly ManagedPath[]>;
}

export const openArtifactReader = (cwd: string): Promise<ArtifactReader> => createArtifactStore(cwd, nodeFileOps, () => false);
/** 書けるのは directories の直下のファイルだけ。開いてよいのは、コマンドを起動する側だけ（Lint で検査する）。 */
export const openArtifactStore = (cwd: string, directories: readonly ArtifactDirectory[]): Promise<ArtifactStore> =>
  createArtifactStore(cwd, nodeFileOps, (path) => directories.some((directory) => directory === directoryOf(path)));
/** 初期化だけが使う。core の外には公開しない。 */
export const openInitialStore = (cwd: string): Promise<InitialStore> => createArtifactStore(cwd, nodeFileOps, (path) => directoryOf(path) === undefined);

const same = (one: Uint8Array | undefined, other: Uint8Array | undefined) => (one === undefined || other === undefined ? one === other : Buffer.from(one).equals(other));
const entries = ({files, unexpected}: DirectorySnapshot) => [...files, '', ...unexpected].join('\n');

export async function createArtifactStore(cwd: string, ops: FileOps, writable: (path: ManagedPath) => boolean): Promise<InitialStore> {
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
  async function list(directory: ArtifactDirectory): Promise<DirectorySnapshot> {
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
  const conflict = (path: string) => new OperationError('WORKSPACE_CONFLICT', `${path} が処理中に変更されました。`, {path});
  async function assertBasis(basis: readonly Snapshot[]): Promise<void> {
    for (const snapshot of basis) {
      const unchanged = 'files' in snapshot ? entries(await list(snapshot.path)) === entries(snapshot) : same((await read(snapshot.path)).bytes, snapshot.bytes);
      if (!unchanged) throw conflict(snapshot.path);
    }
  }
  /** 置き換えが要るか。すでに目的の内容なら、誰が書いたものでも触らない。権限も含めて残す。 */
  async function needsWrite({before, bytes}: ChangeSet['writes'][number]): Promise<boolean> {
    const current = (await read(before.path)).bytes;
    if (same(current, bytes)) return false;
    if (same(current, before.bytes)) return true;
    throw conflict(before.path);
  }

  return {
    read,
    list,
    async apply({writes, basis = []}, directories = []) {
      for (const {before: {path}} of writes) {
        if (!writable(path)) throw new Error(`${path} は、このコマンドが書いてよい場所ではありません。`);
      }
      // Windows と macOS は大文字と小文字を区別しない。
      if (new Set(writes.map(({before}) => before.path.toLowerCase())).size !== writes.length) throw new Error('同じファイルへの書き込みが重複しています。');
      await assertBasis(basis);
      const staged: {write: ChangeSet['writes'][number]; target: string; temporary: string}[] = [];
      for (const write of writes) {
        const target = join(root, write.before.path);
        if (await needsWrite(write)) staged.push({write, target, temporary: join(target, '..', `${TEMPORARY_PREFIX}${randomUUID()}`)});
      }
      for (const directory of directories) await expectKind(directory, 'directory');

      const applied: ManagedPath[] = [];
      const created: string[] = [];
      try {
        const parents = staged.map(({write}) => write.before.path.split('/').slice(0, -1).join('/')).filter(Boolean);
        for (const directory of [...directories, ...parents]) await makeDirectories(directory, created);
        for (const {write, target, temporary} of staged) await ops.writeNew(temporary, write.bytes, (await ops.kind(target)).attributes);
        await assertBasis(basis);
        for (const write of writes) await needsWrite(write);
        for (const {write, target, temporary} of staged) {
          if (await needsWrite(write)) {
            await ops.rename(temporary, target);
            applied.push(write.before.path);
          } else {
            await ops.remove(temporary);
          }
        }
        return applied;
      } catch (cause) {
        const leftovers: string[] = [];
        const attempt = async (path: string, remove: (path: string) => Promise<void>) => {
          // 後始末の失敗で、元のエラーを隠さない。残りの後始末も止めない。
          await remove(path).catch(() => leftovers.push(path));
        };
        for (const {temporary} of staged) await attempt(temporary, ops.remove);
        // 自分が作った空のディレクトリだけを、深いほうから消す。
        for (const directory of created.reverse()) await attempt(join(root, directory), ops.removeEmptyDirectory);
        const [code, message, details] = cause instanceof OperationError ? [cause.code, cause.message, cause.details] as const : ['WRITE_FAILED', '変更を書き込めませんでした。', {}] as const;
        throw new OperationError(code, message, {...details, applied, leftovers}, {cause});
      }
    },
  };
}
