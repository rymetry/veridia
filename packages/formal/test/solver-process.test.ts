import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runQueryBatch, runWithSolverSession, type RunnerOptions } from '../src/runner.ts';
import { runSolverProcess } from '../src/solver-process.ts';
import type { QueryAnswer, SequentialSolverSession, SmtQuery } from '../src/types.ts';

const { spawn, clock } = vi.hoisted(() => ({ spawn: vi.fn(), clock: { delay: 0 } }));
vi.mock('node:child_process', () => ({ spawn }));
vi.mock('node:perf_hooks', () => ({
  performance: { now: () => performance.now() + clock.delay },
}));
vi.mock('node:timers', () => ({
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (id: NodeJS.Timeout) => clearTimeout(id),
}));

const options: RunnerOptions = {
  solver: { kind: 'native', stage: 'native', source: 'env', location: '/bin/z3', version: null },
  timeoutMs: 2_000, env: {}, cwd: process.cwd(), tempDir: process.cwd(),
};
const hello = '(:name "Z3")\n(:version "5.5.0")\n';
const query = { id: 'check', script: '(assert true)', rlimit: 111 };
const model: SmtQuery = {
  id: 'model', script: '(declare-const x Int)', rlimit: 222, outputs: [{ name: 'x', sort: { kind: 'int' } }],
};
const flush = () => vi.advanceTimersByTimeAsync(0);

function emitError(target: EventEmitter, code: string) {
  expect(() => target.emit('error', Object.assign(new Error(code), { code }))).not.toThrow();
}

// 必要なイベントをすべて渡した後に、次の期限や別のイベントを待たず結果を返すことを確かめる。
async function settled<T>(result: Promise<T>): Promise<T> {
  const returned = vi.fn();
  const rejected = vi.fn();
  void result.then(returned, rejected);
  await flush();
  expect(rejected).not.toHaveBeenCalled();
  expect(returned).toHaveBeenCalledOnce();
  return result;
}

class Pipe extends EventEmitter {
  destroy = vi.fn();
}

class Child extends EventEmitter {
  pid: number | undefined = 42;
  exitCode: number | null = null;
  signalCode: string | null = null;
  input: string[] = [];
  stdin = Object.assign(new Pipe(), {
    write: (frame: string) => this.input.push(frame),
    end: (frame: string) => this.input.push(frame),
  });
  stdout = new Pipe();
  stderr = new Pipe();
  unref = vi.fn();
  kill = vi.fn((signal: string) => {
    this.exit(null, signal);
    this.close();
    return true;
  });

  exit(code: number | null = 0, signal: string | null = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }

  close() {
    this.emit('close', this.exitCode, this.signalCode);
  }

  marker(suffix: string) {
    const request = this.input.shift();
    const marker = request?.match(/\(echo "([^"]+)"\)/)?.[1];
    expect(marker?.endsWith(':' + suffix)).toBe(true);
    if (suffix === 'exit') expect(request).toBe(`(echo "${marker}")\n(exit)\n`);
    return marker + '\n';
  }

  send(text: string) {
    this.stdout.emit('data', Buffer.from(text));
  }

  async reply(suffix: string, text = '') {
    this.send(text + this.marker(suffix));
    await flush();
  }

  async greet() {
    this.emit('spawn');
    await this.reply('handshake', hello);
  }

  async finish() {
    await this.reply('exit');
    this.stdout.emit('end');
    this.exit();
    this.close();
  }
}

let child: Child;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  clock.delay = 0;
  child = new Child();
  spawn.mockReset().mockReturnValue(child);
});
afterEach(() => vi.useRealTimers());

test('waits for buffered stdout and close after exit, even beyond the live process grace', async () => {
  const result = runQueryBatch(options, [query]);
  const returned = vi.fn();
  void result.then(returned);
  await child.greet();
  await child.reply('check-smt', 'sat\n');
  child.exit();
  // 終了後の出力待ちに適用するのは、起動時の全体期限だけ。
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1_001);
  const marker = child.marker('exit');
  child.send(' \n' + marker.slice(0, -1) + '\r');
  child.send('\n');
  child.stdout.emit('end');
  await flush();
  expect(returned).not.toHaveBeenCalled();
  child.close();
  expect(await settled(result)).toStrictEqual({
    status: 'completed', value: [{ id: 'check', status: 'sat', values: {} }],
    solver: { ...options.solver, version: '5.5.0' }, committed: undefined,
  });
  expect(child.kill).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test('reaps a live process immediately on EOF without the exit marker', async () => {
  const result = runQueryBatch(options, [query]);
  await child.greet();
  await child.reply('check-smt', 'sat\n');
  child.marker('exit');
  child.stdout.emit('end');
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', phase: 'shutdown', reason: 'premature_exit', signal: 'SIGKILL',
    message: expect.stringContaining('premature_exit'),
  });
  expect(performance.now()).toBe(0);
});

test.each(['EPIPE', 'ERR_STREAM_DESTROYED'])('requires exit acknowledgement despite %s', async (code) => {
  const result = runQueryBatch(options, [query]);
  await child.greet();
  await child.reply('check-smt', 'unsat\n');
  emitError(child.stdin, code);
  expect(child.kill).not.toHaveBeenCalled();
  child.exit();
  child.stdout.emit('end');
  child.close();
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', phase: 'shutdown', reason: 'premature_exit', exitCode: 0,
  });
  expect(child.kill).not.toHaveBeenCalled();
});

