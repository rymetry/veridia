import { EventEmitter } from 'node:events';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { installSolver } from '../src/solver-cache.ts';

const { get, clock } = vi.hoisted(() => ({ get: vi.fn(), clock: { delay: 0 } }));
vi.mock('node:https', () => ({ get }));
vi.mock('node:perf_hooks', () => ({
  performance: { now: () => performance.now() + clock.delay },
}));
vi.mock('node:timers', () => ({
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (id: NodeJS.Timeout) => clearTimeout(id),
}));

class Socket extends EventEmitter {
  destroy = vi.fn();
}

const smoke = vi.fn();
let cache: string;
let request: Socket;
let response: Socket & { statusCode: number };

beforeEach(async () => {
  cache = await mkdtemp(join(tmpdir(), 'download-'));
  request = new Socket();
  response = Object.assign(new Socket(), { statusCode: 200 });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.advanceTimersByTime(1_234);
  clock.delay = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function start(status = 200) {
  const receiving = Promise.withResolvers<void>();
  get.mockImplementationOnce(() => {
    queueMicrotask(() => {
      response.statusCode = status;
      request.emit('response', response);
      receiving.resolve();
    });
    return request;
  });
  const done = installSolver(cache, smoke);
  await Promise.race([receiving.promise, done]);
  return { done };
}

async function expectFailure(done: ReturnType<typeof installSolver>, message: string) {
  // ダウンロードの完了を待つ前に、失敗を検知した時点で切断したことを確かめる。
  await vi.advanceTimersByTimeAsync(0);
  expect(get).toHaveBeenCalledExactlyOnceWith('https://registry.npmjs.org/z3-solver/-/z3-solver-4.15.4.tgz');
  expect(request.destroy).toHaveBeenCalledOnce();
  expect(response.destroy).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  expect(await done).toMatchObject({
    ok: false, code: 'SOLVER_SETUP_FAILED', message: expect.stringContaining(message),
  });
  expect(smoke).not.toHaveBeenCalled();
  expect(await readdir(join(cache, 'solver', 'generations'))).toStrictEqual([]);
}

test.each([199, 201, 302, 500])('disconnects immediately on HTTP %i', async (status) => {
  const { done } = await start(status);
  await expectFailure(done, `HTTP ${status}`);
});

test('disconnects on the first byte beyond the compressed size limit', async () => {
  const { done } = await start();
  const chunk = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 64; i++) response.emit('data', chunk);
  await vi.advanceTimersByTimeAsync(0);
  expect(request.destroy).not.toHaveBeenCalled();
  expect(response.destroy).not.toHaveBeenCalled();
  response.emit('data', Buffer.alloc(1));
  await expectFailure(done, '受信量');
});

test('disconnects at the hard deadline despite ongoing traffic', async () => {
  const { done } = await start();
  await vi.advanceTimersByTimeAsync(59_999);
  response.emit('data', Buffer.alloc(2));
  expect(request.destroy).not.toHaveBeenCalled();
  expect(response.destroy).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expectFailure(done, '制限時間');
});

test('refuses a late end event even before the timer runs', async () => {
  const { done } = await start();
  clock.delay = 60_000;
  response.emit('end');
  await expectFailure(done, '制限時間');
});

test.each(['request', 'response'])('propagates a %s error and disconnects both sides', async (side) => {
  const { done } = await start();
  const stream = side === 'request' ? request : response;
  expect(() => stream.emit('error', new Error('ECONNRESET'))).not.toThrow();
  await expectFailure(done, 'ECONNRESET');
});

test('rejects a corrupt archive at the last permitted millisecond before smoke', async () => {
  const { done } = await start();
  clock.delay = 59_999;
  response.emit('data', Buffer.from('bad gzip'));
  response.emit('end');
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(await done).toMatchObject({
    ok: false, code: 'SOLVER_SETUP_FAILED', message: expect.stringContaining('SHA-512'),
  });
  expect(get).toHaveBeenCalledOnce();
  expect(smoke).not.toHaveBeenCalled();
  expect(await readdir(join(cache, 'solver', 'generations'))).toStrictEqual([]);
});
