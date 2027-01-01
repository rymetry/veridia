import { runInNewContext } from 'node:vm';
import { expect, test } from 'vitest';
import { reviewWatchPaths, type WatchEnvironment } from '../src/index.ts';
import { file, hash } from './gate-fixtures.ts';

const files = [
  file('src/new.ts', '新'), file('src/old.ts', '旧'), file('other/a', '別'),
  file('qa/features/a.yaml', '正本'), file('.veridia/index.db', '索引'),
];
const raw = { kind: 'non_git' } as const;
const unborn = { kind: 'unborn' } as const;
const currentPaths = ['src/new.ts'];
const oldPaths = ['src/old.ts'];
const watch = { environment: raw, files };
const unknownPaths = { ok: false, reason: 'paths_unknown' };
const previous = { baseline: { method: 'raw', digest: '0'.repeat(64), previousPaths: ['legacy'], currentPaths: oldPaths } } as const;
const saved = { baseline: { ...previous.baseline, previousPaths: ['other/**'], currentPaths } };

test.each([
  ['environment_unknown', { environment: {} }],
  ['environment_unknown', { environment: null }],
  ['environment_unknown', { environment: { kind: 'other' } }],
  ['environment_unknown', { environment: { kind: 'git', source: 'unknown', previousPaths: 'new' } }],
  ['code_unavailable', { files: '' }],
  ['code_unavailable', { files: null }],
  ['code_unavailable', { files: Array(1) }],
  ['code_unavailable', { files: [{ path: 2, bytes: Buffer.alloc(0) }] }],
  ['code_unavailable', { files: [{ path: 'src/new.ts', bytes: 'invalid' }] }],
  ['paths_unknown', { workspacePrefix: ['pkg/'], files: [file('pkg/src/new.ts', '新')] }],
] as const)('returns %s for malformed watch input %j', (reason, patch) => {
  const input = { ...watch, ...patch } as unknown as typeof watch;
  const check = () => reviewWatchPaths(input, currentPaths);
  expect(check).not.toThrow();
  expect(check()).toStrictEqual({ ok: false, reason });
  expect(reviewWatchPaths(input, currentPaths, [], saved)).toStrictEqual({ ok: false, reason });
});

test('compares byte arrays from different realms by their contents', () => {
  const path = 'src/new.ts';
  const bytes: Uint8Array = runInNewContext('new Uint8Array([97])');
  const expected = reviewWatchPaths({ ...watch, files: [file(path, 'a')] }, currentPaths);
  expect(expected).toMatchObject({ ok: true, matches: [path] });
  expect(reviewWatchPaths({ ...watch, files: [{ path, bytes }] }, currentPaths)).toStrictEqual(expected);
});

test('refuses other views and objects with just a byte array tag', () => {
  for (const value of [new Uint16Array([97]), { [Symbol.toStringTag]: 'Uint8Array' }]) {
    const source = { path: 'src/new.ts', bytes: value as unknown as Uint8Array };
    const check = () => reviewWatchPaths({ ...watch, files: [source] }, currentPaths);
    expect(check).not.toThrow();
    expect(check()).toStrictEqual({ ok: false, reason: 'code_unavailable' });
  }
});

test('refuses malformed and sparse watch histories instead of assuming an initial scope', () => {
  for (const value of [null, '', Array(1), [null], [3], [[]]]) {
    const check = () => reviewWatchPaths(watch, currentPaths, value as typeof previous[]);
    expect(check).not.toThrow();
    expect(check()).toStrictEqual(unknownPaths);
  }
  for (const value of [null, '', 3, []]) {
    expect(reviewWatchPaths(watch, currentPaths, [], value as unknown as typeof saved)).toStrictEqual(unknownPaths);
  }
});

test('distinguishes unborn HEAD, confirmed non-Git, new Git feature and unknown scope', () => {
  for (const [environment, method] of [
    [unborn, 'git'], [raw, 'raw'], [{ kind: 'git', source: 'base', previousPaths: 'new' }, 'git'],
  ] as const) {
    const digest = hash(JSON.stringify({
      currentPaths, hashes: { 'src/new.ts': hash('新') }, method, previousPaths: [],
    }));
    expect(reviewWatchPaths({ files, environment }, currentPaths)).toStrictEqual({
      ok: true, matches: ['src/new.ts'], baseline: { currentPaths, previousPaths: [], method, digest },
    });
  }
  const environment = { kind: 'git', previousPaths: 'unknown', source: 'HEAD' } as const;
  expect(reviewWatchPaths({ files, environment }, currentPaths))
    .toStrictEqual({ ok: false, reason: 'paths_unknown' });
  expect(reviewWatchPaths({ files, environment: { kind: 'unknown' } }, currentPaths, [previous]))
    .toStrictEqual({ ok: false, reason: 'environment_unknown' });
  expect(reviewWatchPaths({ files: 'unavailable', environment: raw }, currentPaths))
    .toStrictEqual({ ok: false, reason: 'code_unavailable' });
});

test('selects HEAD or base only on the first Git review and unions previous paths after narrowing', () => {
  for (const source of ['HEAD', 'base'] as const) {
    const environment = { kind: 'git', source, previousPaths: oldPaths } as const;
    const initial = reviewWatchPaths({ files, environment }, currentPaths);
    expect(initial).toMatchObject({
      ok: true, matches: ['src/new.ts', 'src/old.ts'],
      baseline: { currentPaths, previousPaths: oldPaths, method: 'git' },
    });
    expect(reviewWatchPaths({ files, environment: unborn }, currentPaths, [previous])).toEqual(initial);
    expect(reviewWatchPaths({ files, environment: { ...environment, previousPaths: 'unknown' } }, currentPaths, [previous])).toEqual(initial);
  }
  const review = reviewWatchPaths({ files, environment: raw }, currentPaths, [previous]);
  expect(review).toMatchObject({
    ok: true, matches: ['src/new.ts', 'src/old.ts'],
    baseline: { currentPaths, previousPaths: oldPaths, method: 'raw' },
  });
  expect(reviewWatchPaths({ files: [...files].reverse(), environment: raw }, currentPaths, [previous])).toEqual(review);
  for (const replacement of [file('src/old.ts', '変更'), file('src/old.ts', '旧\n')]) {
    expect(reviewWatchPaths({ files: [files[0]!, replacement], environment: raw }, currentPaths, [previous]))
      .not.toEqual(review);
  }
});

