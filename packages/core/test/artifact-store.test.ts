import { chmod, mkdir, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import {
  createArtifactStore,
  isSameEntry,
  openInitialStore,
  type DirectorySnapshot,
  type FileSnapshot,
  type InitialStore,
} from '../src/artifact-store.ts';
import { nodeFileOps, type FileOps } from '../src/file-ops.ts';
import {
  managedPath,
  openArtifactReader,
  openArtifactStore,
  type ArtifactDirectory,
  type ManagedPath,
} from '../src/index.ts';
import { emptyWorkspace, everything, put, workspaceWith, type Files } from './workspace.ts';

const onWindows = process.platform === 'win32';
// 読み込むときに managedPath を呼ぶと、変異テストが制限時間を短く見積もり、時間切れになることがある。
const a = 'qa/features/a.yaml' as ManagedPath;
const b = 'qa/features/b.yaml' as ManagedPath;
const c = 'qa/features/c.yaml' as ManagedPath;
const decision = 'qa/decisions/gate-1.yaml' as ManagedPath;
const proof = 'qa/generated/proofs/a.proof.json' as ManagedPath;
const bytes = (text: string) => Buffer.from(text);

const INITIAL: Files = { [a]: 'old a', [b]: 'old b' };
const UNTOUCHED = { qa: null, 'qa/features': null, ...INITIAL };

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test('requires a real entry when comparing two spellings without following links', async () => {
  const root = await workspaceWith({ 'qa/features/order.yaml': 'order' });
  const qa = join(root, 'qa');
  const alias = join(root, 'other');
  await expect(isSameEntry(alias, join(root, 'missing'))).resolves.toBe(false);
  await expect(isSameEntry(qa, alias)).resolves.toBe(false);
  await expect(isSameEntry(qa, qa)).resolves.toBe(true);
  await symlink(qa, alias, 'junction');
  await expect(isSameEntry(alias, qa)).resolves.toBe(false);
});

/**
 * ファイル操作の一部を差し替えたストア。差し替える側は、作業場所のパスを受け取る。
 * apply が終わったときに、まだ終わっていない操作が残っていれば失敗させる。後始末を待たない誤りは、たまたま間に合うことがある。
 */
async function storeWith(
  fault: (root: string) => Partial<FileOps> = () => ({}),
  files = INITIAL,
): Promise<{ root: string; store: InitialStore }> {
  const root = await workspaceWith(files);
  let running = 0;
  const track =
    (operation: (...args: unknown[]) => Promise<unknown>) =>
    async (...args: unknown[]) => {
      running += 1;
      await nextTurn();
      return operation(...args).finally(() => {
        running -= 1;
      });
    };
  const ops = Object.entries({ ...nodeFileOps, wait: async () => {}, ...fault(root) }).map(
    ([name, operation]) => [name, track(operation as (...args: unknown[]) => Promise<unknown>)],
  );
  const store = await createArtifactStore(root, Object.fromEntries(ops), () => true);
  const apply: InitialStore['apply'] = (...args) =>
    store.apply(...args).finally(() => expect(running).toBe(0));
  return { root, store: { ...store, apply } };
}

/** 何回目の呼び出しだけ、先に action を行う。 */
function atCall<Args extends unknown[], Result>(
  turn: number,
  operation: (...args: Args) => Promise<Result>,
  action: (...args: Args) => Promise<unknown>,
) {
  let calls = 0;
  return async (...args: Args) => {
    calls += 1;
    if (calls === turn) await action(...args);
    return operation(...args);
  };
}

const failWith = (code: string) => async () => {
  throw Object.assign(new Error(code), { code });
};

// 読み取り

test('reading returns the bytes, or nothing when the file or its directory is absent', async () => {
  const { store } = await storeWith();
  expect(await store.read(a)).toEqual({ path: a, bytes: bytes('old a') });
  expect(await store.read(managedPath('qa/features/absent.yaml'))).toEqual({
    path: 'qa/features/absent.yaml',
    bytes: undefined,
  });
  expect(await store.read(proof)).toEqual({ path: proof, bytes: undefined });
});

test.each([
  [
    'a file where a directory belongs',
    { qa: 'x' },
    'qa',
    'qa が通常のディレクトリではありません。',
  ],
  [
    'a file where the last directory belongs',
    { 'qa/features': 'x' },
    'qa/features',
    'qa/features が通常のディレクトリではありません。',
  ],
  [
    'a directory where the file belongs',
    { 'qa/features/a.yaml/inner': 'x' },
    a,
    `${a} が通常のファイルではありません。`,
  ],
])('reading refuses %s', async (_, files, path, message) => {
  const { root, store } = await storeWith(undefined, files);
  const before = await everything(root);
  const refusal = { code: 'WORKSPACE_CONFLICT', message, details: { path } };
  await expect(store.read(a)).rejects.toMatchObject(refusal);
  const change = { before: { path: a, bytes: undefined }, bytes: bytes('new') };
  await expect(store.apply({ writes: [change] })).rejects.toMatchObject(refusal);
  expect(await everything(root)).toEqual(before);
});

test('a linked directory is refused, so nothing outside the workspace is read or written', async () => {
  const outside = await workspaceWith({ 'a.yaml': 'outside' });
  const { root, store } = await storeWith(undefined, { 'qa/project.yaml': 'x' });
  await symlink(outside, join(root, 'qa/features'), 'junction');
  const refusal = { code: 'WORKSPACE_CONFLICT', details: { path: 'qa/features' } };
  await expect(store.read(a)).rejects.toMatchObject(refusal);
  await expect(store.list('qa/features')).rejects.toMatchObject(refusal);
  const change = { before: { path: a, bytes: bytes('outside') }, bytes: bytes('new') };
  await expect(store.apply({ writes: [change] })).rejects.toMatchObject(refusal);
  expect(await everything(outside)).toEqual({ 'a.yaml': 'outside' });
});

test.skipIf(onWindows)('a linked file is refused', async () => {
  const outside = await workspaceWith({ 'a.yaml': 'outside' });
  const { root, store } = await storeWith(undefined, { [b]: 'old b' });
  await symlink(join(outside, 'a.yaml'), join(root, a));
  await expect(store.read(a)).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    details: { path: a },
  });
});