test.each([
  [900, 'solver_timeout'], [1_000, 'solver_timeout'], [1_001, 'shutdown_timeout'],
] as const)('uses the earlier shutdown limit with %i ms left', async (timeoutMs, reason) => {
  const result = runQueryBatch({ ...options, timeoutMs }, []);
  await child.greet();
  await child.reply('exit');
  await vi.advanceTimersByTimeAsync(Math.min(timeoutMs, 1_000) - 1);
  expect(child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(await settled(result)).toMatchObject({
    phase: 'shutdown', ...(reason === 'solver_timeout'
      ? { status: 'solver_timeout', timeoutMs, message: expect.stringContaining(String(timeoutMs)) }
      : { status: 'solver_error', reason }),
  });
});

test.each([[7, null], [null, 'SIGTERM']] as const)(
  'reports abnormal termination with code %s and signal %s',
  async (exitCode, signal) => {
    const result = runQueryBatch(options, []);
    await child.greet();
    await child.reply('exit');
    child.stdout.emit('end');
    child.exit(exitCode, signal);
    child.close();
    expect(await settled(result)).toMatchObject({
      status: 'solver_error', reason: 'nonzero_exit', exitCode, signal, phase: 'shutdown',
    });
    expect(child.kill).not.toHaveBeenCalled();
  },
);

test.each(['handshake', 'check', 'checkpoint', 'close'])(
  'rejects a late %s without waiting for a delayed timer', async (stage) => {
    const accepted = vi.fn();
    const result = runWithSolverSession<number, number>(options, async (session) => {
      accepted('entered');
      await session.query(query);
      accepted('answered');
      await session.checkpoint(5);
      accepted('committed');
      return 7;
    });
    child.emit('spawn');
    if (stage === 'handshake') clock.delay = options.timeoutMs + 1;
    await child.reply('handshake', hello);
    if (stage !== 'handshake') {
      if (stage === 'check') clock.delay = options.timeoutMs + 1;
      await child.reply('check-smt', 'sat\n');
    }
    if (stage === 'checkpoint' || stage === 'close') {
      if (stage === 'checkpoint') clock.delay = options.timeoutMs + 1;
      await child.reply('checkpoint');
    }
    if (stage === 'close') {
      await child.reply('exit');
      child.stdout.emit('end');
      child.exit();
      clock.delay = options.timeoutMs + 1;
      child.close();
    }
    expect(accepted.mock.calls.flat()).toEqual({
      handshake: [], check: ['entered'], checkpoint: ['entered', 'answered'],
      close: ['entered', 'answered', 'committed'],
    }[stage]);
    const outcome = await settled(result);
    expect(outcome).toMatchObject({
      status: 'solver_timeout', timeoutMs: options.timeoutMs,
      phase: stage === 'handshake' ? 'handshake' : stage === 'close' ? 'shutdown' : 'before_checkpoint',
    });
    expect(outcome.committed).toEqual(stage === 'close' ? { value: 5 } : undefined);
    expect(outcome).not.toHaveProperty('value');
  },
);

test('allows the exact hard deadline when the timer has not fired', async () => {
  const result = runWithSolverSession<QueryAnswer, number>(options, async (session) => {
    const answer = await session.query(query);
    await session.checkpoint(1);
    return answer;
  });
  clock.delay = options.timeoutMs;
  await child.greet();
  await child.reply('check-smt', 'unsat\n');
  await child.reply('checkpoint');
  await child.finish();
  expect(await settled(result)).toMatchObject({
    status: 'completed', committed: { value: 1 }, value: { id: 'check', status: 'unsat' },
  });
});

test.each([
  ['reply', 'protocol_error'], ['timeout', 'solver_timeout'], ['unknown', 'solver_unknown'],
] as const)('keeps the exact frozen value after a subsequent %s', async (event, status) => {
  type Snapshot = { checks: { passed: boolean }[] };
  let frozen: Snapshot | undefined;
  const result = runWithSolverSession<QueryAnswer, Snapshot>(options, async (session) => {
    const original = { checks: [{ passed: true }] };
    frozen = await session.checkpoint(original);
    original.checks[0]!.passed = false;
    return session.query(model);
  });
  await child.greet();
  await child.reply('checkpoint');
  if (event === 'timeout') {
    await vi.advanceTimersByTimeAsync(options.timeoutMs);
  } else if (event === 'reply') {
    await child.reply('check-smt', 'sat\n');
    await child.reply('value', '((x true))\n');
  } else {
    await child.reply('check-smt', 'unknown\n');
    await child.reply('check-sat', 'unknown\n');
    await child.reply('reason', '(:reason-unknown "incomplete")\n');
    await child.finish();
  }
  const outcome = await settled(result);
  if (status === 'solver_unknown') {
    expect(outcome).toMatchObject({
      status: 'completed', value: { id: 'model', status: 'solver_unknown', reason: 'incomplete' },
    });
  } else {
    expect(outcome).toMatchObject({
      phase: 'after_checkpoint', ...(event === 'timeout'
        ? { status, timeoutMs: options.timeoutMs }
        : { status: 'solver_error', reason: status }),
    });
    expect(outcome).not.toHaveProperty('value');
  }
  expect(outcome.committed?.value).toBe(frozen);
  expect(frozen).toStrictEqual({ checks: [{ passed: true }] });
  expect(Object.isFrozen(frozen?.checks[0])).toBe(true);
});

test.each(['timeout', 'protocol_error'])('discards snapshots on unconfirmed %s and absorbs late errors', async (event) => {
  child.kill.mockReturnValue(false);
  const result = runWithSolverSession<QueryAnswer, number>(options, async (session) => {
    await session.checkpoint(7);
    return session.query(query);
  });
  const streams = [child, child.stdin, child.stdout, child.stderr];
  const active = new Set(streams.flatMap((target) => target.listeners('error')));
  await child.greet();
  await child.reply('checkpoint');
  if (event === 'timeout') await vi.advanceTimersByTimeAsync(options.timeoutMs);
  else await child.reply('check-smt', 'unsupported\n');
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  await vi.advanceTimersByTimeAsync(249);
  expect(child.stdout.destroy).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(child.stdin.destroy).toHaveBeenCalledOnce();
  expect(child.stdout.destroy).toHaveBeenCalledOnce();
  expect(child.stderr.destroy).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1_749);
  expect(child.unref).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(child.unref).toHaveBeenCalledOnce();
  const outcome = await settled(result);
  expect(outcome).toStrictEqual({
    status: 'solver_error', phase: 'after_checkpoint', reason: 'termination_unconfirmed',
    message: event === 'timeout'
      ? 'ソルバの終了を確認できません。初期異常は solver_timeout です。'
      : expect.stringMatching(/protocol_error.*\[after_checkpoint\] \[check-sat-using smt\]/),
    exitCode: null, signal: null, solver: { ...options.solver, version: '5.5.0' },
    ...(event === 'timeout' ? { timeoutMs: options.timeoutMs } : {}),
  });
  const before = structuredClone(outcome);
  for (const target of streams) {
    // 未回収の子にセッションを参照する監視リスナーを残さない。
    expect(target.listeners('error').some((listener) => active.has(listener))).toBe(false);
    emitError(target, 'late');
  }
  expect(child.listenerCount('exit')).toBe(0);
  expect(child.listenerCount('close')).toBe(0);
  expect(child.stdout.listenerCount('data')).toBe(0);
  expect(child.stdout.listenerCount('end')).toBe(0);
  expect(child.stderr.listenerCount('data')).toBe(0);
  child.send('extra');
  child.stdout.emit('end');
  child.exit(1);
  child.close();
  expect(outcome).toStrictEqual(before);
  expect(child.kill).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test('accepts an exit during the second recovery interval and preserves the first failure', async () => {
  child.kill.mockReturnValue(false);
  const result = runQueryBatch(options, []);
  await vi.advanceTimersByTimeAsync(options.timeoutMs);
  emitError(child.stderr, 'late');
  await vi.advanceTimersByTimeAsync(1_999);
  child.exit(null, 'SIGKILL');
  await flush();
  expect(await settled(result)).toMatchObject({
    status: 'solver_timeout', phase: 'handshake', timeoutMs: options.timeoutMs,
  });
  expect(child.unref).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test.each([false, true])('cleans up a thrown callback, confirmed=%s', async (confirmed) => {
  if (!confirmed) child.kill.mockReturnValue(false);
  const cause = new Error('callback');
  const result = runWithSolverSession(options, async () => { throw cause; });
  const rejected = result.catch((error: unknown) => error);
  await child.greet();
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  await vi.advanceTimersByTimeAsync(2_000);
  const error = await settled(rejected);
  if (confirmed) expect(error).toBe(cause);
  else expect(error).toMatchObject({ cause, message: expect.stringMatching(/終了/) });
  expect(child.unref).toHaveBeenCalledTimes(confirmed ? 0 : 1);
});

test.each(['exit', 'end', 'close', 'child', 'EPIPE', 'ERR_STREAM_DESTROYED', 'stdout', 'stderr'])(
  'refuses %s before shutdown and keeps partial answers private', async (event) => {
    const result = runQueryBatch(options, [query, model]);
    await child.greet();
    await child.reply('check-smt', 'unsat\n');
    if (event === 'exit') {
      child.exit();
      child.close();
    } else if (event === 'close') {
      child.exitCode = 0;
      child.close();
      child.exit();
    } else if (event === 'end') child.stdout.emit('end');
    else if (event === 'child') emitError(child, 'lost');
    else if (event === 'stdout' || event === 'stderr') emitError(child[event], 'read');
    else emitError(child.stdin, event);
    const outcome = await settled(result);
    expect(outcome).toMatchObject({
      status: 'solver_error', phase: 'before_checkpoint',
      reason: event === 'stdout' || event === 'stderr' ? 'protocol_error' : 'premature_exit',
    });
    expect(outcome).not.toHaveProperty('value');
    expect(outcome.committed).toBeUndefined();
    expect(child.kill).toHaveBeenCalledTimes(event === 'exit' || event === 'close' ? 0 : 1);
  },
);

test.each(['synchronous', 'asynchronous'])('handles %s spawn failure without killing a process', async (kind) => {
  if (kind === 'synchronous') spawn.mockImplementation(() => { throw new Error('invalid cwd'); });
  const result = runQueryBatch(options, []);
  if (kind === 'asynchronous') {
    child.pid = undefined;
    emitError(child, 'ENOENT');
    child.close();
  }
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', phase: 'handshake', reason: 'spawn_failed', exitCode: null, signal: null,
    message: 'ソルバの実行に失敗しました（spawn_failed）。',
  });
  expect(child.kill).not.toHaveBeenCalled();
  expect(child.unref).not.toHaveBeenCalled();
  expect(child.listenerCount('spawn')).toBe(0);
});

test.each([
  ['(:name "other") (:version "1")', 'non_z3_binary'],
  ['(:name "Z3")', 'handshake_failed'],
])('rejects an invalid initial reply %s', async (reply, reason) => {
  const callback = vi.fn();
  const result = runWithSolverSession(options, callback);
  child.emit('spawn');
  await child.reply('handshake', reply + '\n');
  expect(await settled(result)).toMatchObject({ status: 'solver_error', phase: 'handshake', reason });
  expect(callback).not.toHaveBeenCalled();
});

test.each(['before', 'after', 'separate', 'stdin', 'stderr', 'stdout'] as const)(
  'rejects missing shutdown integrity: %s', async (mode) => {
    const result = runQueryBatch(options, []);
    await child.greet();
    const marker = child.marker('exit');
    if (mode === 'before') child.send('unexpected\n' + marker);
    else if (mode === 'after') child.send(marker + ';comment');
    else {
      child.send(marker);
      if (mode === 'separate') child.send('extra');
      else if (mode === 'stdin' || mode === 'stdout' || mode === 'stderr') {
        emitError(child[mode], 'io');
      }
    }
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    const outcome = await settled(result);
    expect(outcome).toMatchObject({
      status: 'solver_error', phase: 'shutdown',
      reason: mode === 'stdin' ? 'premature_exit' : 'protocol_error',
    });
    const details = {
      before: '終了マーカーの前', after: 'マーカーの後', separate: '応答待ちでない',
      stdout: 'stdout の読み取り', stderr: 'stderr の読み取り',
    };
    if (mode !== 'stdin') {
      expect(outcome).toHaveProperty('message', expect.stringContaining('shutdown'));
      expect(outcome).toHaveProperty('message', expect.stringContaining(details[mode]));
    }
  },
);

test('checks the entire checkpoint barrier response before committing', async () => {
  const result = runWithSolverSession<number, number>(options, (session) => session.checkpoint(1));
  await child.greet();
  await child.reply('checkpoint', '; not empty\n');
  const outcome = await settled(result);
  expect(outcome).toMatchObject({
    status: 'solver_error', phase: 'before_checkpoint', reason: 'protocol_error',
    message: expect.stringMatching(/before_checkpoint.*チェックポイント/),
  });
  expect(outcome.committed).toBeUndefined();
});

test('keeps a pre-checkpoint unknown for diagnostics but refuses to commit it', async () => {
  const result = runWithSolverSession<QueryAnswer[], number>(options, async (session) => {
    const answers = [await session.query(query), await session.query(model)];
    expect(() => session.checkpoint(4)).toThrow(/判定不能/);
    return answers;
  });
  await child.greet();
  await child.reply('check-smt', 'unknown\n');
  await child.reply('check-sat', 'unknown\n');
  await child.reply('reason', '(:reason-unknown "undecided")\n');
  await child.reply('check-smt', 'unsat\n');
  await child.finish();
  expect(await settled(result)).toMatchObject({
    status: 'completed', committed: undefined,
    value: [{ id: 'check', status: 'solver_unknown', reason: 'undecided' }, { id: 'model', status: 'unsat' }],
  });
});

test.each(['sat', 'unsat'])('commits after the second command decides %s', async (reply) => {
  const result = runWithSolverSession<QueryAnswer, string>(options, async (session) => {
    const answer = await session.query(query);
    await session.checkpoint(answer.status);
    return answer;
  });
  await child.greet();
  await child.reply('check-smt', 'unknown\n');
  await child.reply('check-sat', reply + '\n');
  await child.reply('checkpoint');
  await child.finish();
  expect(await settled(result)).toMatchObject({
    status: 'completed', committed: { value: reply }, value: { id: 'check', status: reply },
  });
});

test.each(['completed', 'protocol_error'])('never exposes harmless stderr output when %s', async (outcome) => {
  const result = runQueryBatch(options, [query]);
  const warn = () => child.stderr.emit('data', Buffer.from('WARNING: (error "private-diagnostic")\n'));
  child.emit('spawn');
  warn();
  await child.reply('handshake', hello);
  warn();
  if (outcome === 'completed') {
    await child.reply('check-smt', 'sat\n');
    warn();
    await child.finish();
    expect(await settled(result)).toStrictEqual({
      status: 'completed', value: [{ id: 'check', status: 'sat', values: {} }],
      solver: { ...options.solver, version: '5.5.0' }, committed: undefined,
    });
    expect(child.kill).not.toHaveBeenCalled();
  } else {
    await child.reply('check-smt', 'unsupported\n');
    expect(await settled(result)).toStrictEqual({
      status: 'solver_error', phase: 'before_checkpoint', reason: 'protocol_error',
      message: 'ソルバの実行に失敗しました（protocol_error）。' +
        '[before_checkpoint] [check-sat-using smt] 充足可能性の判定結果が不正です。',
      solver: { ...options.solver, version: '5.5.0' }, exitCode: null, signal: 'SIGKILL',
    });
  }
});

test('checks parallel operations, plain snapshots, and single use before writing a barrier', async () => {
  const symbol = Symbol('name');
  const result = runWithSolverSession<unknown, unknown>(options, async (session) => {
    const cycle: unknown[] = [];
    cycle.push(cycle);
    const invalid = [
      [cycle, /循環参照/], [new Date(), /プレーン/], [{ run() {} }, /関数/],
      [{ [symbol]: new Set() }, /プレーン/], [new class extends Array {}(), /配列/],
      [{ get dynamic() { throw new Error('must not run'); } }, /アクセサ/],
    ] as const;
    for (const [value, reason] of invalid) {
      expect(() => session.checkpoint(value)).toThrow(TypeError);
      expect(() => session.checkpoint(value)).toThrow(reason);
    }
    const pending = session.query(query);
    expect(() => session.query(query)).toThrow(/待って/);
    expect(() => session.checkpoint(1)).toThrow(/待って/);
    await pending;
    const nested = Object.assign(Object.create(null), { data: null, size: 4n });
    const barrier = session.checkpoint({ first: nested, second: nested, [symbol]: [false] });
    expect(() => session.query(query)).toThrow(/待って/);
    expect(() => session.checkpoint(2)).toThrow(/待って/);
    nested.size = 0n;
    const snapshot = await barrier;
    expect(() => session.checkpoint(3)).toThrow(/すでに/);
    return snapshot;
  });
  await child.greet();
  await child.reply('check-smt', 'sat\n');
  await child.reply('checkpoint');
  await child.finish();
  const outcome = await settled(result);
  expect(outcome.status).toBe('completed');
  const snapshot = outcome.committed?.value;
  expect(snapshot).toEqual({
    first: { data: null, size: 4n }, second: { data: null, size: 4n }, [symbol]: [false],
  });
});

test.each(['stdout', 'stderr'] as const)('enforces the cumulative %s byte limit across chunks', async (stream) => {
  const limit = stream === 'stdout' ? 16 * 1024 * 1024 : 1024 * 1024;
  const result = runQueryBatch(options, []);
  child.emit('spawn');
  const text = stream === 'stdout' ? hello : '診断';
  child[stream].emit('data', Buffer.from(text));
  child[stream].emit('data', Buffer.alloc(limit - Buffer.byteLength(text), ' '));
  expect(child.kill).not.toHaveBeenCalled();
  child[stream].emit('data', Buffer.from(' '));
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', phase: 'handshake', reason: 'output_limit_exceeded',
  });
});