test('restores saved paths and never treats an unreadable baseline as a first approval', () => {
  const environment: WatchEnvironment = { kind: 'git', source: 'HEAD', previousPaths: 'unknown' };
  expect(reviewWatchPaths({ files, environment }, currentPaths, undefined, saved))
    .toMatchObject({ ok: true, matches: ['other/a', 'src/new.ts'], baseline: { previousPaths: ['other/**'] } });
  for (const legacy of [{}, { baseline: { digest: 'old' } }, { baseline: { commit: 'abc' } }]) {
    const error = { ok: false, reason: 'paths_unknown' };
    expect(reviewWatchPaths({ files, environment: raw }, currentPaths, [legacy])).toStrictEqual(error);
    expect(reviewWatchPaths({ files, environment: unborn }, currentPaths, undefined, legacy)).toStrictEqual(error);
  }
});

test('preserves a single recorded sequence and includes every path in tied approvals', () => {
  const paths = ['src/old.ts', 'other/**'];
  const older = { baseline: { ...previous.baseline, currentPaths: paths } };
  const watch = { files, environment: raw };
  expect(reviewWatchPaths(watch, currentPaths, [older])).toMatchObject({
    ok: true, baseline: { previousPaths: paths },
  });
  for (const records of [[older, previous], [previous, older]]) {
    expect(reviewWatchPaths(watch, currentPaths, records)).toMatchObject({
      ok: true, matches: ['other/a', 'src/new.ts', 'src/old.ts'],
      baseline: { previousPaths: ['legacy', 'other/**', 'src/old.ts'] },
    });
  }
});

test('excludes managed trees even under broad globs and distinguishes an empty match', () => {
  const all = ['**/*', '.veridia/**', 'src/**'];
  const review = reviewWatchPaths({ files, environment: raw }, all);
  expect(review).toMatchObject({ ok: true, matches: ['other/a', 'src/new.ts', 'src/old.ts'] });
  expect(reviewWatchPaths({ files: files.slice(0, 3), environment: raw }, all)).toEqual(review);
  expect(reviewWatchPaths({ files, environment: raw }, ['missing/**']))
    .toMatchObject({ ok: true, matches: [] });
  expect(reviewWatchPaths({ files: [file('__proto__', 'a')], environment: raw }, all))
    .toMatchObject({ ok: true, matches: ['__proto__'] });
});

test('compares names and extensions case-sensitively in literal and wildcard parts on every OS', () => {
  const inputs = ['src/a.ts', 'src/a.TS', 'SRC/a.ts', 'src/A.ts', 'src/á.ts', 'src/Á.ts'];
  const watch = { environment: raw, files: inputs.map((path) => file(path, path)) };
  expect(reviewWatchPaths(watch, ['src/*.ts'])).toMatchObject({
    matches: ['src/A.ts', 'src/a.ts', 'src/Á.ts', 'src/á.ts'],
  });
  expect(reviewWatchPaths(watch, ['src/[a-z].ts', 'src/Á.*'])).toMatchObject({
    matches: ['src/a.ts', 'src/Á.ts'],
  });
  expect(reviewWatchPaths(watch, ['SRC/**'])).toMatchObject({ matches: ['SRC/a.ts'] });
});

test('excludes only the workspace management trees even under an enclosing Git repository', () => {
  const paths = ['.veridia-extra/index', 'lib/qa/f.ts', 'qa-tools/a.ts', 'src/a.ts'];
  const selected = paths.map((path) => file(path, 'コード'));
  const environment = { kind: 'git', source: 'base', previousPaths: 'new' } as const;
  const patterns = ['**/*', '.veridia/**', '.veridia-extra/**', 'pkg/.veridia/**'];
  const watch = {
    environment, workspacePrefix: 'pkg/',
    files: [
      ...selected.map((input) => ({ ...input, path: 'pkg/' + input.path })),
      file('pkg/qa/decisions/GATE1-a.yaml', '決裁'), file('pkg/.veridia/index.sqlite', '索引'),
      file('pkg-other/src/b.ts', '別機能'), file('outside.ts', '外部'),
    ],
  };
  const review = reviewWatchPaths(watch, patterns);
  expect(review).toMatchObject({ ok: true, matches: paths });
  expect(review).toStrictEqual(reviewWatchPaths({ environment, files: selected }, patterns));
});

test('keeps the last confirmed scope across unsupported shrinkage until the union is actually reviewed', () => {
  const broad = ['src/*.ts', 'other/**'];
  const first = { decidedAt: '2026-02-01T00:00Z', baseline: {
    ...previous.baseline, previousPaths: [], currentPaths: broad,
  } };
  const next = { id: 'GATE2-b', decidedAt: '2026-02-02T00:00Z', baseline: {
    ...previous.baseline, previousPaths: [], currentPaths,
  } };
  const watch = { environment: raw, files };
  const review = reviewWatchPaths(watch, currentPaths, [first]);
  expect(review).toMatchObject({
    ok: true, matches: ['other/a', 'src/new.ts', 'src/old.ts'],
    baseline: { previousPaths: broad, currentPaths },
  });
  const recovery = { previousPaths: [...broad, ...currentPaths], reconfirmedDecisionIds: [next.id] };
  const claimed = { ...next, baseline: { ...next.baseline, previousPaths: currentPaths } };
  for (const item of [next, claimed]) {
    const history = [item, first];
    expect(reviewWatchPaths(watch, currentPaths, history)).toStrictEqual(unknownPaths);
    expect(reviewWatchPaths({ ...watch, recovery }, currentPaths, history)).toMatchObject({
      ok: true, matches: ['other/a', 'src/new.ts', 'src/old.ts'], baseline: { ...recovery, currentPaths },
    });
  }
  const proper = { decidedAt: '2026-02-03T00:00Z', baseline: {
    ...next.baseline, ...recovery,
  } };
  expect(reviewWatchPaths(watch, currentPaths, [proper, next, first])).toMatchObject({
    ok: true, matches: ['src/new.ts'], baseline: { previousPaths: currentPaths },
  });
});

