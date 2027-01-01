import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const cache = join(root, 'node_modules', '.cache', 'solver-archives');

export async function lockedSolverArchives(lockfile = join(root, 'pnpm-lock.yaml')) {
  const { parseAllDocuments } = createRequire(join(root, 'packages/core/package.json'))('yaml');
  // pnpm は、pnpm 自身の版を先頭の文書に、プロジェクトの依存を最後の文書に書く。
  const documents = parseAllDocuments(await readFile(lockfile, 'utf8'));
  for (const { errors } of documents) if (errors.length > 0) throw errors[0];
  const lock = documents.at(-1).toJS();
  const versions = new Map<string, string>([
    ['z3-solver', lock.importers['.'].devDependencies['z3-solver'].version],
  ]);
  const archives = [];
  for (const [name, version] of versions) {
    const id = `${name}@${version}`;
    const integrity: string = lock.packages[id].resolution.integrity;
    const url = `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`;
    archives.push({ name, version, url, integrity });
    const dependencies: Record<string, string> = lock.snapshots[id].dependencies ?? {};
    for (const [dependency, required] of Object.entries(dependencies)) {
      if (versions.has(dependency) && versions.get(dependency) !== required) {
        throw new Error(`${dependency} に複数バージョンの指定があります。`);
      }
      versions.set(dependency, required);
    }
  }
  return archives;
}

export async function readSolverArchives(): Promise<ReadonlyMap<string, Buffer>> {
  const result = new Map<string, Buffer>();
  await mkdir(cache, { recursive: true });
  for (const { name, version, url, integrity } of await lockedSolverArchives()) {
    const file = join(cache, `${name}-${version}.tgz`);
    const local = await readFile(file).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    let bytes = local;
    if (!bytes) {
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
      if (response.status !== 200) throw new Error(`${url} HTTP ${response.status}`);
      bytes = Buffer.from(await response.arrayBuffer());
    }
    if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== integrity) {
      throw new Error(`${file} が pnpm-lock.yaml と一致しません。`);
    }
    if (!local) {
      const temporary = `${file}.${randomUUID()}`;
      await writeFile(temporary, bytes);
      await rename(temporary, file);
    }
    result.set(url, bytes);
  }
  return result;
}