test('decodes split UTF-8 and split markers without accepting unframed data', async () => {
  const result = runQueryBatch(options, []);
  child.emit('spawn');
  const marker = child.marker('handshake');
  const reply = Buffer.from(hello.replace('5.5.0', '版') + marker);
  for (const byte of reply) child.stdout.emit('data', Buffer.of(byte));
  await flush();
  await child.reply('exit');
  child.send('\r\n\t ');
  child.stdout.emit('end');
  child.exit();
  child.close();
  expect(await settled(result)).toMatchObject({ status: 'completed', solver: { version: '版' } });
});

test('returns the exact payload when a long line and CRLF marker span many chunks', async () => {
  const marker = 'nonce:0:value.0.1';
  const exitMarker = 'nonce:exit.*+?^$()[]{}|\\';
  const result = runSolverProcess({
    ...options, executable: options.solver.location, args: [],
    exit: { frame: 'exit\n', marker: exitMarker },
  }, (transport) => transport.exchange('query\n', marker));
  child.emit('spawn');
  const payload = '値' + 'a'.repeat(128 * 1024) + marker + '\r\nnonce:0:value.0x1\r\n末尾\r\n';
  const bytes = Buffer.from(payload + marker + '\r');
  for (let i = 0; i < bytes.length; i += 4096) {
    child.stdout.emit('data', bytes.subarray(i, i + 4096));
  }
  child.send('\n');
  await flush();
  expect(child.input).toStrictEqual(['query\n', 'exit\n']);
  child.send(exitMarker + '\n');
  child.stdout.emit('end');
  child.exit();
  child.close();
  expect(await settled(result)).toStrictEqual({ ok: true, value: payload });
});