test('retains all simultaneous scopes and applies later transitions in chronological order', () => {
  const first = { ...previous, decidedAt: '2026-02-01T00:00Z' };
  const tie = { ...saved, decidedAt: '2026-02-01T09:00+09:00' };
  const next = { decidedAt: '2026-02-01T00:00:00.0001Z', baseline: {
    ...saved.baseline, previousPaths: ['legacy', 'other/**', 'src/new.ts', 'src/old.ts'], currentPaths: ['other/**'],
  } };
  const watch = { environment: raw, files };
  for (const records of [[first, tie], [tie, first]]) {
    expect(reviewWatchPaths(watch, currentPaths, records)).toMatchObject({
      baseline: { previousPaths: next.baseline.previousPaths },
    });
    expect(reviewWatchPaths(watch, currentPaths, [next, ...records])).toMatchObject({
      baseline: { previousPaths: next.baseline.currentPaths },
    });
  }
});

test('requires an explicit nonempty restoration covering every legacy approval and known scope', () => {
  const first = { ...previous, id: 'GATE2-a', decidedAt: '2026-02-01T00:00Z' };
  const unknown = { baseline: { commit: 'abc' }, id: 'GATE2-b', decidedAt: '2026-02-02T00:00Z' };
  const unreadable = { baseline: { digest: 'abc' }, id: 'GATE12-c', decidedAt: '2026-02-03T00:00Z' };
  const history = [unreadable, unknown, first];
  const previousPaths = ['src/old.ts', 'other/**'];
  const reconfirmedDecisionIds = [unreadable.id, unknown.id];
  const recovery = { previousPaths, reconfirmedDecisionIds };
  const watch = { files, environment: raw };
  const failure = { ok: false, reason: 'paths_unknown' };
  for (const invalid of [
    undefined, { previousPaths, reconfirmedDecisionIds: [unknown.id] },
    { previousPaths, reconfirmedDecisionIds: [unknown.id, 'GATE2-z'] },
    { previousPaths, reconfirmedDecisionIds: [...reconfirmedDecisionIds, unknown.id] },
    { previousPaths: [], reconfirmedDecisionIds },
    { previousPaths: [' '], reconfirmedDecisionIds },
  ]) {
    const recovering = { ...watch, recovery: invalid };
    expect(reviewWatchPaths(recovering, currentPaths, history.slice(0, 2))).toStrictEqual(failure);
  }
  const omitted = { ...watch, recovery: { ...recovery, previousPaths: ['other/**'] } };
  expect(reviewWatchPaths(omitted, currentPaths, history)).toStrictEqual(failure);
  const restored = { ...watch, recovery };
  const digest = hash(JSON.stringify({
    currentPaths,
    hashes: { 'other/a': hash('別'), 'src/new.ts': hash('新'), 'src/old.ts': hash('旧') },
    method: 'raw', previousPaths, reconfirmedDecisionIds,
  }));
  const baseline = { currentPaths, digest, method: 'raw', previousPaths, reconfirmedDecisionIds } as const;
  const approved = { id: 'GATE2-d', decidedAt: '2026-02-04T00:00Z', baseline };
  const expected = { ok: true, matches: ['other/a', 'src/new.ts', 'src/old.ts'], baseline };
  expect(reviewWatchPaths(restored, currentPaths, history)).toStrictEqual(expected);
  expect(reviewWatchPaths(watch, currentPaths, history, approved)).toStrictEqual(expected);
  expect(reviewWatchPaths(watch, currentPaths, [], approved)).toStrictEqual(failure);
  expect(reviewWatchPaths(watch, currentPaths, [approved, ...history])).toMatchObject({
    matches: ['src/new.ts'], baseline: { previousPaths: currentPaths },
  });
  const unconfirmed = { ...approved, baseline: { ...saved.baseline, previousPaths } };
  expect(reviewWatchPaths(watch, currentPaths, [unconfirmed, ...history])).toStrictEqual(failure);
  expect(reviewWatchPaths(watch, currentPaths, history, unconfirmed)).toStrictEqual(failure);
  expect(reviewWatchPaths(restored, currentPaths, [first])).toStrictEqual(failure);
  expect(reviewWatchPaths(restored, currentPaths, [])).toStrictEqual(failure);
});

