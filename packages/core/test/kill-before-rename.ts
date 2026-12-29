import { createArtifactStore } from '../src/artifact-store.ts';
import { nodeFileOps } from '../src/file-ops.ts';
import { managedPath } from '../src/managed-path.ts';

// 一時ファイルを書き終え、置き換える直前にプロセスを強制終了する。
const rename = () => {
  process.kill(process.pid, 'SIGKILL');
  return new Promise<never>(() => {});
};
const store = await createArtifactStore(process.argv[2]!, { ...nodeFileOps, rename }, () => true);
const before = await store.read(managedPath('qa/features/a.yaml'));
await store.apply({ writes: [{ before, bytes: Buffer.from('new a') }] });
