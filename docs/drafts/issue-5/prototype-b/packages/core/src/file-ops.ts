import {lstat, mkdir, open, readdir, readFile, rename, rm} from 'node:fs/promises';
export type EntryKind = 'absent' | 'file' | 'directory' | 'other';
/** ファイル操作の差し替え口。障害注入のテストだけが別の実装を渡す。 */
export interface FileOps {
  kind(path: string): Promise<{kind: EntryKind; mode: number}>;
  read(path: string): Promise<Uint8Array>;
  names(directory: string): Promise<string[]>;
  makeDirectory(path: string): Promise<void>;
  writeNew(path: string, bytes: Uint8Array, mode: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}
export const nodeFileOps: FileOps = {
  async kind(path) {
    try {
      const stats = await lstat(path);
      return {kind: stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : 'other', mode: stats.mode & 0o777};
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {kind: 'absent', mode: 0o666};
      throw error;
    }
  },
  read: (path) => readFile(path),
  names: (directory) => readdir(directory),
  makeDirectory: async (path) => { await mkdir(path); },
  async writeNew(path, bytes, mode) {
    const handle = await open(path, 'wx', mode);
    try {
      await handle.writeFile(bytes);
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  rename: (from, to) => rename(from, to),
  remove: (path) => rm(path, {force: true}),
};