/** 大文字と小文字を区別しない場所では、otherwise で始まるパスにも、actual で始まるものが見つかる。 */
function insensitive(root: string, actual: string, otherwise: string): Partial<FileOps> {
  const [from, to] = [join(root, otherwise), join(root, actual)];
  const locate = (path: string) => (path.startsWith(from) ? to + path.slice(from.length) : path);
  return {
    kind: (path) => nodeFileOps.kind(locate(path)),
    read: (path) => nodeFileOps.read(locate(path)),
    names: (path) => nodeFileOps.names(locate(path)),
    actualName: (path) => nodeFileOps.actualName(locate(path)),
    attributes: (path) => nodeFileOps.attributes(locate(path)),
  };
}

test.each([
  ['QA/features/a.yaml', 'qa'],
  ['qa/Features/a.yaml', 'qa/features'],
  ['qa/features/A.yaml', 'qa/features/a.yaml'],
])('a name that differs only in case is not taken for the standard one: %s', async (path, name) => {
  const actual = path.slice(0, name.length);
  const { root, store } = await storeWith((directory) => insensitive(directory, actual, name), {
    [path]: 'theirs',
  });
  const before = await everything(root);
  const conflict = {
    code: 'WORKSPACE_CONFLICT',
    message: `${actual} と ${name} は、大文字と小文字だけが違います。${name} に名前を変えてください。`,
    details: { path: actual },
  };
  await expect(store.read(a)).rejects.toMatchObject(conflict);
  const writes = [{ before: { path: a, bytes: undefined }, bytes: bytes('new a') }];
  await expect(store.apply({ writes })).rejects.toMatchObject(conflict);
  if (name !== a) await expect(store.list('qa/features')).rejects.toMatchObject(conflict);
  expect(await everything(root)).toEqual(before);
});

test.each([undefined, 'b.yaml'])(
  'what disappears or becomes a link while its name is checked does not differ in case: %s',
  async (found) => {
    const { store } = await storeWith((root) => ({
      actualName: async (path) => (path === join(root, a) ? found : nodeFileOps.actualName(path)),
    }));
    expect(await store.read(a)).toEqual({ path: a, bytes: bytes('old a') });
  },
);

test('the workspace is resolved once, so a switched link does not move later reads and writes', async () => {
  const others: Files = { [a]: 'other a', 'qa/features/c.yaml': 'other c' };
  const [first, second, links] = [
    await workspaceWith(INITIAL),
    await workspaceWith(others),
    await emptyWorkspace(),
  ];
  const link = join(links, 'current');
  await symlink(first, link, 'junction');
  const store = await openArtifactStore(link, ['qa/decisions']);
  await unlink(link);
  await symlink(second, link, 'junction');
  expect(await store.read(a)).toEqual({ path: a, bytes: bytes('old a') });
  expect(await store.list('qa/features')).toMatchObject({ files: [a, b] });
  await store.apply({ writes: [{ before: await store.read(decision), bytes: bytes('approved') }] });
  expect(await everything(first)).toEqual({
    ...UNTOUCHED,
    'qa/decisions': null,
    [decision]: 'approved',
  });
  expect(await everything(second)).toEqual({ qa: null, 'qa/features': null, ...others });
});

// 一覧

test('a listing is sorted, ignores hidden names, and reports what does not follow the rules', async () => {
  const { root } = await storeWith(undefined, {
    ...INITIAL,
    'qa/features/.DS_Store': '',
    'qa/features/.veridia-tmp-x': '',
    'qa/features/請求.yaml': '',
    'qa/features/img/logo.png': '',
    // 順番は、利用者の言語によらない。大文字が先になる。
    'qa/features/Z.yaml': '',
  });
  await symlink(await emptyWorkspace(), join(root, 'qa/features/link.yaml'), 'junction');
  // 一覧の順番は、ファイルシステムによって変わる。
  const names = async (path: string) => (await nodeFileOps.names(path)).sort().reverse();
  const store = await createArtifactStore(root, { ...nodeFileOps, names }, () => true);
  expect(await store.list('qa/features')).toEqual({
    path: 'qa/features',
    files: ['qa/features/Z.yaml', a, b],
    unexpected: ['qa/features/img', 'qa/features/link.yaml', 'qa/features/請求.yaml'],
  });
  expect(await store.list('qa/defects')).toEqual({ path: 'qa/defects', files: [], unexpected: [] });
});

test('a file that disappears during the listing is in neither part of it', async () => {
  const { store } = await storeWith((root) => ({
    names: async (directory) => {
      const names = await nodeFileOps.names(directory);
      if (directory.endsWith('features')) await unlink(join(root, a));
      return names;
    },
  }));
  expect(await store.list('qa/features')).toEqual({
    path: 'qa/features',
    files: [b],
    unexpected: [],
  });
});

test('a name that cannot be read as UTF-8 is reported, although no file is found under it', async () => {
  const { store } = await storeWith(() => ({ names: async () => ['a.yaml', '\uFFFD.yaml'] }));
  expect(await store.list('qa/features')).toEqual({
    path: 'qa/features',
    files: [a],
    unexpected: ['qa/features/\uFFFD.yaml'],
  });
});