test('matches path components and explicit dot files with deterministic glob syntax', () => {
  const watch = { environment: raw, files: [
    'lib/.a.ts', 'lib/a.ts', 'lib/a.tsx', 'lib/a.x', 'lib/abc.ts', 'lib/abctsx', 'lib/b.ts',
    'lib/n/.f', 'lib/n/c.ts', 'lib/.n/foo.ts', 'lib/λ.ts', 'main.ts', 'lib',
  ].map((path) => file(path, 'x')) };
  for (const [pattern, matches] of [
    ['lib/?.ts', ['lib/a.ts', 'lib/b.ts', 'lib/λ.ts']],
    ['lib/*a*.ts', ['lib/a.ts', 'lib/abc.ts']],
    ['lib/a.{ts,tsx}', ['lib/a.ts', 'lib/a.tsx']],
    ['lib/a.@(ts|tsx)', ['lib/a.ts', 'lib/a.tsx']],
    ['lib/?.[!x]', []],
    ['lib/[!a].ts', ['lib/b.ts', 'lib/λ.ts']],
    ['lib/**/.*', ['lib/.a.ts', 'lib/n/.f']],
    ['lib/**', ['lib/a.ts', 'lib/a.tsx', 'lib/a.x', 'lib/abc.ts', 'lib/abctsx', 'lib/b.ts', 'lib/n/c.ts', 'lib/λ.ts']],
    ['**/a.ts', ['lib/a.ts']],
    ['**/*.ts', ['lib/a.ts', 'lib/abc.ts', 'lib/b.ts', 'lib/n/c.ts', 'lib/λ.ts', 'main.ts']],
    ['lib/.n/**', ['lib/.n/foo.ts']],
  ] as const) {
    expect(reviewWatchPaths(watch, [pattern]), pattern).toMatchObject({ ok: true, matches });
  }
});

test('refuses unreadable patterns even before any source file exists', () => {
  for (const pattern of ['src/[z-a]', 'src/[x', 'src/{x', 'src/!(x).ts', 'src/{1..3}.ts']) {
    expect(reviewWatchPaths({ environment: raw, files: [] }, ['src/**', pattern]), pattern)
      .toStrictEqual({ ok: false, reason: 'paths_unknown' });
  }
});

test('requires a complete workspace directory prefix', () => {
  for (const workspacePrefix of ['pkg', '../pkg/', 'a//b/', '/pkg/', 'pkg\0/']) {
    expect(reviewWatchPaths({ workspacePrefix, environment: raw, files }, ['**/*']))
      .toStrictEqual({ ok: false, reason: 'paths_unknown' });
  }
});

test('matches wildcard characters as Unicode code points including astral characters and newlines', () => {
  const paths = ['lib/💡.ts', 'lib/💡a.ts', 'lib/光.ts', 'lib/\n.ts', 'lib/.ts'];
  const watch = { files: paths.map((path) => file(path, '内容')), environment: raw };
  for (const [pattern, matches] of [
    ['lib/?.ts', ['lib/\n.ts', 'lib/光.ts', 'lib/💡.ts']],
    ['lib/[💡].ts', ['lib/💡.ts']],
    ['lib/💡?.ts', ['lib/💡a.ts']],
    ['lib/\n.ts', ['lib/\n.ts']],
    ['lib/💡.ts', ['lib/💡.ts']],
    ['lib/{💡a,光}.ts', ['lib/光.ts', 'lib/💡a.ts']],
  ] as const) {
    expect(reviewWatchPaths(watch, [pattern]), pattern).toMatchObject({ ok: true, matches });
  }
  for (const pattern of ['src/{a,}', 'src/{ok,b*d}', 'src/@(a|?)']) {
    expect(reviewWatchPaths(watch, [pattern])).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  }
});

test('accepts unordered recovery IDs but checks every supplied and previously watched path', () => {
  const current = { ...previous, decidedAt: '2026-02-01T00:00Z', baseline: {
    ...previous.baseline, currentPaths: ['src/old.ts', 'other/**'],
  } };
  const old = [
    { id: 'GATE2-z', decidedAt: '2026-02-03T00:00Z', baseline: { commit: 'old' } },
    { id: 'GATE2-a', decidedAt: '2026-02-02T00:00Z' },
    current,
  ];
  const assess = (previousPaths: string[]) => reviewWatchPaths({
    environment: raw, files, recovery: { previousPaths, reconfirmedDecisionIds: ['GATE2-z', 'GATE2-a'] },
  }, currentPaths, old);
  const paths = current.baseline.currentPaths;
  expect(assess(paths)).toMatchObject({ ok: true, baseline: { reconfirmedDecisionIds: ['GATE2-a', 'GATE2-z'] } });
  expect(assess([...paths, ' '])).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  expect(assess(['src/old.ts'])).toStrictEqual({ ok: false, reason: 'paths_unknown' });
});

test('keeps partial alternatives and incomplete paths out of the reviewed set', () => {
  const paths = ['src/a.tz', 'src/a.xs', 'src/a.ts', 'src/a.ss', 'src/a.t', 'src/a.tsx', 'src/sub/.h/x.ts'];
  const watch = { files: paths.map((path) => file(path, '内容')), environment: raw };
  const review = () => reviewWatchPaths(watch, ['src/**/a.{ts,js}', 'src/a.ts/?']);
  expect(review).not.toThrow();
  expect(review()).toMatchObject({ matches: ['src/a.ts'] });
});

test('matches character classes by full code point even for a shared high surrogate', () => {
  const watch = { environment: raw, files: [file('lib/💡.ts', '1'), file('lib/💢.ts', '2')] };
  expect(reviewWatchPaths(watch, ['lib/[💡].ts'])).toMatchObject({ ok: true, matches: ['lib/💡.ts'] });
  expect(reviewWatchPaths(watch, ['lib/[!💡].ts'])).toMatchObject({ ok: true, matches: ['lib/💢.ts'] });
});

test('rejects empty path components without confusing an invalid pattern with zero matches', () => {
  for (const pattern of ['src//a.ts', '/src/a.ts', 'src/']) {
    const review = () => reviewWatchPaths({ environment: raw, files }, [pattern]);
    expect(review).not.toThrow();
    expect(review()).toStrictEqual({ ok: false, reason: 'paths_unknown' });
  }
});

test('recovers the initial saved scope when its own predecessor is absent', () => {
  const recorded = () => reviewWatchPaths({ environment: raw, files }, currentPaths, [previous]);
  expect(recorded).not.toThrow();
  expect(recorded()).toMatchObject({
    ok: true, matches: ['src/new.ts', 'src/old.ts'],
    baseline: { method: 'raw', previousPaths: oldPaths, currentPaths },
  });
});

