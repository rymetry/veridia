import { expect, test, vi } from 'vitest';
import type { Initialization } from '@veridia/core';
import { runCli } from '../src/index.ts';
import { contextFor, parseLine } from './streams.ts';

// 一部だけを確かめられない Git は用意しにくいので、答えを差し替える。
const initialize = vi.hoisted(() => vi.fn<() => Promise<Initialization>>());
vi.mock('@veridia/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@veridia/core')>()),
  initializeWorkspace: initialize,
}));

const ADVICE = expect.stringContaining('もう一度 init を実行してください。');

test.each([
  ['effective', []],
  ['overridden', [expect.stringContaining('打ち消されています。')]],
  ['unverified', [expect.stringContaining('確かめられませんでした。'), ADVICE]],
] as const)(
  'running again is advised when a single setting could not be verified: %s',
  async (state, warnings) => {
    const git = {
      localFilesIgnored: 'effective',
      artifactsIncluded: 'effective',
      generatedCollapsed: 'effective',
      bytesPreserved: state,
    } as const;
    initialize.mockResolvedValue({ files: [], git });
    const context = contextFor('here');
    expect(await runCli(['init', '--json'], context)).toBe(0);
    expect(parseLine(context.stdout.text)['data'].warnings).toEqual(warnings);
  },
);