// 書き込み

test('changed files are replaced, missing directories are made, and the replaced paths are returned', async () => {
  const { root, store } = await storeWith();
  const applied = await store.apply({
    writes: [
      { before: await store.read(a), bytes: bytes('new a') },
      { before: await store.read(proof), bytes: bytes('proof') },
    ],
  });
  expect(applied).toEqual([a, proof]);
  expect(await everything(root)).toEqual({
    ...UNTOUCHED,
    [a]: 'new a',
    'qa/generated': null,
    'qa/generated/proofs': null,
    [proof]: 'proof',
  });
});

test('every temporary file is next to its target', async () => {
  const moves: [string, string][] = [];
  const { root, store } = await storeWith(() => ({
    rename: async (from, to) => {
      moves.push([from, to]);
      await nodeFileOps.rename(from, to);
    },
  }));
  await store.apply({
    writes: [
      { before: await store.read(a), bytes: bytes('1') },
      { before: await store.read(decision), bytes: bytes('2') },
    ],
  });
  expect(moves.map(([, to]) => to)).toEqual([join(root, a), join(root, decision)]);
  for (const [from, to] of moves) {
    expect(dirname(from)).toBe(dirname(to));
    expect(from.slice(dirname(from).length + 1)).toMatch(/^\.veridia-tmp-[\da-f-]{36}$/);
  }
});

test('an empty change does nothing', async () => {
  const { root, store } = await storeWith();
  expect(await store.apply({ writes: [] })).toEqual([]);
  expect(await everything(root)).toEqual(UNTOUCHED);
});

test('a directory is not made through a link', async () => {
  const outside = await emptyWorkspace();
  const root = await workspaceWith({ 'qa/project.yaml': '' });
  await symlink(outside, join(root, 'qa/generated'), 'junction');
  const store = await openInitialStore(root);
  await expect(store.apply({ writes: [] }, ['qa/generated/specs'])).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    details: { path: 'qa/generated' },
  });
  expect(await everything(outside)).toEqual({});
});

test.skipIf(onWindows)('a replaced file keeps its mode', async () => {
  const { root, store } = await storeWith();
  await chmod(join(root, a), 0o604);
  await store.apply({ writes: [{ before: await store.read(a), bytes: bytes('new') }] });
  expect((await stat(join(root, a))).mode & 0o777).toBe(0o604);
});

test.each(['before the write', 'while temporary files are written'])(
  'a file that someone else already made the same is left as it is: %s',
  async (moment) => {
    const theirs = async (root: string) => {
      await writeFile(join(root, a), 'new a');
      await chmod(join(root, a), 0o600);
    };
    const { root, store } = await storeWith((path) => ({
      writeNew: atCall(moment === 'before the write' ? 0 : 1, nodeFileOps.writeNew, () =>
        theirs(path),
      ),
    }));
    await chmod(join(root, a), 0o644);
    const writes = [
      { before: await store.read(b), bytes: bytes('new b') },
      { before: await store.read(a), bytes: bytes('new a') },
    ];
    if (moment === 'before the write') await theirs(root);
    expect(await store.apply({ writes })).toEqual([b]);
    expect(await everything(root)).toEqual({ ...UNTOUCHED, [a]: 'new a', [b]: 'new b' });
    if (!onWindows) expect((await stat(join(root, a))).mode & 0o777).toBe(0o600);
  },
);

test.each<[string, string, object]>([
  ['the same content', 'new a', { applied: [b] }],
  [
    'other content',
    'theirs',
    {
      code: 'WORKSPACE_CONFLICT',
      message: `${a} が処理中に変更されました。`,
      details: { path: a, applied: [], leftovers: [] },
    },
  ],
])(
  'when a replacement fails because someone else just wrote %s, that decides the result',
  async (_, theirs, expected) => {
    const { root, store } = await storeWith((directory) => ({
      rename: atCall(1, nodeFileOps.rename, async () => {
        await writeFile(join(directory, a), theirs);
        throw new Error('EPERM');
      }),
    }));
    const writes = [
      { before: await store.read(a), bytes: bytes('new a') },
      { before: await store.read(b), bytes: bytes('new b') },
    ];
    const result = await store.apply({ writes }).then(
      (applied) => ({ applied }),
      (reason: unknown) => reason,
    );
    expect(result).toMatchObject(expected);
    const second = theirs === 'new a' ? 'new b' : 'old b';
    expect(await everything(root)).toEqual({ ...UNTOUCHED, [a]: theirs, [b]: second });
  },
);

test('a replacement that fails for a moment is tried again, a little later each time', async () => {
  const steps: (string | number)[] = [];
  let waiting = false;
  const { root, store } = await storeWith(() => ({
    // やり直しは、まず種類の確認から始まる。
    kind: async (path) => {
      if (waiting) steps.push('early');
      return nodeFileOps.kind(path);
    },
    rename: async (from, to) => {
      steps.push('rename');
      if (steps.length < 5) throw new Error('EPERM');
      await nodeFileOps.rename(from, to);
    },
    wait: async (milliseconds) => {
      waiting = true;
      // 待たずに進む誤りがあれば、この間に次の操作が必ず始まる。
      for (let turn = 0; turn < 10; turn += 1) await nextTurn();
      waiting = false;
      steps.push(milliseconds);
    },
  }));
  const writes = [{ before: await store.read(a), bytes: bytes('new a') }];
  expect(await store.apply({ writes })).toEqual([a]);
  expect(steps).toEqual(['rename', 10, 'rename', 20, 'rename']);
  expect(await everything(root)).toEqual({ ...UNTOUCHED, [a]: 'new a' });
});