test('rejects malformed UTF-8 rather than interpreting replacement characters as data', async () => {
  const result = runQueryBatch(options, []);
  child.emit('spawn');
  child.send('(:name "Z3") (:version "');
  child.stdout.emit('data', Buffer.of(0xff));
  await child.reply('handshake', '")\n');
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', reason: 'protocol_error', message: expect.stringMatching(/handshake.*UTF-8/),
  });
});

test('propagates the parallel call error even if the first promise is abandoned', async () => {
  const result = runWithSolverSession(options, async (session) =>
    Promise.all([session.query(query), session.query(model)]));
  const rejected = result.catch((error: unknown) => error);
  await child.greet();
  expect(await settled(rejected)).toMatchObject({ message: expect.stringMatching(/待って/) });
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(child.input).toHaveLength(1);
});

test('sends a numbered marker for every query and a separate empty checkpoint barrier', async () => {
  let saved: SequentialSolverSession<number[]> | undefined;
  const result = runWithSolverSession<number[], number[]>(options, async (session) => {
    saved = session;
    await session.query(query);
    await session.query(model);
    const sparse: number[] = [];
    sparse[1] = 1;
    return session.checkpoint(sparse);
  });
  child.emit('spawn');
  const nonce = child.input[0]?.match(/"([^:"]+):handshake"/)?.[1];
  expect(nonce).toMatch(/\S/);
  await child.reply('handshake', hello);
  expect(child.input[0]).toContain(`(echo "${nonce}:0:check-smt")`);
  await child.reply('check-smt', 'unsat\n');
  expect(child.input[0]).toContain(`(echo "${nonce}:1:check-smt")`);
  await child.reply('check-smt', 'unknown\n');
  expect(child.input[0]).toContain(`(echo "${nonce}:1:check-sat")`);
  await child.reply('check-sat', 'sat\n');
  expect(child.input[0]).toContain(`(echo "${nonce}:1:value")`);
  await child.reply('value', '((x 1))\n');
  expect(child.input).toStrictEqual([`(echo "${nonce}:checkpoint")\n`]);
  await child.reply('checkpoint');
  await child.finish();
  const outcome = await settled(result);
  expect(outcome.status).toBe('completed');
  expect(outcome.committed?.value).toStrictEqual([, 1]);
  expect(() => saved?.query(query)).toThrow(/通信を終了/);
  expect(child.input).toStrictEqual([]);
});

