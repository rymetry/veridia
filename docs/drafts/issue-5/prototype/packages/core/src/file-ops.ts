import {lstat, mkdir, open, readdir, readFile, realpath, rename, rm} from 'node:fs/promises';
export type EntryKind = 'absent' | 'file' | 'directory' | 'other';
/** ファイル操作の差し替え口。障害注入のテストだけが別の実装を渡す。 */
export interface FileOps {
  resolve(path: string): Promise<string>;
  kind(path: string): Promise<{kind: EntryKind; mode: number | undefined}>;
  read(path: string): Promise<Uint8Array>;
  names(directory: string): Promise<string[]>;
  makeDirectory(path: string): Promise<void>;
  /** mode がなければ umask に任せる。 */
  writeNew(path: string, bytes: Uint8Array, mode: number | undefined): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}
export const nodeFileOps: FileOps = {
  resolve: (path) => realpath(path),
  async kind(path) {
    try {
      const stats = await lstat(path);
      return {kind: stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : 'other', mode: stats.mode & 0o777};
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {kind: 'absent', mode: undefined};
      throw error;
    }
  },
  read: (path) => readFile(path),
  names: (directory) => readdir(directory),
  makeDirectory: async (path) => {
    try {
      await mkdir(path);
    } catch (error) {
      // 別の処理が先に作った場合。種類は呼び出し側が確かめる。
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
  },
  async writeNew(path, bytes, mode) {
    const handle = await open(path, 'wx');
    try {
      await handle.writeFile(bytes);
      if (mode !== undefined) await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  rename: (from, to) => rename(from, to),
  remove: (path) => rm(path, {force: true}),
};