test('a replacement that keeps failing is given up after less than a second', async () => {
  const waits: number[] = [];
  const { store } = await storeWith(() => ({
    rename: failWith('EPERM'),
    wait: async (milliseconds) => {
      waits.push(milliseconds);
    },
  }));
  const writes = [{ before: await store.read(a), bytes: bytes('new a') }];
  await expect(store.apply({ writes })).rejects.toMatchObject({
    code: 'WRITE_FAILED',
    cause: { code: 'EPERM' },
  });
  expect(waits).toEqual([10, 20, 40, 80, 160, 320]);
});

test('a replacement that works after the longest wait succeeds', async () => {
  let tries = 0;
  const { root, store } = await storeWith(() => ({
    rename: async (from, to) => {
      tries += 1;
      if (tries <= 6) throw new Error('EPERM');
      await nodeFileOps.rename(from, to);
    },
    wait: async () => {},
  }));
  const writes = [{ before: await store.read(a), bytes: bytes('new a') }];
  expect(await store.apply({ writes })).toEqual([a]);
  expect(await everything(root)).toEqual({ ...UNTOUCHED, [a]: 'new a' });
});

// 書いてよい場所

test('a store writes only directly under the directories it was opened for', async () => {
  const root = await workspaceWith(INITIAL);
  const store = await openArtifactStore(root, ['qa/generated/briefs', 'qa/generated/specs']);
  const refused = [a, decision, proof, managedPath('.gitignore'), managedPath('qa/project.yaml')];
  const brief = managedPath('qa/generated/briefs/a.brief.md');
  const spec = managedPath('qa/generated/specs/a.scenarios.md');
  const write = async (path: typeof a) => ({ before: await store.read(path), bytes: bytes(path) });
  for (const path of refused) {
    // 許された書き込みと混ぜても、1つも書かない。
    await expect(store.apply({ writes: [await write(brief), await write(path)] })).rejects.toThrow(
      `${path} は、このコマンドが書いてよい場所ではありません。`,
    );
  }
  expect(await everything(root)).toEqual(UNTOUCHED);
  expect(await store.apply({ writes: [await write(brief), await write(spec)] })).toEqual([
    brief,
    spec,
  ]);
});

test('what is done to the list of directories afterwards does not change where a store writes', async () => {
  const root = await workspaceWith(INITIAL);
  const directories: ArtifactDirectory[] = ['qa/generated/briefs'];
  const store = await openArtifactStore(root, directories);
  directories[0] = 'qa/decisions';
  const refused = { before: await store.read(decision), bytes: bytes('new') };
  await expect(store.apply({ writes: [refused] })).rejects.toThrow(
    `${decision} は、このコマンドが書いてよい場所ではありません。`,
  );
  const brief = managedPath('qa/generated/briefs/a.brief.md');
  const allowed = { before: await store.read(brief), bytes: bytes('new') };
  expect(await store.apply({ writes: [allowed] })).toEqual([brief]);
});

test('a list of directories with a gap does not open the settings', async () => {
  const root = await workspaceWith(INITIAL);
  const directories = new Array<ArtifactDirectory>(2);
  directories[1] = 'qa/features';
  const store = await openArtifactStore(root, directories);
  const project = managedPath('qa/project.yaml');
  const refused = { before: await store.read(project), bytes: bytes('new') };
  await expect(store.apply({ writes: [refused] })).rejects.toThrow(
    `${project} は、このコマンドが書いてよい場所ではありません。`,
  );
});

test.each([
  ['a buffer', bytes],
  // 値ごと写しても、元と同じ場所を指すことがある。
  [
    'shared memory',
    (text: string) => {
      const content = new Uint8Array(new SharedArrayBuffer(text.length));
      content.set(bytes(text));
      return content;
    },
  ],
])(
  'what is done to the changes afterwards does not change what is written: %s',
  async (_, hold) => {
    const files = { ...INITIAL, 'qa/features/a b.yaml': '' };
    const { root, store } = await storeWith(undefined, files);
    const before = { path: a, bytes: hold('old a') };
    const guard = { path: b, bytes: hold('old b') };
    const listed = { files: [a, b], unexpected: ['qa/features/a b.yaml'] };
    const other = { before: await store.read(decision), bytes: bytes('other') };
    const change = { before, bytes: hold('new a') };
    const writes = [change];
    const basis: (FileSnapshot | DirectorySnapshot)[] = [guard, { path: 'qa/features', ...listed }];
    const directories: ArtifactDirectory[] = ['qa/questions'];
    const applying = store.apply({ writes, basis }, directories);
    for (const content of [before.bytes, change.bytes, guard.bytes]) content.fill(0);
    Object.assign(change, other);
    for (const names of Object.values(listed)) names.pop();
    writes.push(change);
    basis.push({ path: b, bytes: undefined });
    directories.push('qa/defects');
    expect(await applying).toEqual([a]);
    expect(await everything(root)).toEqual({
      ...UNTOUCHED,
      ...files,
      [a]: 'new a',
      'qa/questions': null,
    });
  },
);

test('changes whose parts are computed are checked and written like any other', async () => {
  const { root, store } = await storeWith();
  const before = await store.read(a);
  class Change {
    get before() {
      return before;
    }
    get bytes() {
      return bytes('new a');
    }
  }
  class Changes {
    stale = false;
    get writes() {
      return [new Change()];
    }
    get basis() {
      return [{ path: b, bytes: bytes(this.stale ? 'older b' : 'old b') }];
    }
  }
  const changes = new Changes();
  changes.stale = true;
  await expect(store.apply(changes)).rejects.toMatchObject({ code: 'WORKSPACE_CONFLICT' });
  expect(await everything(root)).toEqual(UNTOUCHED);
  changes.stale = false;
  expect(await store.apply(changes)).toEqual([a]);
  expect(await everything(root)).toEqual({ ...UNTOUCHED, [a]: 'new a' });
});

