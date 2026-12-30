import { expect, test, vi } from 'vitest';
import { main } from '../src/main.ts';
import { contextFor, emptyWorkspace } from './streams.ts';

const sqlite = 'SQLite is an experimental feature and might change at any time';

async function cliHost() {
  const context = contextFor(await emptyWorkspace());
  return {
    ...context,
    argv: ['node', 'veridia', 'status'],
    cwd: () => context.cwd,
    emitWarning: vi.fn(),
    exitCode: undefined,
  };
}

test('only the CLI process filters SQLite experimental warnings, even after repeated starts', async () => {
  const host = await cliHost();
  const forwarded = host.emitWarning;
  vi.stubGlobal('process', host);
  try {
    await main({ ...host } as unknown as Parameters<typeof main>[0]);
    expect(process.emitWarning).toBe(forwarded);
    await main(process);
    const filter = process.emitWarning;
    await main(process);
    expect(process.emitWarning).toBe(filter);
    expect(host.exitCode).toBe(0);
    const options = { type: 'ExperimentalWarning', code: 'TEST', detail: 'more' };
    const experimental = Object.assign(new Error(sqlite), { name: 'ExperimentalWarning' });
    const ordinary = new Error(sqlite);
    const unrelated = Object.assign(new Error('other'), { name: 'ExperimentalWarning' });
    process.emitWarning(sqlite, 'ExperimentalWarning');
    process.emitWarning(sqlite, options);
    process.emitWarning(experimental);
    process.emitWarning(experimental, 'Warning');
    process.emitWarning(sqlite);
    process.emitWarning(sqlite, 'Warning');
    process.emitWarning(sqlite, { type: 'Warning' });
    process.emitWarning(sqlite, { code: 'TEST' });
    process.emitWarning(sqlite, Error);
    // JavaScript からの不正な引数は元の emitWarning に検証させる。
    Reflect.apply(process.emitWarning, host, [sqlite, null]);
    process.emitWarning(ordinary, 'ExperimentalWarning');
    process.emitWarning(ordinary, options);
    process.emitWarning(unrelated);
    process.emitWarning('other', options);
    process.emitWarning('other', 'ExperimentalWarning', 'TEST');
    expect(forwarded.mock.calls).toEqual([
      [sqlite],
      [sqlite, 'Warning'],
      [sqlite, { type: 'Warning' }],
      [sqlite, { code: 'TEST' }],
      [sqlite, Error],
      [sqlite, null],
      [ordinary, 'ExperimentalWarning'],
      [ordinary, options],
      [unrelated],
      ['other', options],
      ['other', 'ExperimentalWarning', 'TEST'],
    ]);
    expect(new Set(forwarded.mock.contexts)).toEqual(new Set([host]));
  } finally {
    vi.unstubAllGlobals();
  }
});

test('replacing and restoring emitWarning filters each active emitter once', async () => {
  const host = await cliHost();
  const first = host.emitWarning;
  vi.stubGlobal('process', host);
  try {
    await main(process);
    const originalFilter = process.emitWarning;
    const replacement = vi.fn();
    process.emitWarning = replacement;
    await main(process);
    process.emitWarning(sqlite, 'ExperimentalWarning');
    process.emitWarning('other', 'ExperimentalWarning');
    expect(replacement.mock.calls).toEqual([['other', 'ExperimentalWarning']]);
    expect(first.mock.calls).toEqual([]);
    process.emitWarning = originalFilter;
    await main(process);
    expect(process.emitWarning).toBe(originalFilter);
    process.emitWarning(sqlite, 'ExperimentalWarning');
    process.emitWarning('restored', 'Warning');
    expect(first.mock.calls).toEqual([['restored', 'Warning']]);
  } finally {
    vi.unstubAllGlobals();
  }
});