test.each(['5.5.0', '4.15.4'])(
  'applies max_power_expansion only to the value frame for Z3 %s', async (version) => {
    const result = runQueryBatch(options, [query, model]);
    child.emit('spawn');
    const nonce = child.input[0]?.match(/"([^:"]+):handshake"/)?.[1];
    expect(nonce).toMatch(/\S/);
    await child.reply('handshake', `(:name "Z3")\n(:version "${version}")\n`);

    const header = (rlimit: number) => `(reset)\n(set-option :rlimit ${rlimit})\n(set-option :print-success false)\n` +
      '(set-option :produce-models true)\n(set-option :warning false)\n';
    expect(child.input).toStrictEqual([
      `${header(111)}(assert true)\n(check-sat-using smt)\n(echo "${nonce}:0:check-smt")\n`,
    ]);
    await child.reply('check-smt', 'unknown\n');
    expect(child.input).toStrictEqual([
      `${header(111)}(assert true)\n(check-sat)\n(echo "${nonce}:0:check-sat")\n`,
    ]);
    await child.reply('check-sat', 'unknown\n');
    expect(child.input).toStrictEqual([
      `(get-info :reason-unknown)\n(echo "${nonce}:0:reason")\n`,
    ]);
    await child.reply('reason', '(:reason-unknown timeout)\n');

    expect(child.input).toStrictEqual([
      `${header(222)}(declare-const x Int)\n(check-sat-using smt)\n(echo "${nonce}:1:check-smt")\n`,
    ]);
    await child.reply('check-smt', 'sat\n');
    const getValue = version === '5.5.0'
      ? '(set-option :rewriter.max_power_expansion 16777216)\n(get-value (x))\n(set-option :rewriter.max_power_expansion 2)'
      : '(get-value (x))';
    expect(child.input).toStrictEqual([`${getValue}\n(echo "${nonce}:1:value")\n`]);
    await child.reply('value', '((x 1))\n');
    await child.finish();
    expect(await settled(result)).toStrictEqual({
      status: 'completed',
      solver: { ...options.solver, version },
      committed: undefined,
      value: [
        { id: 'check', status: 'solver_unknown', reason: 'timeout' },
        { id: 'model', status: 'sat', values: { x: { kind: 'int', value: '1' } } },
      ],
    });
  },
);

test.each(['handshake', 'before_checkpoint', 'shutdown'])(
  'preserves the phase of an unconfirmed timeout in %s', async (phase) => {
    child.kill.mockReturnValue(false);
    const result = runQueryBatch({ ...options, timeoutMs: 50 }, [query]);
    if (phase !== 'handshake') await child.greet();
    if (phase === 'shutdown') await child.reply('check-smt', 'sat\n');
    await vi.advanceTimersByTimeAsync(2_050);
    expect(await settled(result)).toStrictEqual({
      status: 'solver_error', reason: 'termination_unconfirmed', phase, timeoutMs: 50,
      signal: null, exitCode: null, message: expect.stringContaining('solver_timeout'),
      solver: { ...options.solver, version: phase === 'handshake' ? null : '5.5.0' },
    });
  },
);

test('rejects a callback that returns while its query is still pending', async () => {
  const result = runWithSolverSession(options, async (session) => {
    void session.query(query);
    return 1;
  });
  const rejected = result.catch((error: unknown) => error);
  await child.greet();
  expect(await settled(rejected)).toMatchObject({ message: expect.stringMatching(/完了前/) });
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
});

test('requires EOF even with both the final marker and a clean exit', async () => {
  const result = runQueryBatch(options, []);
  await child.greet();
  await child.reply('exit');
  child.exit();
  child.close();
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', reason: 'premature_exit', phase: 'shutdown',
  });
});

test('requires exit for success but accepts exitCode for recovery after close', async () => {
  const result = runQueryBatch(options, []);
  await child.greet();
  await child.reply('exit');
  child.stdout.emit('end');
  child.exitCode = 0;
  child.close();
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', reason: 'premature_exit', phase: 'shutdown', exitCode: 0,
  });
  expect(child.kill).not.toHaveBeenCalled();
  expect(child.unref).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test.each(['exitCode', 'signalCode'] as const)(
  'never sends another command or signal when %s shows the child has exited',
  async (property) => {
    const result = runQueryBatch(options, []);
    child.emit('spawn');
    if (property === 'exitCode') child.exitCode = 0;
    else child.signalCode = 'SIGKILL';
    await child.reply('handshake', hello);
    expect(child.input).toHaveLength(0);
    expect(child.kill).not.toHaveBeenCalled();
    child.exit(child.exitCode, child.signalCode);
    child.close();
    expect(await settled(result)).toMatchObject({
      status: 'solver_error', reason: 'premature_exit', phase: 'before_checkpoint',
    });
  },
);