test('the store for the initialization writes settings, and never an artifact', async () => {
  const root = await workspaceWith(INITIAL);
  const store = await openInitialStore(root);
  const project = { before: await store.read(managedPath('qa/project.yaml')), bytes: bytes('x') };
  const artifact = { before: await store.read(a), bytes: bytes('new a') };
  await expect(store.apply({ writes: [project, artifact] })).rejects.toThrow(
    `${a} は、このコマンドが書いてよい場所ではありません。`,
  );
  expect(await everything(root)).toEqual(UNTOUCHED);
  expect(await store.apply({ writes: [project] }, ['qa/decisions'])).toEqual(['qa/project.yaml']);
  expect(await everything(root)).toEqual({
    ...UNTOUCHED,
    'qa/project.yaml': 'x',
    'qa/decisions': null,
  });
});

test('the workspace is recognized by where a path leads, not by how it is spelled', async () => {
  const top = await workspaceWith({ 'own/README.md': '', 'other/README.md': '', file: '' });
  await symlink(join(top, 'own'), join(top, 'alias'), 'junction');
  const store = await openInitialStore(join(top, 'own'));
  const names = ['own', 'alias', 'other', 'absent', 'file/below'];
  const found = await Promise.all(names.map((name) => store.isWorkspace(`../${name}/`)));
  expect(names.filter((_, index) => found[index])).toEqual(['own', 'alias']);
});

test('the nearest file or directory with a name is found from the workspace up', async () => {
  const top = await workspaceWith({
    'one/two/three/here': '',
    'one/two/three/below/only-inside': '',
    'one/two/near/only-inside': '',
    'one/near': '',
    'one/other/beside': '',
    far: '',
  });
  const store = await openInitialStore(join(top, 'one/two/three'));
  const names = ['here', 'below', 'near', 'one', 'far', 'beside', 'only-inside'];
  expect(await Promise.all(names.map((name) => store.findUpward(name)))).toEqual([
    join(top, 'one/two/three/here'),
    join(top, 'one/two/three/below'),
    join(top, 'one/two/near'),
    join(top, 'one'),
    join(top, 'far'),
    undefined,
    undefined,
  ]);
});

test('the search goes up from the place that a link leads to', async () => {
  const top = await workspaceWith({ 'one/two/README.md': '', near: '' });
  const link = join(await workspaceWith({ beside: '' }), 'link');
  // Windows では、ジャンクションなら権限がなくても作れる。
  await symlink(join(top, 'one/two'), link, 'junction');
  const store = await openInitialStore(link);
  expect(await store.findUpward('near')).toBe(join(top, 'near'));
  expect(await store.findUpward('beside')).toBeUndefined();
});

test('a reader has no way to write', async () => {
  const reader = await openArtifactReader(await workspaceWith(INITIAL));
  expect(await reader.read(a)).toEqual({ path: a, bytes: bytes('old a') });
  expect((await reader.list('qa/features')).files).toEqual([a, b]);
  expect(reader).not.toHaveProperty('apply');
});

test('two writes to one file are refused, also when only the case differs', async () => {
  const { root, store } = await storeWith();
  const absent = { path: managedPath('qa/features/A.yaml'), bytes: undefined };
  for (const other of [await store.read(a), absent]) {
    const writes = [
      { before: await store.read(a), bytes: bytes('1') },
      { before: other, bytes: bytes('2') },
    ];
    await expect(store.apply({ writes })).rejects.toThrow(
      '同じファイルへの書き込みが重複しています。',
    );
  }
  expect(await everything(root)).toEqual(UNTOUCHED);
});

// 処理中の変更

test.each<[string, (root: string) => Promise<unknown>, string]>([
  ['an edited file', (root) => writeFile(join(root, a), 'edited'), a],
  ['a deleted file', (root) => rm(join(root, a)), a],
  ['a file that appeared', (root) => put(root, { [decision]: 'theirs' }), decision],
])('%s stops the write, whenever it happens', async (_, change, path) => {
  for (const moment of ['before', 'while']) {
    const { root, store } = await storeWith((directory) => ({
      writeNew: atCall(moment === 'while' ? 1 : 0, nodeFileOps.writeNew, () => change(directory)),
    }));
    const writes = [
      { before: await store.read(b), bytes: bytes('new b') },
      { before: await store.read(a), bytes: bytes('new a') },
      { before: await store.read(decision), bytes: bytes('approved') },
    ];
    if (moment === 'before') await change(root);
    const error = await store.apply({ writes }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      code: 'WORKSPACE_CONFLICT',
      message: `${path} が処理中に変更されました。`,
      details: moment === 'while' ? { path, applied: [], leftovers: [] } : { path },
    });
    const expected = await workspaceWith(INITIAL);
    await change(expected);
    expect(await everything(root)).toEqual(await everything(expected));
  }
});

test('a file that already has the wanted content must still have it at the end', async () => {
  const { root, store } = await storeWith((directory) => ({
    writeNew: atCall(1, nodeFileOps.writeNew, () => rm(join(directory, a))),
  }));
  const unchanged = await store.read(a);
  const writes = [
    { before: unchanged, bytes: bytes('old a') },
    { before: await store.read(b), bytes: bytes('new b') },
  ];
  await expect(store.apply({ writes })).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    details: { path: a, applied: [], leftovers: [] },
  });
  expect(await everything(root)).toEqual({ qa: null, 'qa/features': null, [b]: 'old b' });
});

