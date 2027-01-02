import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { execPath, platform } from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { MAX_STDOUT_BYTES } from './smt-protocol.ts';
import { buildChildEnv } from './solver-paths.ts';
import type { ConfirmedSolverErrorReason, SolverEnvironment } from './types.ts';

interface ProcessOptions {
  readonly executable: string | null;
  readonly args: string[];
  readonly env: SolverEnvironment;
  readonly tempDir: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly exit: { frame: string; marker: string };
}

type Failure = ConfirmedSolverErrorReason | 'solver_timeout';
type ProcessResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      failure: Failure;
      detail?: string;
      confirmed: boolean;
      shutdown: boolean;
      exitCode: number | null;
      signal: string | null;
    };

interface Transport {
  exchange(frame: string, marker: string): Promise<string>;
  check(): void;
  fail(reason: ConfirmedSolverErrorReason, detail?: string): never;
}

type State<T> =
  | { kind: 'running' }
  | { kind: 'shutdown'; value: T; acknowledged: boolean }
  | { kind: 'reaping' }
  | { kind: 'settled' };

async function waitFor(event: Promise<void>, remaining: number): Promise<void> {
  const elapsed = Promise.withResolvers<void>();
  const timer = setTimeout(elapsed.resolve, Math.max(0, Math.ceil(remaining)));
  await Promise.race([event, elapsed.promise]);
  clearTimeout(timer);
}

function readFrame(marker: string, accept: (text: string) => void) {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`\\n${escaped}\\r?\\n`);
  const overlap = ('\n' + marker + '\r').length;
  const initialLineBreak = '\n';
  let markerSuffix = initialLineBreak;
  const parts: string[] = [];
  return (chunk: Buffer) => {
    const block = markerSuffix + chunk.toString('latin1');
    const match = pattern.exec(block);
    if (!match) {
      parts.push(block.slice(0, -overlap));
      markerSuffix = block.slice(-overlap);
      return;
    }
    if (/[^ \r\n\t]/.test(block.slice(match.index + match[0].length))) return 'マーカーの後に余分な出力があります。';
    parts.push(block.slice(0, match.index + 1));
    const payload = Buffer.from(parts.join('').slice(initialLineBreak.length), 'latin1');
    const text = payload.toString('utf8');
    if (!Buffer.from(text).equals(payload)) return '応答に不正な UTF-8 があります。';
    accept(text);
  };
}