test.each([999, 1_000, 1_001])('rechecks the hard deadline when grace expires %i ms late', async (delay) => {
  const result = runQueryBatch(options, []);
  await child.greet();
  await child.reply('exit');
  clock.delay = delay;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await settled(result)).toMatchObject({
    phase: 'shutdown', ...(delay >= 1_000
      ? { status: 'solver_timeout', timeoutMs: options.timeoutMs }
      : { status: 'solver_error', reason: 'shutdown_timeout' }),
  });
});

test('deducts spawn time from the hard timeout and stops a pending operation', async () => {
  const caught = vi.fn();
  clock.delay = 60;
  spawn.mockImplementation(() => {
    clock.delay += 123;
    return child;
  });
  const result = runWithSolverSession(options, async (session) => session.query(query).catch(caught));
  await child.greet();
  await vi.advanceTimersByTimeAsync(options.timeoutMs - 124);
  expect(child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(caught).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    message: expect.stringContaining('通信を終了'),
  }));
  expect(await settled(result)).toMatchObject({
    status: 'solver_timeout', phase: 'before_checkpoint', timeoutMs: options.timeoutMs,
  });
});

test('does not commit if a stream fails just as the barrier response arrives', async () => {
  const result = runWithSolverSession<number, number>(options, (session) => session.checkpoint(9));
  await child.greet();
  child.send(child.marker('checkpoint'));
  emitError(child.stderr, 'failed');
  const outcome = await settled(result);
  expect(outcome).toMatchObject({
    status: 'solver_error', phase: 'before_checkpoint', reason: 'protocol_error',
  });
  expect(outcome.committed).toBeUndefined();
});

test('refuses a model containing an enum symbol outside the requested set', async () => {
  const result = runQueryBatch(options, [{
    id: 'palette', script: '(declare-datatypes () ((Color blue red))) (declare-const x Color)', rlimit: 333,
    outputs: [{ name: 'x', sort: { kind: 'enum', symbols: ['blue'] } }],
  }]);
  await child.greet();
  await child.reply('check-smt', 'sat\n');
  await child.reply('value', '((x red))\n');
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', phase: 'before_checkpoint', reason: 'protocol_error',
    message: expect.stringMatching(/before_checkpoint.*モデル値/),
  });
});

test('checks the time again before writing a step if input processing exceeded the budget', async () => {
  const result = runQueryBatch(options, [{
    ...query,
    get script() {
      clock.delay = options.timeoutMs + 1;
      return query.script;
    },
  }]);
  await child.greet();
  expect(child.input).toStrictEqual([]);
  expect(await settled(result)).toMatchObject({
    status: 'solver_timeout', phase: 'before_checkpoint', timeoutMs: options.timeoutMs,
  });
});

test('does not start shutdown if the callback returns after the deadline', async () => {
  const result = runWithSolverSession(options, async () => {
    clock.delay = options.timeoutMs + 1;
    return 'late';
  });
  await child.greet();
  expect(child.input).toStrictEqual([]);
  expect(await settled(result)).toMatchObject({
    status: 'solver_timeout', phase: 'before_checkpoint', timeoutMs: options.timeoutMs,
  });
});

test('preserves a confirmed snapshot through a shutdown failure', async () => {
  const result = runWithSolverSession<number, number>(options, (session) => session.checkpoint(5));
  await child.greet();
  await child.reply('checkpoint');
  child.stdout.emit('end');
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', phase: 'shutdown', reason: 'premature_exit', committed: { value: 5 },
  });
});

test('marks a synchronous spawn failure as confirmed without initiating shutdown', async () => {
  spawn.mockImplementation(() => { throw new Error('invalid cwd'); });
  const callback = vi.fn();
  const outcome = await runSolverProcess({
    ...options, executable: options.solver.location, args: ['-in', '-smt2'],
    exit: { frame: '(exit)\n', marker: 'stop' },
  }, callback);
  expect(outcome).toStrictEqual({
    ok: false, failure: 'spawn_failed', confirmed: true, shutdown: false,
    exitCode: null, signal: null,
  });
  expect(callback).not.toHaveBeenCalled();
});

test.each(['early', 'nonzero'] as const)('detects an %s exit even if a pipe stays open', async (event) => {
  const early = event === 'early';
  const result = runQueryBatch(options, early ? [query] : []);
  await child.greet();
  if (!early) await child.reply('exit');
  child.exit(early ? 0 : 9);
  await vi.advanceTimersByTimeAsync(250);
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', phase: early ? 'before_checkpoint' : 'shutdown',
    reason: early ? 'premature_exit' : 'nonzero_exit', exitCode: early ? 0 : 9,
  });
  expect(child.kill).not.toHaveBeenCalled();
});

test('does not expire the grace period for a dead child awaiting the exit event', async () => {
  const result = runQueryBatch(options, []);
  await child.greet();
  child.exitCode = 0;
  await vi.advanceTimersByTimeAsync(1_000);
  await child.finish();
  expect(await settled(result)).toMatchObject({ status: 'completed', value: [] });
});

test('removes the grace timer when an unconfirmed shutdown must be abandoned', async () => {
  child.kill.mockReturnValue(false);
  const result = runQueryBatch(options, []);
  await child.greet();
  child.stdout.emit('end');
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', reason: 'termination_unconfirmed', phase: 'shutdown',
  });
  expect(vi.getTimerCount()).toBe(0);
});

test('a late callback cannot trigger a second recovery of an unconfirmed process', async () => {
  const pause = Promise.withResolvers<void>();
  child.kill.mockReturnValue(false);
  const result = runWithSolverSession(options, () => pause.promise);
  await child.greet();
  await vi.advanceTimersByTimeAsync(options.timeoutMs + 2_000);
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', reason: 'termination_unconfirmed', phase: 'before_checkpoint',
  });
  pause.resolve();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(child.unref).toHaveBeenCalledOnce();
  expect(child.input).toStrictEqual([]);
});