test('a file that had the wanted content, and is turned back meanwhile, stops the write', async () => {
  const { root, store } = await storeWith((directory) => ({
    writeNew: atCall(1, nodeFileOps.writeNew, () => writeFile(join(directory, a), 'old a')),
  }));
  const writes = [
    { before: await store.read(a), bytes: bytes('new a') },
    { before: await store.read(b), bytes: bytes('new b') },
  ];
  await writeFile(join(root, a), 'new a');
  await expect(store.apply({ writes })).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    message: `${a} が処理中に変更されました。`,
    details: { path: a, applied: [], leftovers: [] },
  });
  expect(await everything(root)).toEqual(UNTOUCHED);
});

test('an edit between two replacements is kept, and the first replacement is reported', async () => {
  const { root, store } = await storeWith((directory) => ({
    rename: atCall(1, nodeFileOps.rename, () => writeFile(join(directory, b), 'edited')),
  }));
  const writes = [
    { before: await store.read(a), bytes: bytes('new a') },
    { before: await store.read(b), bytes: bytes('new b') },
  ];
  await expect(store.apply({ writes })).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    details: { path: b, applied: [a], leftovers: [] },
  });
  expect(await everything(root)).toEqual({ ...UNTOUCHED, [a]: 'new a', [b]: 'edited' });
});

test.each<[string, (root: string) => Promise<unknown>, string]>([
  ['a file it read', (root) => writeFile(join(root, a), 'edited'), a],
  [
    'a listing that has a new file',
    (root) => put(root, { 'qa/features/c.yaml': '' }),
    'qa/features',
  ],
  [
    'a listing that has a new unusable name',
    (root) => put(root, { 'qa/features/請求.yaml': '' }),
    'qa/features',
  ],
  ['a listing that lost a file', (root) => rm(join(root, b)), 'qa/features'],
  [
    'a listing where a file got another name',
    (root) => rename(join(root, b), join(root, 'qa/features/c.yaml')),
    'qa/features',
  ],
  [
    'a listing where a file became a directory',
    async (root) => {
      await rm(join(root, b));
      await mkdir(join(root, b));
    },
    'qa/features',
  ],
])('a decision is not written after a change of %s', async (_, change, path) => {
  for (const moment of ['before', 'while', 'until the third attempt to replace the file']) {
    let [staged, attempts, waits] = [0, 0, 0];
    const { root, store } = await storeWith((directory) => ({
      writeNew: async (...args) => {
        staged += 1;
        if (moment === 'while') await change(directory);
        await nodeFileOps.writeNew(...args);
      },
      rename: async (from, to) => {
        attempts += 1;
        if (attempts < 3) throw new Error('EBUSY');
        await nodeFileOps.rename(from, to);
      },
      wait: async () => {
        waits += 1;
        if (waits === 2) await change(directory);
      },
    }));
    const basis = [await store.read(a), await store.list('qa/features')];
    const writes = [{ before: await store.read(decision), bytes: bytes('approved') }];
    if (moment === 'before') await change(root);
    await expect(store.apply({ basis, writes })).rejects.toMatchObject({
      code: 'WORKSPACE_CONFLICT',
      details: { path },
    });
    // すでに変わっていれば、一時ファイルも作らない。
    expect(staged).toBe(moment === 'before' ? 0 : 1);
    expect(await everything(root)).not.toHaveProperty('qa/decisions');
  }
});

test.each([
  ['a new file', c],
  ['a file it read', a],
])(
  '%s that was just written does not count as a change when the next one is tried again',
  async (_, first) => {
    const { root, store } = await storeWith(() => ({
      rename: atCall(2, nodeFileOps.rename, failWith('EBUSY')),
    }));
    const [one, two] = [await store.read(first), await store.read(b)];
    const basis = [await store.list('qa/features'), one, two];
    const writes = [
      { before: one, bytes: bytes('new 1') },
      { before: two, bytes: bytes('new 2') },
    ];
    expect(await store.apply({ basis, writes })).toEqual([first, b]);
    expect(await everything(root)).toEqual({ ...UNTOUCHED, [first]: 'new 1', [b]: 'new 2' });
  },
);

test('a change of the basis after the first of two files was written stops the second', async () => {
  const { root, store } = await storeWith((directory) => ({
    rename: atCall(2, nodeFileOps.rename, failWith('EBUSY')),
    wait: () => put(directory, { [c]: 'theirs' }),
  }));
  const basis = [await store.list('qa/features')];
  const writes = [
    { before: await store.read(a), bytes: bytes('new a') },
    { before: await store.read(b), bytes: bytes('new b') },
  ];
  await expect(store.apply({ basis, writes })).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    details: { path: 'qa/features', applied: [a], leftovers: [] },
  });
  expect(await everything(root)).toEqual({ ...UNTOUCHED, [a]: 'new a', [c]: 'theirs' });
});

test.each<[string, (root: string) => Promise<void>, Files]>([
  ['has the wanted content is deleted', (root) => rm(join(root, a)), { [b]: 'old b' }],
  [
    'has the wanted content is changed',
    (root) => put(root, { [a]: 'theirs' }),
    { [a]: 'theirs', [b]: 'old b' },
  ],
])('when a file that %s during a wait, the write stops', async (_, change, files) => {
  const { root, store } = await storeWith((directory) => ({
    rename: atCall(1, nodeFileOps.rename, failWith('EBUSY')),
    wait: () => change(directory),
  }));
  const writes = [
    { before: await store.read(a), bytes: bytes('old a') },
    { before: await store.read(b), bytes: bytes('new b') },
  ];
  await expect(store.apply({ writes })).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    details: { path: a, applied: [], leftovers: [] },
  });
  expect(await everything(root)).toEqual({ qa: null, 'qa/features': null, ...files });
});