test('orders dated approvals without mutating the caller', () => {
  const first = { ...previous, decidedAt: '2026-02-01T00:00Z' };
  const second = { decidedAt: '2026-02-02T00:00Z', baseline: {
    ...saved.baseline, previousPaths: oldPaths,
  } };
  for (const history of [[first, second], [second, first]]) {
    expect(reviewWatchPaths(watch, currentPaths, Object.freeze(history))).toMatchObject({
      ok: true, matches: currentPaths, baseline: { previousPaths: currentPaths },
    });
  }
  const broken = { ...second, baseline: { ...second.baseline, previousPaths: [] } };
  for (const history of [[first, broken], [broken, first]]) {
    expect(reviewWatchPaths(watch, currentPaths, history)).toStrictEqual(unknownPaths);
  }
});

test('rejects ambiguous dates and invalid timestamps', () => {
  const first = { ...previous, decidedAt: '2026-02-01T00:00Z' };
  for (const history of [[previous, first], [first, previous], [{ ...first, decidedAt: 'bad' }]]) {
    expect(reviewWatchPaths(watch, currentPaths, history)).toStrictEqual(unknownPaths);
  }
});

test('retains both sides of an interrupted transition until it is restored or reconfirmed', () => {
  const first = { ...previous, id: 'GATE2-a', decidedAt: '2026-02-01T00:00Z' };
  const middle = { id: 'GATE2-b', decidedAt: '2026-02-02T00:00Z', baseline: {
    ...saved.baseline, previousPaths: oldPaths, currentPaths: ['other/**'],
  } };
  const last = { ...saved, id: 'GATE2-c', decidedAt: '2026-02-03T00:00Z' };
  const previousPaths = ['src/old.ts', 'other/**', 'src/new.ts'];
  const recovery = { previousPaths, reconfirmedDecisionIds: [last.id] };
  for (const history of [[first, last], [last, first]]) {
    expect(reviewWatchPaths(watch, oldPaths, history)).toStrictEqual(unknownPaths);
    for (const omitted of previousPaths) {
      const partial = { ...recovery, previousPaths: previousPaths.filter((path) => path !== omitted) };
      expect(reviewWatchPaths({ ...watch, recovery: partial }, oldPaths, history)).toStrictEqual(unknownPaths);
    }
    expect(reviewWatchPaths({ ...watch, recovery }, oldPaths, history)).toMatchObject({
      ok: true, matches: ['other/a', 'src/new.ts', 'src/old.ts'], baseline: recovery,
    });
    expect(reviewWatchPaths(watch, oldPaths, [middle, ...history])).toMatchObject({
      ok: true, matches: ['src/new.ts', 'src/old.ts'], baseline: { previousPaths: currentPaths },
    });
  }
});

test.each([
  { ...saved.baseline, reconfirmedDecisionIds: ['GATE2-deleted'] },
  { ...saved.baseline, previousPaths: ['src/!(bad).ts', 'other/**'] },
  { ...saved.baseline, currentPaths: ['src/new.ts', 'src/!(bad).ts'] },
])('recovers orphaned confirmations and unreadable patterns without losing readable paths %#', (baseline) => {
  const history = [{ id: 'GATE2-c', baseline }];
  const recovery = { previousPaths: ['src/new.ts', 'other/**'], reconfirmedDecisionIds: ['GATE2-c'] };
  expect(reviewWatchPaths(watch, oldPaths, history)).toStrictEqual(unknownPaths);
  for (const previousPaths of [['src/new.ts'], ['other/**']]) {
    expect(reviewWatchPaths({ ...watch, recovery: { ...recovery, previousPaths } }, oldPaths, history))
      .toStrictEqual(unknownPaths);
  }
  expect(reviewWatchPaths({ ...watch, recovery }, oldPaths, history)).toMatchObject({
    ok: true, matches: ['other/a', 'src/new.ts', 'src/old.ts'], baseline: recovery,
  });
});

test('retains the preceding scope and unresolved IDs across simultaneous approvals', () => {
  const first = { ...previous, id: 'GATE2-a', decidedAt: '2026-02-01T00:00Z' };
  const decidedAt = '2026-02-03T00:00Z';
  const second = { id: 'GATE2-b', decidedAt, baseline: { ...saved.baseline, previousPaths: oldPaths } };
  const third = { id: 'GATE2-c', decidedAt, baseline: { ...second.baseline, currentPaths: ['other/**'] } };
  const previousPaths = ['other/**', 'src/new.ts', 'src/old.ts'];
  const legacy = { id: 'GATE2-old', decidedAt: '2026-02-02T00:00Z' };
  const recovery = { previousPaths, reconfirmedDecisionIds: [legacy.id] };
  for (const approvals of [[second, third], [third, second]]) {
    expect(reviewWatchPaths(watch, currentPaths, [first, ...approvals])).toMatchObject({
      ok: true, baseline: { previousPaths },
    });
    const tied = approvals.map((approval) => ({
      ...approval, baseline: { ...approval.baseline, reconfirmedDecisionIds: [legacy.id] },
    }));
    const history = [legacy, ...tied, first];
    expect(reviewWatchPaths(watch, currentPaths, history)).toStrictEqual(unknownPaths);
    expect(reviewWatchPaths({ ...watch, recovery }, currentPaths, history)).toMatchObject({
      ok: true, baseline: recovery,
    });
  }
});

