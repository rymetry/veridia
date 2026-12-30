import { expect, test, vi } from 'vitest';
import { main } from '../src/main.ts';
import { contextFor, emptyWorkspace } from './streams.ts';

test('only the CLI process filters SQLite experimental warnings, even after repeated starts', async () => {
  const sqlite = 'SQLite is an experimental feature and might change at any time';
  const context = contextFor(await emptyWorkspace());
  const forwarded = vi.fn();
  const host = {
    ...context,
    argv: ['node', 'veridia', 'status'],
    cwd: () => context.cwd,
    emitWarning: forwarded,
    exitCode: undefined,
  };
  vi.stubGlobal('process', host);
  try {
    await main({ ...host } as unknown as Parameters<typeof main>[0]);
    expect(process.emitWarning).toBe(forwarded);
    await main(process);
    const filter = process.emitWarning;
    await main(process);
    expect(process.emitWarning).toBe(filter);
    expect(host.exitCode).toBe(0);
    process.emitWarning(sqlite, 'ExperimentalWarning');
    process.emitWarning(sqlite, 'Warning');
    process.emitWarning('other', 'ExperimentalWarning', 'TEST');
    expect(forwarded.mock.calls).toEqual([
      [sqlite, 'Warning'],
      ['other', 'ExperimentalWarning', 'TEST'],
    ]);
    expect(forwarded.mock.contexts).toEqual([host, host]);
  } finally {
    vi.unstubAllGlobals();
  }
});