test.each<[string, (root: string) => Promise<void>, Files]>([
  ['deleted', (root) => rm(join(root, a)), { [b]: 'old b' }],
  ['changed', (root) => put(root, { [a]: 'theirs' }), { [a]: 'theirs', [b]: 'old b' }],
  ['turned back', (root) => put(root, { [a]: 'old a' }), { [a]: 'old a', [b]: 'old b' }],
])(
  'when a file that was just written is %s during a wait, the write stops',
  async (_, change, files) => {
    const { root, store } = await storeWith((directory) => ({
      rename: atCall(2, nodeFileOps.rename, failWith('EBUSY')),
      wait: () => change(directory),
    }));
    const writes = [
      { before: await store.read(a), bytes: bytes('new a') },
      { before: await store.read(b), bytes: bytes('new b') },
    ];
    await expect(store.apply({ writes })).rejects.toMatchObject({
      code: 'WORKSPACE_CONFLICT',
      details: { path: a, applied: [a], leftovers: [] },
    });
    expect(await everything(root)).toEqual({ qa: null, 'qa/features': null, ...files });
  },
);

test('a file that waits for its turn is checked too, while the one before it is tried again', async () => {
  const { root, store } = await storeWith((directory) => ({
    rename: atCall(1, nodeFileOps.rename, failWith('EBUSY')),
    wait: () => writeFile(join(directory, b), 'theirs'),
  }));
  const writes = [
    { before: await store.read(a), bytes: bytes('new a') },
    { before: await store.read(b), bytes: bytes('new b') },
  ];
  await expect(store.apply({ writes })).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    details: { path: b, applied: [], leftovers: [] },
  });
  expect(await everything(root)).toEqual({ ...UNTOUCHED, [b]: 'theirs' });
});

test('a file that someone else makes while its permissions are compared is left as it is', async () => {
  const { root, store } = await storeWith((directory) => ({
    // 置き換える直前の比較。
    attributes: atCall(3, nodeFileOps.attributes, () => put(directory, { [proof]: 'proof' })),
  }));
  const writes = [{ before: await store.read(proof), bytes: bytes('proof') }];
  expect(await store.apply({ writes })).toEqual([]);
  expect(await everything(root)).toEqual({
    ...UNTOUCHED,
    'qa/generated': null,
    'qa/generated/proofs': null,
    [proof]: 'proof',
  });
});

test('permissions that change meanwhile are not turned back', async () => {
  for (const moment of ['while the file is prepared', 'until it is tried again']) {
    // Windows にあるのは、書き込みを許すかどうかだけ。
    const tighten = (directory: string) => chmod(join(directory, a), 0o444);
    const { root, store } = await storeWith((directory) => ({
      writeNew: async (...args) => {
        await nodeFileOps.writeNew(...args);
        if (moment === 'while the file is prepared') await tighten(directory);
      },
      rename: atCall(1, nodeFileOps.rename, failWith('EBUSY')),
      wait: () => tighten(directory),
    }));
    const writes = [{ before: await store.read(a), bytes: bytes('new a') }];
    await expect(store.apply({ writes })).rejects.toMatchObject({
      code: 'WORKSPACE_CONFLICT',
      message: `${a} が処理中に変更されました。`,
      details: { path: a, applied: [], leftovers: [] },
    });
    expect((await stat(join(root, a))).mode & 0o777).toBe(0o444);
    expect(await everything(root)).toEqual(UNTOUCHED);
    await chmod(join(root, a), 0o644);
  }
});

test('an unchanged basis does not stop the write', async () => {
  const { root, store } = await storeWith();
  const basis = [await store.read(a), await store.read(proof), await store.list('qa/features')];
  const writes = [{ before: await store.read(decision), bytes: bytes('approved') }];
  expect(await store.apply({ basis, writes })).toEqual([decision]);
  expect(await everything(root)).toEqual({
    ...UNTOUCHED,
    'qa/decisions': null,
    [decision]: 'approved',
  });
});

// 書き込みの失敗

test.each<[string, () => Partial<FileOps>, string[], Files]>([
  [
    'a temporary file that is half written',
    () => ({
      writeNew: async (path, content, attributes) => {
        await nodeFileOps.writeNew(path, content.subarray(0, 1), attributes);
        throw new Error('ENOSPC');
      },
    }),
    [],
    {},
  ],
  [
    'the second temporary file',
    () => ({ writeNew: atCall(2, nodeFileOps.writeNew, failWith('ENOSPC')) }),
    [],
    {},
  ],
  ['the first replacement', () => ({ rename: failWith('EPERM') }), [], {}],
  [
    'the second replacement',
    () => ({
      rename: async (from, to) => {
        if (to.endsWith('.proof.json')) throw new Error('EPERM');
        await nodeFileOps.rename(from, to);
      },
    }),
    [a],
    { [a]: 'new a' },
  ],
  [
    'making a directory',
    () => ({ makeDirectory: atCall(2, nodeFileOps.makeDirectory, failWith('EACCES')) }),
    [],
    {},
  ],
])('a failure of %s leaves whole files and no remains', async (_, fault, applied, changed) => {
  const { root, store } = await storeWith(fault);
  const writes = [
    { before: await store.read(a), bytes: bytes('new a') },
    { before: await store.read(proof), bytes: bytes('proof') },
  ];
  const error = await store.apply({ writes }).catch((reason: unknown) => reason);
  expect(error).toMatchObject({
    code: 'WRITE_FAILED',
    message: expect.stringMatching(/^変更を書き込めませんでした（(ENOSPC|EPERM|EACCES)）。$/),
    details: { applied, leftovers: [] },
    cause: { message: expect.stringMatching(/^(ENOSPC|EPERM|EACCES)$/) },
  });
  expect(await everything(root)).toEqual({ ...UNTOUCHED, ...changed });
});