export async function runSolverProcess<T>(
  options: ProcessOptions,
  interact: (transport: Transport) => Promise<T>,
  recovery = { closeMs: 250, totalMs: 2_000 },
): Promise<ProcessResult<T>> {
  const env = buildChildEnv(options.env, options.tempDir, platform);
  const deadline = performance.now() + options.timeoutMs;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(options.executable ?? execPath, options.args, {
      cwd: options.cwd, env, windowsHide: true,
    });
  } catch {
    return {
      ok: false, failure: 'spawn_failed', confirmed: true, shutdown: false,
      exitCode: null, signal: null,
    };
  }

  // 既定の3パイプは一緒に初期化される。EMFILE / ENFILE では Node が生成前に
  // 戻り、次の tick で子プロセス本体にだけ起動エラーを通知する。
  const hasPipes = Boolean(child.stdin);
  const result = Promise.withResolvers<ProcessResult<T>>();
  const closed = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<void>();
  const stopped = new Error('ソルバとの通信を終了しました。');
  let state: State<T> = { kind: 'running' };
  let pending: { read: ReturnType<typeof readFrame>; reject: (error: Error) => void } | undefined;
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let eof = false;
  let confirmed = false;
  let exitCode: number | null = null;
  let signal: string | null = null;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const remaining = Math.max(0, deadline - performance.now());
  const timer = setTimeout(() => fail('solver_timeout'), Math.ceil(remaining));

  function alive() {
    return !confirmed && child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  }

  function dispose() {
    state = { kind: 'settled' };
    clearTimeout(timer);
    clearTimeout(grace);
    child.off('spawn', start).off('exit', onExit).off('close', onClose);
    // 破棄したパイプや回収できなかった子からも遅れて error が届く。
    const ignore = () => {};
    child.off('error', onError).on('error', ignore);
    if (hasPipes) {
      child.stdout.off('data', onOutput).off('end', onEnd);
      child.stderr.off('data', onDiagnostic);
      child.stdin.off('error', onInputError).on('error', ignore);
      child.stdout.off('error', onReadError).on('error', ignore);
      child.stderr.off('error', onReadError).on('error', ignore);
    }
  }

  function fail(first: Failure | { cause: unknown }, detail?: string) {
    if (state.kind === 'settled' || state.kind === 'reaping') return;
    const shutdown = state.kind === 'shutdown';
    state = { kind: 'reaping' };
    pending?.reject(stopped);
    pending = undefined;
    void recover(first, shutdown, detail);
  }

  async function recover(first: Failure | { cause: unknown }, shutdown: boolean, detail?: string) {
    const started = performance.now();
    if (alive()) child.kill('SIGKILL');
    await waitFor(closed.promise, recovery.closeMs - (performance.now() - started));
    if (hasPipes) {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }
    confirmFromStatus();
    if (!confirmed) {
      // 第1段階の遅れは残り時間から引く。打ち切りより前に届いた終了通知は有効。
      const elapsed = Math.max(recovery.closeMs, performance.now() - started);
      await waitFor(exited.promise, recovery.totalMs - elapsed);
      confirmFromStatus();
    }
    dispose();
    if (!confirmed) child.unref();
    if (typeof first === 'object') {
      result.reject(confirmed ? first.cause : new Error('ソルバの終了を確認できません。', first));
    } else {
      result.resolve({ ok: false, failure: first, detail, shutdown, confirmed, exitCode, signal });
    }
  }

  function check() {
    if (performance.now() > deadline) fail('solver_timeout');
    if (state.kind !== 'running') throw stopped;
  }

  function onOutput(chunk: Buffer) {
    stdoutBytes += chunk.length;
    if (stdoutBytes > MAX_STDOUT_BYTES) return fail('output_limit_exceeded');
    if (pending) {
      const detail = pending.read(chunk);
      if (detail) fail('protocol_error', detail);
    } else if (/[^ \r\n\t]/.test(chunk.toString('latin1'))) {
      fail('protocol_error', '応答待ちでないときに出力がありました。');
    }
  }

  function onDiagnostic(chunk: Buffer) {
    stderrBytes += chunk.length;
    if (stderrBytes > 1024 * 1024) fail('output_limit_exceeded');
  }

  function onEnd() {
    eof = true;
    if (state.kind !== 'shutdown' || !state.acknowledged) fail('premature_exit');
  }

  // exit の通知前に終了状態が見える場合もある。正常完了には引き続き exit を要求する。
  function confirmFromStatus() {
    if (confirmed) return;
    exitCode = child.exitCode;
    signal = child.signalCode;
    confirmed = exitCode !== null || signal !== null;
  }

  function confirmTermination() {
    confirmed = true;
    exited.resolve();
  }

  function onExit(code: number | null, by: string | null) {
    confirmTermination();
    exitCode = code;
    signal = by;
    clearTimeout(grace);
    // exit の後に残りの stdout が届くので、終了マーカーの欠落は EOF で判定する。
    if (state.kind === 'running') fail('premature_exit');
    else if (code !== 0 || by !== null) fail('nonzero_exit');
  }

  function onClose(code: number | null, by: string | null) {
    closed.resolve();
    if (state.kind !== 'shutdown' || !confirmed || !eof) {
      return fail('premature_exit');
    }
    if (code !== 0 || by !== null) return fail('nonzero_exit');
    if (performance.now() > deadline) return fail('solver_timeout');
    const { value } = state;
    dispose();
    result.resolve({ ok: true, value });
  }

  function onError() {
    if (child.pid === undefined) {
      confirmTermination();
      fail('spawn_failed');
    } else {
      fail('premature_exit');
    }
  }

  function onInputError(error: Error & { code?: string }) {
    if (state.kind === 'shutdown' &&
        (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED')) return;
    fail('premature_exit');
  }

  function onReadError(this: ChildProcessWithoutNullStreams['stdout']) {
    const stream = this === child.stdout ? 'stdout' : 'stderr';
    fail('protocol_error', stream + ' の読み取りに失敗しました。');
  }

  function exchange(frame: string, marker: string) {
    check();
    const reply = Promise.withResolvers<string>();
    const read = readFrame(marker, (text) => {
      pending = undefined;
      reply.resolve(text);
    });
    pending = { read, reject: reply.reject };
    child.stdin.write(frame);
    return reply.promise;
  }

  function shutdown(value: T) {
    check();
    if (!alive()) return fail('premature_exit');
    state = { kind: 'shutdown', value, acknowledged: false };
    const read = readFrame(options.exit.marker, (text) => {
      if (/[^ \r\n\t]/.test(text)) return fail('protocol_error', '終了マーカーの前に余分な出力があります。');
      if (state.kind === 'shutdown') state.acknowledged = true;
      pending = undefined;
    });
    pending = { read, reject: () => {} };
    // 全体の期限は起動時のタイマーが引き続き監視する。終了猶予は生存中だけ適用する。
    grace = setTimeout(() => {
      if (alive()) fail(performance.now() >= deadline ? 'solver_timeout' : 'shutdown_timeout');
    }, 1_000);
    child.stdin.end(options.exit.frame);
  }

  function start() {
    void interact({
      exchange, check,
      fail(reason, detail) {
        fail(reason, detail);
        throw stopped;
      },
    }).then(shutdown).catch((cause: unknown) => fail({ cause }));
  }

  child.on('error', onError).once('exit', onExit).once('close', onClose);
  if (hasPipes) {
    child.stdin.on('error', onInputError);
    child.stdout.on('error', onReadError).on('data', onOutput).once('end', onEnd);
    child.stderr.on('error', onReadError).on('data', onDiagnostic);
    child.once('spawn', start);
  }
  return result.promise;
}