test('accepts a late spawn error without a pid during recovery', async () => {
  child.kill.mockReturnValue(false);
  child.pid = undefined;
  const result = runQueryBatch(options, []);
  await vi.advanceTimersByTimeAsync(options.timeoutMs + 251);
  emitError(child, 'ENOENT');
  expect(await settled(result)).toMatchObject({
    status: 'solver_timeout', phase: 'handshake', timeoutMs: options.timeoutMs,
  });
  expect(child.unref).not.toHaveBeenCalled();
});

// 実際の Node では通常一致する通知が食い違っても、異常の報告を打ち消さない。
test.each([
  ['exit', 0, 'SIGTERM'],
  ['close', 0, 'SIGTERM'],
  ['close', 7, null],
] as const)('rejects conflicting %s status %s %s during shutdown', async (event, code, signal) => {
  const result = runQueryBatch(options, []);
  await child.greet();
  await child.reply('exit');
  child.stdout.emit('end');
  if (event === 'exit') {
    child.exit(code, signal);
    child.emit('close', 0, null);
  } else {
    child.exit();
    child.emit('close', code, signal);
  }
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', reason: 'nonzero_exit', phase: 'shutdown',
  });
  expect(child.kill).not.toHaveBeenCalled();
});

test.each([
  ['script', new SyntaxError('getter')], ['script', new TypeError('getter')],
  ['rlimit', new SyntaxError('getter')], ['rlimit', new TypeError('getter')],
])('propagates unexpected %s access errors after reaping the child: %s', async (property, cause) => {
  const unreadable = Object.defineProperty({ ...query }, property, { get() { throw cause; } });
  const result = runQueryBatch(options, [unreadable]);
  const rejected = result.catch((error: unknown) => error);
  await child.greet();
  expect(await settled(rejected)).toBe(cause);
  expect(child.input).toStrictEqual([]);
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
});

test('reads each query property once even when the check is repeated', async () => {
  const reads: PropertyKey[] = [];
  const observed = new Proxy(model, {
    get(target, property, receiver) {
      reads.push(property);
      return Reflect.get(target, property, receiver);
    },
  });
  const result = runQueryBatch(options, [observed]);
  await child.greet();
  await child.reply('check-smt', 'unknown\n');
  await child.reply('check-sat', 'sat\n');
  await child.reply('value', '((x 1))\n');
  await child.finish();
  expect(await settled(result)).toMatchObject({
    status: 'completed', value: [{ id: 'model', status: 'sat', values: { x: { kind: 'int', value: '1' } } }],
  });
  expect(reads.sort()).toStrictEqual(['id', 'outputs', 'rlimit', 'script']);
});

test.each([
  [{ script: '(assert true' }, /\[before_checkpoint\] \[入力検証\] .*閉じ括弧/],
  [{ rlimit: 0 }, /\[before_checkpoint\] \[入力検証\] .*rlimit/],
])('treats malformed input %j as a protocol error before the first query write', async (malformed, message) => {
  const result = runQueryBatch(options, [{ ...query, ...malformed }]);
  await child.greet();
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', phase: 'before_checkpoint', reason: 'protocol_error',
    message: expect.stringMatching(message),
  });
  expect(child.input).toStrictEqual([]);
});

test('reports the failed check after a checkpoint without disclosing solver output', async () => {
  const result = runWithSolverSession<QueryAnswer, string>(options, async (session) => {
    await session.checkpoint('verified');
    return session.query({ id: 'private-id', script: '(assert private-input)', rlimit: 444 });
  });
  await child.greet();
  await child.reply('checkpoint');
  await child.reply('check-smt', '(error "line 9 column 40: unexpected character private-output")\n');
  const outcome = await settled(result);
  expect(outcome).toMatchObject({
    status: 'solver_error', phase: 'after_checkpoint', reason: 'protocol_error',
    message: expect.stringMatching(/protocol_error.*\[after_checkpoint\] \[check-sat-using smt\] 充足可能性の判定結果/),
    committed: { value: 'verified' },
  });
  expect(JSON.stringify(outcome)).not.toMatch(/private-|unexpected character/);
});

const undecided = ['check-smt', 'check-sat'];
test.each<[suffix: string, operation: string, undecided: string[], reply: string]>([
  ['check-smt', 'check-sat-using smt', [], 'private-first private-second'],
  ['check-smt', 'check-sat-using smt', [], '(private-unclosed'],
  ['check-smt', 'check-sat-using smt', [], 'private-status'],
  ['check-sat', 'check-sat', ['check-smt'], 'private-first private-second'],
  ['check-sat', 'check-sat', ['check-smt'], '(private-unclosed'],
  ['check-sat', 'check-sat', ['check-smt'], 'private-status'],
  ['value', 'get-value', [], 'private-first private-second'],
  ['value', 'get-value', ['check-smt'], 'private-extra)'],
  ['value', 'get-value', [], '((private-other 5))'],
  ['value', 'get-value', ['check-smt'], '((x private-type))'],
  ['reason', 'get-info :reason-unknown', undecided, 'private-first private-second'],
  ['reason', 'get-info :reason-unknown', undecided, ';private-comment'],
  ['reason', 'get-info :reason-unknown', undecided, '((private-other 5))'],
  ['reason', 'get-info :reason-unknown', undecided, '(:reason-unknown (private-reason))'],
])('identifies the operation for an invalid %s reply (%s) after undecided %j: %j', async (suffix, operation, prior, reply) => {
  const result = runQueryBatch(options, [model]);
  await child.greet();
  for (const check of prior) await child.reply(check, 'unknown\n');
  if (suffix === 'value') await child.reply(prior.length ? 'check-sat' : 'check-smt', 'sat\n');
  await child.reply(suffix, reply + '\n');
  expect(child.input).toStrictEqual([]);
  const outcome = await settled(result);
  expect(outcome).toMatchObject({
    status: 'solver_error', phase: 'before_checkpoint', reason: 'protocol_error',
    message: expect.stringContaining(`[before_checkpoint] [${operation}] `),
  });
  expect(JSON.stringify(outcome)).not.toContain('private-');
});

