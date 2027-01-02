import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  executeQuery, exitFrame, expandModelValues, handshakeFrame, NonZ3Error, parseHandshake, stepFrame,
} from './smt-protocol.ts';
import { ProtocolError } from './sexpr.ts';
import { runSolverProcess } from './solver-process.ts';
import type {
  BatchRunResult, QueryAnswer, SequentialSolverSession, SessionRunResult, SmtQuery,
  SolverCandidateInfo, SolverEnvironment, VerifiedSolverInfo,
} from './types.ts';
import { WASM_BRIDGE_SCRIPT } from './wasm-bridge.ts';

const QUERY_OPERATIONS = { check: 'check-sat', value: 'get-value', reason: 'get-info :reason-unknown' };

export interface RunnerOptions {
  readonly solver: SolverCandidateInfo;
  readonly cwd: string;
  readonly env: SolverEnvironment;
  readonly tempDir: string;
  readonly timeoutMs: number;
}

function cloneSnapshot<T>(value: T, ancestors = new Set<object>()): T {
  if (typeof value === 'function') throw new TypeError('関数は確定できません。');
  if (value === null || typeof value !== 'object') return value;
  if (ancestors.has(value)) throw new TypeError('循環参照は確定できません。');
  const prototype = Object.getPrototypeOf(value);
  const array = Array.isArray(value);
  if (array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype) {
    throw new TypeError('配列とプレーンオブジェクトだけを確定できます。');
  }
  ancestors.add(value);
  const copy: object = array ? [] : Object.create(prototype);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) throw new TypeError('アクセサは確定できません。');
    Object.defineProperty(copy, key, {
      value: cloneSnapshot(descriptor.value, ancestors),
      enumerable: descriptor.enumerable,
    });
  }
  ancestors.delete(value);
  return Object.freeze(copy) as T;
}

export async function runWithSolverSession<TFinal, TCommitted = never>(
  options: RunnerOptions,
  fn: (session: SequentialSolverSession<TCommitted>) => Promise<TFinal>,
): Promise<SessionRunResult<TFinal, TCommitted>> {
  const { kind, location } = options.solver;
  const nonce = randomUUID();
  const exit = `${nonce}:exit`;
  const command = kind === 'native'
    ? { executable: location, args: ['-in', '-smt2'] }
    : { executable: null, args: ['-e', WASM_BRIDGE_SCRIPT, '--', pathToFileURL(location).href] };
  let verified: VerifiedSolverInfo | undefined;
  let committed: { readonly value: TCommitted } | undefined;
  const result = await runSolverProcess({
    ...options, ...command,
    exit: { frame: exitFrame(kind, exit), marker: exit },
  }, async (transport) => {
    const hello = `${nonce}:handshake`;
    const response = await transport.exchange(handshakeFrame(kind, hello), hello);
    let version: string;
    try {
      version = parseHandshake(response);
    } catch (error) {
      return transport.fail(error instanceof NonZ3Error ? 'non_z3_binary' : 'handshake_failed');
    }
    transport.check();
    const solver = Object.freeze({ ...options.solver, version });
    verified = solver;
    let index = 0;
    let pending = false;
    let unknown = false;

    function sequential<A, T>(start: (argument: A) => Promise<T>) {
      return (argument: A) => {
        transport.check();
        if (pending) throw new Error('前のソルバ操作が終わるまで待ってください。');
        // 引数の読み取り中にも getter や Proxy から同じセッションに再入できる。
        pending = true;
        const release = () => { pending = false; };
        try {
          const operation = start(argument);
          void operation.then(release, release);
          return operation;
        } catch (error) {
          release();
          throw error;
        }
      };
    }

    function step(smt: string, reset: boolean, marker: string) {
      return transport.exchange(stepFrame(kind, marker, smt, reset), marker);
    }

    const value = await fn({
      solver,
      query: sequential((query: SmtQuery) => {
        const prefix = `${nonce}:${index++}`;
        let operation = '入力検証';
        return executeQuery(query, (smt, reset, suffix) => {
          operation = QUERY_OPERATIONS[suffix];
          return step(suffix === 'value' ? expandModelValues(smt, version) : smt, reset, `${prefix}:${suffix}`);
        })
          .then((answer) => {
            transport.check();
            if (answer.status === 'solver_unknown') unknown = true;
            return answer;
          })
          .catch((error: unknown) => {
            if (error instanceof ProtocolError) return transport.fail('protocol_error', `[${operation}] ${error.message}`);
            throw error;
          });
      }),
      checkpoint: sequential((value: TCommitted) => {
        if (committed) throw new Error('検算結果はすでに確定しています。');
        if (unknown) throw new Error('判定不能の検算結果を確定できません。');
        const snapshot = cloneSnapshot(value);
        return step('', false, `${nonce}:checkpoint`).then((text) => {
          if (/[^ \r\n\t]/.test(text)) transport.fail('protocol_error', 'チェックポイントの応答が空ではありません。');
          transport.check();
          committed = Object.freeze({ value: snapshot });
          return snapshot;
        });
      }),
    });
    if (pending) throw new Error('ソルバ操作の完了前にセッションを終了できません。');
    return { value, solver };
  });

  if (result.ok) return { status: 'completed', ...result.value, committed };
  const { failure, exitCode, signal } = result;
  const solver = verified ?? options.solver;
  const phase = !verified ? 'handshake'
    : result.shutdown ? 'shutdown'
    : committed ? 'after_checkpoint' : 'before_checkpoint';
  const timeout = failure === 'solver_timeout';
  const detail = result.detail ? `[${phase}] ${result.detail}` : '';
  if (!result.confirmed) {
    return {
      status: 'solver_error', solver, phase, reason: 'termination_unconfirmed', exitCode, signal,
      ...(timeout ? { timeoutMs: options.timeoutMs } : {}),
      message: `ソルバの終了を確認できません。初期異常は ${failure} です。${detail}`,
    };
  }
  const diagnostic = timeout
    ? { status: 'solver_timeout' as const, timeoutMs: options.timeoutMs,
        message: `ソルバの制限時間 ${options.timeoutMs} ミリ秒を超えました。` }
    : { status: 'solver_error' as const, reason: failure, exitCode, signal,
        message: `ソルバの実行に失敗しました（${failure}）。${detail}` };
  if (!verified) return { ...diagnostic, phase: 'handshake', solver };
  if (result.shutdown) return { ...diagnostic, phase: 'shutdown', solver: verified, committed };
  if (committed) return { ...diagnostic, phase: 'after_checkpoint', solver: verified, committed };
  return { ...diagnostic, phase: 'before_checkpoint', solver: verified };
}

export function runQueryBatch(
  options: RunnerOptions, queries: readonly SmtQuery[],
): Promise<BatchRunResult> {
  return runWithSolverSession(options, async (session) => {
    const answers: QueryAnswer[] = [];
    for (const query of queries) answers.push(await session.query(query));
    return answers;
  });
}