test.each([
  ['{.opts,main.ts}', ['src/.opts', 'src/main.ts']],
  ['@(main.ts|.opts)', ['src/.opts', 'src/main.ts']],
  ['[.]opts', ['src/.opts']],
  ['.[o]pts', ['src/.opts']],
  ['*[.]opts', []],
  ['[+-0]opts', []],
  ['[!a]opts', ['src/bopts']],
  ['[^a]opts', ['src/bopts']],
  ['?opts', ['src/aopts', 'src/bopts']],
  ['*.opts', []],
  ['app/(auth)/page.tsx', ['src/app/(auth)/page.tsx']],
  ['app/@(auth|main)/page.tsx', ['src/app/auth/page.tsx']],
])('matches only explicitly named hidden files and literal parentheses for %s', (pattern, matches) => {
  const paths = ['.opts', 'aopts', 'bopts', 'main.ts', 'app/auth/page.tsx', 'app/(auth)/page.tsx'];
  const files = paths.map((path) => file('src/' + path, path));
  expect(reviewWatchPaths({ environment: raw, files }, ['src/' + pattern])).toMatchObject({ ok: true, matches });
});

test.each([
  'src/[!].ts', 'src/[^].ts', './src/**', 'src/../src/**', 'src/./x', 'src/..', '  ',
  'src/@(unclosed', 'src/@(a|(b))', 'src/?(a)', 'src/*(a)', 'src/+(a)', 'src/!(a)',
])('refuses invalid path %s even with an empty source tree', (pattern) => {
  expect(reviewWatchPaths({ environment: raw, files: [] }, [pattern])).toStrictEqual(unknownPaths);
});

test('rejects an empty definition', () => {
  expect(reviewWatchPaths(watch, [])).toStrictEqual(unknownPaths);
});

test('rejects invalid file lists even outside the selected paths', () => {
  const first = file('other/a', '1');
  const second = file('other/a', '2');
  for (const files of [[file('', 'x')], [first, second], [second, first]]) {
    expect(reviewWatchPaths({ environment: raw, files }, currentPaths))
      .toStrictEqual({ ok: false, reason: 'code_unavailable' });
  }
  expect(reviewWatchPaths({ environment: raw, files: [file('pkg/', 'x')], workspacePrefix: 'pkg/' }, ['*']))
    .toStrictEqual({ ok: false, reason: 'code_unavailable' });
});

test('replays both recorded patterns independently of a revised plan and HEAD', () => {
  const source = { environment: { kind: 'git', source: 'HEAD', previousPaths: 'unknown' }, files } as const;
  const digest = hash(JSON.stringify({
    currentPaths, hashes: { 'other/a': hash('別'), 'src/new.ts': hash('新') },
    method: 'git', previousPaths: ['other/**'],
  }));
  expect(reviewWatchPaths(source, oldPaths, [], saved)).toStrictEqual({
    ok: true, matches: ['other/a', 'src/new.ts'],
    baseline: { ...saved.baseline, method: 'git', digest },
  });
});

test('treats missing identities and mixed timestamps as unknown even during a saved review', () => {
  const review = () => reviewWatchPaths(watch, currentPaths, [previous, { ...previous, decidedAt: '2026-02-01T00:00Z' }], saved);
  expect(review).not.toThrow();
  expect(review()).toStrictEqual(unknownPaths);
  expect(reviewWatchPaths(watch, currentPaths, [{}], saved)).toStrictEqual(unknownPaths);
});

test('distinguishes an empty Git declaration from an explicitly new feature', () => {
  for (const source of ['base', 'HEAD'] as const) {
    const environment = { kind: 'git', source, previousPaths: [] } as const;
    expect(reviewWatchPaths({ files, environment }, currentPaths)).toStrictEqual(unknownPaths);
  }
});

test('rejects ambiguous watch identities, including the saved record and recovery references', () => {
  const first = { ...previous, id: 'GATE12-Order', decidedAt: '2026-02-01T00:00Z' };
  const second = { id: 'GATE12-order', decidedAt: '2026-02-02T00:00Z', baseline: { ...saved.baseline, previousPaths: oldPaths } };
  expect(reviewWatchPaths(watch, currentPaths, [first, second])).toStrictEqual(unknownPaths);
  expect(reviewWatchPaths(watch, currentPaths, [first], second)).toStrictEqual(unknownPaths);
  for (const id of ['GATE1-x', 'GATE3-x', '']) {
    const recovery = { previousPaths: oldPaths, reconfirmedDecisionIds: [id] };
    expect(reviewWatchPaths({ ...watch, recovery }, currentPaths, [{ id }])).toStrictEqual(unknownPaths);
    expect(reviewWatchPaths(watch, currentPaths, [], { ...saved, id })).toStrictEqual(unknownPaths);
  }
});

test('distinguishes malformed code paths from invalid patterns and an unknown environment', () => {
  for (const path of ['/a', 'src//a.ts', 'src/', './a.ts', 'src/./a', 'src/..', 'src/../a.ts', 'src/\0']) {
    expect(reviewWatchPaths({ ...watch, files: [file(path, 'x')] }, ['**/*']))
      .toStrictEqual({ ok: false, reason: 'code_unavailable' });
  }
  expect(reviewWatchPaths(watch, ['src/\0'])).toStrictEqual(unknownPaths);
  const env = { ...watch, environment: { kind: 'unknown' } as const };
  for (const records of [[{}], [{ decidedAt: 'bad' }], [{ id: 'GATE1-a' }]]) {
    expect(reviewWatchPaths(env, currentPaths, records, { baseline: { digest: 'old' } }))
      .toStrictEqual({ ok: false, reason: 'environment_unknown' });
  }
});

test('reports partial saved and historical watch records without throwing', () => {
  for (const baseline of ['legacy', 1, true, null]) {
    const damaged = structuredClone(saved);
    Object.assign(damaged, { baseline });
    const check = () => reviewWatchPaths(watch, currentPaths, [], damaged);
    expect(check).not.toThrow();
    expect(check()).toStrictEqual(unknownPaths);
  }
  for (const patch of [{ previousPaths: undefined }, { method: undefined }, { method: 'other' },
    { digest: undefined }, { currentPaths: null }, { previousPaths: 'bad' }]) {
    const partial = structuredClone(saved);
    Object.assign(partial.baseline, patch);
    for (const run of [() => reviewWatchPaths(watch, currentPaths, [partial]),
      () => reviewWatchPaths(watch, currentPaths, [], partial)]) {
      expect(run).not.toThrow();
      expect(run()).toStrictEqual(unknownPaths);
    }
  }
});