test('a cleanup that fails is reported, does not stop the rest, and does not hide the cause', async () => {
  const removed: string[] = [];
  const { root, store } = await storeWith(() => ({
    rename: failWith('EPERM'),
    remove: atCall(1, nodeFileOps.remove, failWith('EBUSY')),
    removeEmptyDirectory: async (path) => {
      removed.push(path);
      if (removed.length === 2) throw new Error('EBUSY');
      await nodeFileOps.removeEmptyDirectory(path);
    },
  }));
  const writes = [
    { before: await store.read(a), bytes: bytes('new a') },
    { before: await store.read(proof), bytes: bytes('proof') },
  ];
  const error = await store.apply({ writes }).catch((reason: unknown) => reason);
  expect(error).toMatchObject({
    code: 'WRITE_FAILED',
    details: {
      applied: [],
      leftovers: [expect.stringContaining('.veridia-tmp-'), join(root, 'qa/generated')],
    },
    cause: { message: 'EPERM' },
  });
  // 深いほうから消す。
  expect(removed).toEqual([join(root, 'qa/generated/proofs'), join(root, 'qa/generated')]);
  const remains = Object.keys(await everything(root)).filter((path) => !(path in UNTOUCHED));
  expect(remains).toEqual([expect.stringMatching(/^qa\/features\/\.veridia-tmp-/), 'qa/generated']);
});

test('directories that someone else made or uses are not removed', async () => {
  const { root, store } = await storeWith((directory) => ({
    makeDirectory: atCall(1, nodeFileOps.makeDirectory, (path) => mkdir(path)),
    rename: async () => {
      await put(directory, { 'qa/defects/theirs.yaml': 'theirs' });
      throw new Error('EPERM');
    },
  }));
  const writes = [
    { before: await store.read(decision), bytes: bytes('approved') },
    { before: await store.read(managedPath('qa/defects/mine.yaml')), bytes: bytes('mine') },
  ];
  await expect(store.apply({ writes })).rejects.toMatchObject({ details: { leftovers: [] } });
  expect(await everything(root)).toEqual({
    ...UNTOUCHED,
    'qa/decisions': null,
    'qa/defects': null,
    'qa/defects/theirs.yaml': 'theirs',
  });
});

test('an empty directory that was there before stays after a failure', async () => {
  const root = await workspaceWith(INITIAL);
  await mkdir(join(root, 'qa/decisions'));
  const ops = { ...nodeFileOps, wait: async () => {}, rename: failWith('EPERM') };
  const store = await createArtifactStore(root, ops, () => true);
  const writes = [{ before: await store.read(decision), bytes: bytes('approved') }];
  await expect(store.apply({ writes }, ['qa/decisions', 'qa/defects'])).rejects.toMatchObject({
    code: 'WRITE_FAILED',
  });
  expect(await everything(root)).toEqual({ ...UNTOUCHED, 'qa/decisions': null });
});

test('a workspace that disappeared is not made again', async () => {
  const root = await emptyWorkspace();
  const store = await openInitialStore(root);
  const writes = [{ before: await store.read(managedPath('.gitignore')), bytes: bytes('x') }];
  await rm(root, { recursive: true });
  await expect(store.apply({ writes })).rejects.toMatchObject({
    code: 'WRITE_FAILED',
    details: { applied: [], leftovers: [] },
    cause: { code: 'ENOENT' },
  });
  expect(await nodeFileOps.kind(root)).toBe('absent');
});

test('a file that appears where a directory is being made is refused', async () => {
  const { root, store } = await storeWith(() => ({
    makeDirectory: atCall(1, nodeFileOps.makeDirectory, (path) => writeFile(path, 'theirs')),
  }));
  const writes = [{ before: await store.read(decision), bytes: bytes('approved') }];
  await expect(store.apply({ writes })).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    details: { path: 'qa/decisions', applied: [], leftovers: [] },
  });
  expect(await everything(root)).toEqual({ ...UNTOUCHED, 'qa/decisions': 'theirs' });
});

test('caseVariants returns sorted sibling entries differing only in case without inspecting unknown directories', async () => {
  const { store } = await storeWith(
    (root) => ({
      names: async (directory) =>
        directory === join(root, 'qa')
          ? ['project.yaml', 'Project.yaml', 'PROJECT.YAML', 'unknown-dir', 'features']
          : nodeFileOps.names(directory),
    }),
    { 'qa/project.yaml': 'schemaVersion: 1\n' },
  );

  expect(await store.caseVariants(managedPath('qa/project.yaml'))).toEqual([
    'qa/PROJECT.YAML',
    'qa/Project.yaml',
  ]);
  expect(await store.caseVariants(managedPath('qa/decisions/gate.yaml'))).toEqual([]);

  const reader = await openArtifactReader(await workspaceWith({ 'qa/project.yaml': 'x' }));
  expect(await reader.caseVariants(managedPath('qa/project.yaml'))).toEqual([]);

  const { store: conflictStore } = await storeWith(undefined, { qa: 'not-a-dir' });
  await expect(conflictStore.caseVariants(managedPath('qa/project.yaml'))).rejects.toMatchObject({
    code: 'WORKSPACE_CONFLICT',
    details: { path: 'qa' },
  });
});
