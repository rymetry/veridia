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