test.each([570, 2_001])('keeps a snapshot when exit wins the recovery timer after %i ms', async (elapsed) => {
  child.kill.mockReturnValue(false);
  const result = runWithSolverSession<QueryAnswer, number>(options, async (session) => {
    await session.checkpoint(7);
    return session.query(query);
  });
  await child.greet();
  await child.reply('checkpoint');
  await child.reply('check-smt', 'unsupported\n');
  await vi.advanceTimersByTimeAsync(250);
  clock.delay = elapsed - 250;
  // タイマーが遅れている間に届く終了通知だけでも回収を確認できる。
  child.emit('exit', null, 'SIGKILL');
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', phase: 'after_checkpoint', reason: 'protocol_error',
    committed: { value: 7 }, signal: 'SIGKILL',
  });
  expect(child.unref).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test.each(['exitCode', 'signalCode'] as const)('checks %s again at the recovery cutoff', async (property) => {
  child.kill.mockReturnValue(false);
  const result = runWithSolverSession<QueryAnswer, number>(options, async (session) => {
    await session.checkpoint(7);
    return session.query(query);
  });
  await child.greet();
  await child.reply('checkpoint');
  await child.reply('check-smt', 'unsupported\n');
  await vi.advanceTimersByTimeAsync(1_999);
  if (property === 'exitCode') child.exitCode = 0;
  else child.signalCode = 'SIGKILL';
  clock.delay = 430;
  await vi.advanceTimersByTimeAsync(1);
  expect(await settled(result)).toMatchObject({
    status: 'solver_error', phase: 'after_checkpoint', reason: 'protocol_error',
    committed: { value: 7 }, exitCode: child.exitCode, signal: child.signalCode,
  });
  expect(child.unref).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test('accepts a pidless error before a delayed recovery timer fires', async () => {
  child.pid = undefined;
  const result = runQueryBatch(options, []);
  await vi.advanceTimersByTimeAsync(options.timeoutMs + 250);
  clock.delay = 1_800;
  emitError(child, 'ENOENT');
  expect(await settled(result)).toMatchObject({
    status: 'solver_timeout', phase: 'handshake', timeoutMs: options.timeoutMs,
  });
  expect(child.kill).not.toHaveBeenCalled();
  expect(child.unref).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test.each([false, true])('supports short internal recovery limits with early close=%s', async (early) => {
  child.kill.mockReturnValue(false);
  const result = runSolverProcess({
    ...options, executable: options.solver.location, args: [],
    exit: { frame: 'exit\n', marker: 'stop' },
  }, async () => 1, { closeMs: 3, totalMs: 11 });
  child.emit('spawn');
  await flush();
  child.stdout.emit('end');
  if (early) child.close();
  else {
    await vi.advanceTimersByTimeAsync(2);
    expect(child.stdin.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
  }
  await flush();
  expect(child.stdin.destroy).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(7);
  expect(child.unref).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await settled(result)).toMatchObject({ failure: 'premature_exit', shutdown: true, confirmed: false });
  expect(child.unref).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test('deducts kill time and a delayed close timer from the total recovery budget', async () => {
  child.kill.mockImplementation(() => {
    clock.delay += 60;
    return false;
  });
  const result = runQueryBatch(options, []);
  await child.greet();
  child.stdout.emit('end');
  await vi.advanceTimersByTimeAsync(189);
  expect(child.stdout.destroy).not.toHaveBeenCalled();
  clock.delay += 180;
  await vi.advanceTimersByTimeAsync(1);
  expect(child.stdout.destroy).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1_569);
  expect(child.unref).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await settled(result)).toMatchObject({ reason: 'termination_unconfirmed' });
  expect(child.unref).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test('schedules the cutoff immediately when the close timer used the whole budget', async () => {
  child.kill.mockReturnValue(false);
  const result = runQueryBatch(options, []);
  child.stdout.emit('end');
  clock.delay = 1_800;
  await vi.advanceTimersByTimeAsync(251);
  expect(await settled(result)).toMatchObject({ reason: 'termination_unconfirmed' });
  expect(vi.getTimerCount()).toBe(0);
});

test('keeps an exit confirmed before recovery when pipe cleanup is delayed', async () => {
  const result = runQueryBatch(options, [query]);
  await child.greet();
  child.exit(1);
  clock.delay = 2_050;
  child.close();
  expect(await settled(result)).toMatchObject({ reason: 'premature_exit', exitCode: 1 });
  expect(child.unref).not.toHaveBeenCalled();
});

test.each(['EMFILE', 'ENFILE'])('settles a spawn error %s without standard streams', async (code) => {
  const failed = Object.assign(new EventEmitter(), {
    pid: undefined, exitCode: null, signalCode: null, kill: vi.fn(), unref: vi.fn(),
  });
  spawn.mockReturnValueOnce(failed);
  const interaction = vi.fn();
  const result = runSolverProcess({
    ...options, executable: options.solver.location, args: ['-in', '-smt2'],
    exit: { frame: '(exit)\n', marker: 'stop' },
  }, interaction);
  queueMicrotask(() => {
    failed.emit('error', Object.assign(new Error(code), { code }));
    failed.emit('close', -1, null);
  });
  expect(await settled(result)).toMatchObject({ ok: false, failure: 'spawn_failed', confirmed: true });
  expect(interaction).not.toHaveBeenCalled();
  expect(failed.kill).not.toHaveBeenCalled();
  expect(failed.unref).not.toHaveBeenCalled();
  expect(failed.listenerCount('close')).toBe(0);
  expect(failed.listenerCount('exit')).toBe(0);
  emitError(failed, 'late');
  expect(vi.getTimerCount()).toBe(0);
});

test.each(['script', 'rlimit', 'checkpoint'])('blocks synchronous reentry while reading a %s argument', async (kind) => {
  const attempts: unknown[] = [];
  const result = runWithSolverSession<void, object>(options, async (session) => {
    function reenter() {
      for (const start of [() => session.query(query), () => session.checkpoint({})]) {
        try {
          attempts.push(start());
        } catch (error) {
          attempts.push(error);
        }
      }
    }
    if (kind === 'script') {
      await session.query({ ...query, get script() { reenter(); return query.script; } });
    } else if (kind === 'rlimit') {
      await session.query({ ...query, get rlimit() { reenter(); return query.rlimit; } });
    } else {
      await session.checkpoint(new Proxy({}, {
        getPrototypeOf(target) { reenter(); return Reflect.getPrototypeOf(target); },
      }));
    }
    await session.query(query);
  });
  await child.greet();
  expect(attempts).toHaveLength(2);
  for (const attempt of attempts) expect(attempt).toMatchObject({ message: expect.stringMatching(/待って/) });
  expect(child.input).toHaveLength(1);
  if (kind === 'checkpoint') await child.reply('checkpoint');
  else await child.reply('check-smt', 'sat\n');
  await child.reply('check-smt', 'unsat\n');
  await child.finish();
  expect(await settled(result)).toMatchObject({ status: 'completed' });
});