test('requires the exact last confirmed paths and the complete initial Git scope on recovery', () => {
  const extra = { baseline: { ...saved.baseline, previousPaths: [...oldPaths, 'other/**'] } };
  expect(reviewWatchPaths(watch, currentPaths, [previous], extra)).toStrictEqual(unknownPaths);
  const environment = { kind: 'git', source: 'HEAD', previousPaths: oldPaths } as const;
  const legacy = { id: 'GATE2-old' };
  const recovery = { previousPaths: ['other/**'], reconfirmedDecisionIds: [legacy.id] };
  expect(reviewWatchPaths({ files, environment, recovery }, currentPaths, [legacy])).toStrictEqual(unknownPaths);
  const complete = { ...recovery, previousPaths: ['other/**', ...oldPaths] };
  expect(reviewWatchPaths({ files, environment, recovery: complete }, currentPaths, [legacy]))
    .toMatchObject({ ok: true, matches: ['other/a', 'src/new.ts', 'src/old.ts'], baseline: complete });
});

test('preserves every readable path from a damaged baseline during explicit recovery', () => {
  const id = 'GATE12-old';
  const recovery = { previousPaths: ['src/**', 'other/**'], reconfirmedDecisionIds: [id] };
  const valid = { ...saved.baseline, currentPaths: ['src/**'] };
  for (const patch of [{ digest: 'bad' }, { reconfirmedDecisionIds: ['GATE1-invalid'] },
    { reconfirmedDecisionIds: [42] }, { currentPaths: ['src/**', 42] }]) {
    const baseline = structuredClone(valid);
    Object.assign(baseline, patch);
    const assess = (previousPaths: string[]) => reviewWatchPaths({
      ...watch, recovery: { ...recovery, previousPaths },
    }, currentPaths, [{ id, baseline }]);
    expect(() => assess(currentPaths)).not.toThrow();
    for (const missing of [['src/**'], ['other/**'], currentPaths]) expect(assess(missing)).toStrictEqual(unknownPaths);
    expect(assess(recovery.previousPaths)).toMatchObject({
      ok: true, matches: ['other/a', 'src/new.ts', 'src/old.ts'], baseline: recovery,
    });
  }
});

test('rejects dot segments formed by adjacent alternatives and character classes', () => {
  for (const part of [
    '@(..)', '@(.|..)', '{.,..}', '{x,.}.', '.@(x|.)', '{x,.}@(y|.)',
    '[.]', '.[.]', '[.][.]', '{x,.}[.]', '[.]@(x|.)', '.[!a]', '.[--0]',
    '[.]?', '.?', '{x,.}?', '@(.|x)?',
  ]) {
    expect(reviewWatchPaths(watch, ['src/' + part + '/a.ts']), part).toStrictEqual(unknownPaths);
  }
  const names = ['.opts', 'foo..bar', '..suffix', '...'];
  const selected = { ...watch, files: names.map(path => file(path, path)) };
  expect(reviewWatchPaths({ ...watch, files: [file('b', 'b')] }, ['[!a]'])).toMatchObject({ ok: true, matches: ['b'] });
  for (const pattern of ['...', '{x,.}.@(x|.)']) {
    expect(reviewWatchPaths(selected, [pattern])).toMatchObject({ ok: true, matches: ['...'] });
  }
  expect(reviewWatchPaths(selected, ['{.,x}opts', 'foo@(..)bar', '@(..)suffix', '.{..,x}']))
    .toMatchObject({ ok: true, matches: [...names].sort() });
});

test('validates the initial Git scope before treating it as a list of paths', () => {
  for (const value of ['old', null, [1], [' '], Array<string>(1)]) {
    const environment = { kind: 'git', previousPaths: value, source: 'base' } as unknown as WatchEnvironment;
    expect(reviewWatchPaths({ files, environment }, currentPaths)).toStrictEqual(unknownPaths);
  }
});

test('checks saved timestamps against every prior design approval', () => {
  const first = { ...previous, decidedAt: '2026-02-01T00:00Z' };
  const checked = (decidedAt: string) => reviewWatchPaths(watch, currentPaths, [first], {
    ...saved, baseline: { ...saved.baseline, previousPaths: oldPaths }, decidedAt,
  });
  for (const time of ['bad', '2026-01-31T23:59Z', '2026-02-01T09:00+09:00']) {
    expect(() => checked(time)).not.toThrow();
    expect(checked(time)).toStrictEqual(unknownPaths);
  }
  expect(checked('2026-02-01T00:00:00.0001Z')).toMatchObject({ ok: true, matches: ['src/new.ts', 'src/old.ts'] });
  expect(reviewWatchPaths(watch, currentPaths, [], { ...saved, decidedAt: 'bad' })).toStrictEqual(unknownPaths);
});

test('requires a well formed recovery even with no readable legacy patterns', () => {
  const id = 'GATE2-old';
  const history = [{ id }];
  const malformed: typeof watch = { ...watch };
  Object.assign(malformed, { recovery: null });
  const check = () => reviewWatchPaths(malformed, currentPaths, history);
  expect(check).not.toThrow();
  expect(check()).toStrictEqual(unknownPaths);
  for (const patch of [{ previousPaths: undefined }, { previousPaths: 'src' }, { previousPaths: [1] },
    { reconfirmedDecisionIds: id }, { reconfirmedDecisionIds: null }, { reconfirmedDecisionIds: undefined }]) {
    const recovery = { previousPaths: oldPaths, reconfirmedDecisionIds: [id] };
    Object.assign(recovery, patch);
    expect(() => reviewWatchPaths({ ...watch, recovery }, currentPaths, history)).not.toThrow();
    expect(reviewWatchPaths({ ...watch, recovery }, currentPaths, history)).toStrictEqual(unknownPaths);
  }
  const recovery = { previousPaths: oldPaths, reconfirmedDecisionIds: [id] };
  expect(reviewWatchPaths({ ...watch, recovery }, currentPaths, history)).toMatchObject({
    ok: true, matches: ['src/new.ts', 'src/old.ts'],
  });
});

