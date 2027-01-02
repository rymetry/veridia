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

const guidance =
  'npm で z3-solver@5.5.0 を入れるか、別に用意した Z3 を VERIDIA_Z3_PATH か VERIDIA_CACHE_DIR で指定できます。';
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

async function expectFailure(done: ReturnType<typeof installSolver>, reason: string) {
  // ダウンロードの完了を待つ前に、失敗を検知した時点で切断したことを確かめる。
  await vi.advanceTimersByTimeAsync(0);
  expect(get).toHaveBeenCalledExactlyOnceWith('https://registry.npmjs.org/z3-solver/-/z3-solver-5.5.0.tgz');
  expect(request.destroy).toHaveBeenCalledOnce();
  expect(response.destroy).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  expect(await done).toMatchObject({
    ok: false, code: 'SOLVER_SETUP_FAILED', message: `ソルバを導入できませんでした。 Error: ${reason} ${guidance}`,
  });
  expect(smoke).not.toHaveBeenCalled();
  expect(await readdir(join(cache, 'solver', 'generations'))).toStrictEqual([]);
}

test.each([199, 201, 302, 500])('disconnects immediately on HTTP %i', async (status) => {
  const { done } = await start(status);
  await expectFailure(done, `ソルバの取得に失敗しました（HTTP ${status}）。`);
});

test('disconnects on the first byte beyond the compressed size limit', async () => {
  const { done } = await start();
  const chunk = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 64; i++) response.emit('data', chunk);
  await vi.advanceTimersByTimeAsync(0);
  expect(request.destroy).not.toHaveBeenCalled();
  expect(response.destroy).not.toHaveBeenCalled();
  response.emit('data', Buffer.alloc(1));
  await expectFailure(done, 'ソルバの受信量が上限を超えました。');
});

test('disconnects at the hard deadline despite ongoing traffic', async () => {
  const { done } = await start();
  await vi.advanceTimersByTimeAsync(59_999);
  response.emit('data', Buffer.alloc(2));
  expect(request.destroy).not.toHaveBeenCalled();
  expect(response.destroy).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expectFailure(done, 'ソルバの取得が制限時間を超えました。');
});

test('refuses a late end event even before the timer runs', async () => {
  const { done } = await start();
  clock.delay = 60_000;
  response.emit('end');
  await expectFailure(done, 'ソルバの取得が制限時間を超えました。');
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
    ok: false, code: 'SOLVER_SETUP_FAILED', message: 'ソルバを導入できませんでした。 Error: 配布物の SHA-512 が一致しません。',
  });
  expect(get).toHaveBeenCalledOnce();
  expect(smoke).not.toHaveBeenCalled();
  expect(await readdir(join(cache, 'solver', 'generations'))).toStrictEqual([]);
});

async function failConnection(error: Error) {
  get.mockImplementationOnce(() => {
    queueMicrotask(() => request.emit('error', error));
    return request;
  });
  const result = await installSolver(cache, smoke);
  expect(request.destroy).toHaveBeenCalledOnce();
  expect(smoke).not.toHaveBeenCalled();
  expect(await readdir(join(cache, 'solver', 'generations'))).toStrictEqual([]);
  return result;
}

const tunnel = 'Failed to establish tunnel to registry.npmjs.org:443 via ';
const denied = ': HTTP/1.1 407 Proxy Authentication Required';

test.each([
  ['TLS failure', 'self-signed certificate in certificate chain', 'self-signed certificate in certificate chain'],
  ['proxy without credentials', `${tunnel}http://127.0.0.1:8080/${denied}`, `${tunnel}http://127.0.0.1:8080/${denied}`],
  ['proxy with credentials', `${tunnel}http://user:pass@127.0.0.1:8080/${denied}`, `${tunnel}http://***@127.0.0.1:8080/${denied}`],
  [
    'password with URL delimiters, spaces and line breaks',
    `${tunnel}http://user:p@s s%2Fw//o\nr@d@127.0.0.1:8080/${denied}`, `${tunnel}http://***@127.0.0.1:8080/${denied}`,
  ],
  // 認証情報の終わりを確定できないので、理由が欠けても最後の @ まで伏せる。
  ['@ in the proxy reason', `${tunnel}http://user:pass@127.0.0.1:8080/: 407 ask it@example.com`, `${tunnel}http://***@example.com`],
])('explains how to proceed without exposing credentials: %s', async (_name, message, reason) => {
  expect(await failConnection(new Error(message))).toMatchObject({
    ok: false, code: 'SOLVER_SETUP_FAILED', message: `ソルバを導入できませんでした。 Error: ${reason} ${guidance}`,
  });
});

test.each([
  ['http://user:pass@127.0.0.1:8080/', 'http://***@127.0.0.1:8080/'],
  ['http://@127.0.0.1:8080/', 'http://***@127.0.0.1:8080/'],
  ['//user:pass@127.0.0.1:8080/', '//***@127.0.0.1:8080/'],
  ['//@', '//***@'],
  ['a@b http://127.0.0.1:8080/', 'a@b http://127.0.0.1:8080/'],
  ['user@host', 'user@host'],
  ['a/@host', 'a/@host'],
])('redacts only from the first // to the last @: %s', async (text, redacted) => {
  // 名前が空の Error は message だけの文字列になり、先頭から始まる場合も試せる。
  expect(await failConnection(Object.assign(new Error(text), { name: '' }))).toMatchObject({
    ok: false, code: 'SOLVER_SETUP_FAILED', message: `ソルバを導入できませんでした。 ${redacted} ${guidance}`,
  });
});
