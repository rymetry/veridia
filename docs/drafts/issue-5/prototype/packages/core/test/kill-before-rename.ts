import {createArtifactStore} from '../src/artifact-store.ts';
import {nodeFileOps} from '../src/file-ops.ts';
import {managedPath} from '../src/index.ts';
const rename = async () => { process.kill(process.pid, 'SIGKILL'); await new Promise(() => {}); };
const store = await createArtifactStore(process.argv[2]!, {...nodeFileOps, rename});
const path = managedPath('qa/features/a.yaml');
await store.apply({basis: [await store.read(path)], writes: [{path, bytes: Buffer.from('new')}]});
