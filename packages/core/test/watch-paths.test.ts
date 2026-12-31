import { expect, test } from 'vitest';
import { reviewWatchPaths, type WatchEnvironment } from '../src/watch-paths.ts';
import { file, hash } from './gate-fixtures.ts';

const files = [
  file('src/new.ts', '新'), file('src/old.ts', '旧'), file('other/a', '別'),
  file('qa/features/a.yaml', '正本'), file('.veridia/index.db', '索引'),
];
const raw = { kind: 'non_git' } as const;
const unborn = { kind: 'unborn' } as const;
const currentPaths = ['src/new.ts'];
const oldPaths = ['src/old.ts'];
const previous = { baseline: { method: 'raw', digest: '0'.repeat(64), previousPaths: ['legacy'], currentPaths: oldPaths } } as const;
const saved = { baseline: { ...previous.baseline, previousPaths: ['other/**'], currentPaths } };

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
      baseline: { previousPaths: ['other/**', 'src/old.ts'] },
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
  const next = { decidedAt: '2026-02-02T00:00Z', baseline: {
    ...previous.baseline, previousPaths: [], currentPaths,
  } };
  const watch = { environment: raw, files };
  const review = reviewWatchPaths(watch, currentPaths, [next, first]);
  expect(review).toMatchObject({
    ok: true, matches: ['other/a', 'src/new.ts', 'src/old.ts'],
    baseline: { previousPaths: broad, currentPaths },
  });
  expect(reviewWatchPaths(watch, currentPaths, [first])).toStrictEqual(review);
  const claimed = { ...next, baseline: { ...next.baseline, previousPaths: currentPaths } };
  expect(reviewWatchPaths(watch, currentPaths, [claimed, first])).toStrictEqual(review);
  const proper = { decidedAt: '2026-02-03T00:00Z', baseline: {
    ...next.baseline, previousPaths: broad,
  } };
  expect(reviewWatchPaths(watch, currentPaths, [proper, next, first])).toMatchObject({
    ok: true, matches: ['src/new.ts'], baseline: { previousPaths: currentPaths },
  });
});

test('retains all simultaneous scopes and applies later transitions in chronological order', () => {
  const first = { ...previous, decidedAt: '2026-02-01T00:00Z' };
  const tie = { ...saved, decidedAt: '2026-02-01T09:00+09:00' };
  const next = { decidedAt: '2026-02-01T00:00:00.0001Z', baseline: {
    ...saved.baseline, previousPaths: ['src/new.ts', 'src/old.ts'], currentPaths: ['other/**'],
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
