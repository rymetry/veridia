import type { Dirent } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export type Files = Readonly<Record<string, string | Uint8Array>>;

/** 一時ディレクトリの場所には、リンクや Windows の短い名前が混ざることがある。 */
export async function emptyWorkspace(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), 'workspace-')));
}

export async function workspaceWith(files: Files): Promise<string> {
  const root = await emptyWorkspace();
  await put(root, files);
  return root;
}

export async function put(root: string, files: Files): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

async function contentOf(entry: Dirent, path: string): Promise<string | null> {
  if (entry.isSymbolicLink()) return readlink(path);
  return entry.isDirectory() ? null : readFile(path, 'utf8');
}

/** .git を除く、作業場所のすべて。ファイルは中身、リンクはその先、ディレクトリは null。残骸や余計なディレクトリを見逃さないため。 */
export async function everything(root: string): Promise<Record<string, string | null>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const paths = entries.map((entry) => {
    const absolute = join(entry.parentPath, entry.name);
    return { entry, absolute, path: absolute.slice(root.length + 1).replaceAll('\\', '/') };
  });
  const found = await Promise.all(
    paths
      .filter(({ path }) => path.split('/')[0] !== '.git')
      .map(async ({ entry, absolute, path }) => [path, await contentOf(entry, absolute)] as const),
  );
  return Object.fromEntries(found.sort(([one], [other]) => (one < other ? -1 : 1)));
}