test.each(['saved', 'previous'] as const)('snapshots the %s watch definition before reading its scope', kind => {
  const id = 'GATE2-old';
  const history = [{ id, decidedAt: '2026-02-01T00:00Z', baseline: { commit: 'old' } }];
  const paths = ['src/**'];
  const ids = [id];
  const current = ['other/**'];
  const reads = [0, 0, 0, 0];
  function once(i: number) {
    reads[i] = reads[i]! + 1;
    return reads[i] === 1;
  }
  Object.defineProperty(paths, 0, { get: () => once(0) ? 'src/**' : 'elsewhere/**' });
  Object.defineProperty(ids, 0, { get: () => once(1) ? id : 'GATE2-new' });
  Object.defineProperty(current, 0, { get: () => once(2) ? 'other/**' : 'elsewhere/**' });
  const baseline = { ...saved.baseline, previousPaths: paths, reconfirmedDecisionIds: ids,
    get currentPaths() { return once(3) ? current : ['elsewhere/**']; } };
  const record = { id: 'GATE2-current', decidedAt: '2026-02-02T00:00Z', baseline };
  const review = kind === 'saved' ? reviewWatchPaths(watch, currentPaths, history, record)
    : reviewWatchPaths(watch, currentPaths, [...history, record]);
  if (!review.ok) expect.fail(review.reason);
  expect(review.matches).toStrictEqual(kind === 'saved' ? ['other/a', 'src/new.ts', 'src/old.ts'] : ['other/a', 'src/new.ts']);
  expect(review.baseline.previousPaths).toStrictEqual(kind === 'saved' ? ['src/**'] : ['other/**']);
  expect(review.baseline.reconfirmedDecisionIds).toStrictEqual(kind === 'saved' ? [id] : undefined);
  expect(reads).toStrictEqual([1, 1, 1, 1]);
});

test('rejects invalid current watch lists without coercion or exceptions', () => {
  for (const value of ['old', null, undefined, Array<string>(1), [3]]) {
    const check = () => reviewWatchPaths(watch, value as string[]);
    expect(check).not.toThrow();
    expect(check()).toStrictEqual(unknownPaths);
  }
});

test.each(['Git', 'recovery', 'current'] as const)('binds the first %s scope to both matches and digest', kind => {
  const id = 'GATE2-old';
  const old = [{ id, baseline: { commit: 'old' } }];
  function run(paths: string[], ids: string[]) {
    if (kind === 'Git') {
      return reviewWatchPaths({ files, environment: { kind: 'git', source: 'base', previousPaths: paths } }, currentPaths);
    }
    if (kind === 'recovery') {
      return reviewWatchPaths({ ...watch, recovery: { previousPaths: paths, reconfirmedDecisionIds: ids } }, currentPaths, old);
    }
    return reviewWatchPaths(watch, paths);
  }
  const expected = run(['src/**'], [id]);
  expect(expected).toMatchObject({ ok: true, matches: ['src/new.ts', 'src/old.ts'] });
  const paths = ['src/**'];
  const ids = [id];
  let pathReads = 0;
  let idReads = 0;
  Object.defineProperty(paths, 0, { get: () => pathReads++ ? 'src/new.ts' : 'src/**' });
  Object.defineProperty(ids, 0, { get: () => idReads++ ? 'GATE2-changed' : id });
  const actual = run(paths, ids);
  expect(actual).toStrictEqual(expected);
  expect(pathReads).toBe(1);
  expect(idReads).toBe(kind === 'recovery' ? 1 : 0);
});

test('uses the initial environment for both scope and comparison method', () => {
  const git = { kind: 'git', source: 'base', previousPaths: oldPaths } as const;
  const initial = reviewWatchPaths({ files, environment: git }, currentPaths);
  let reads = 0;
  expect(reviewWatchPaths({ files, get environment() { return reads++ ? raw : git; } }, currentPaths))
    .toStrictEqual(initial);
  let kinds = 0;
  const environment = { ...git, get kind() { return kinds++ ? 'non_git' : 'git'; } } as WatchEnvironment;
  expect(reviewWatchPaths({ files, environment }, currentPaths)).toStrictEqual(initial);
});

test('preserves an unknown environment supplied through a prototype getter', () => {
  class UnknownEnvironment {
    get kind() { return 'unknown' as const; }
  }
  expect(reviewWatchPaths({ files, environment: new UnknownEnvironment() }, currentPaths))
    .toStrictEqual({ ok: false, reason: 'environment_unknown' });
});

test('uses one file name for validation, selection and hashing', () => {
  let reads = 0;
  const entry = { ...files[0]!, get path() { return reads++ ? 'qa/other' : 'src/new.ts'; } };
  expect(reviewWatchPaths({ ...watch, files: [entry] }, currentPaths))
    .toStrictEqual(reviewWatchPaths(watch, currentPaths));
});

test('detects repeated file objects while reading names afresh on the next call', () => {
  let reads = 0;
  const entry = { ...files[0]!, get path() { return reads++ ? 'src/b.ts' : 'src/a.ts'; } };
  expect(reviewWatchPaths({ ...watch, files: [entry, entry] }, ['src/**']))
    .toStrictEqual({ ok: false, reason: 'code_unavailable' });
  expect(reviewWatchPaths({ ...watch, files: [entry] }, ['src/**']))
    .toStrictEqual(reviewWatchPaths({ ...watch, files: [file('src/b.ts', '新')] }, ['src/**']));
});
