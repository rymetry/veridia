import type { FoundSolver } from '../src/find-solver.ts';
import type {
  SetupSolverOptions,
  SetupSolverReport,
  SolverCandidateInfo,
  SolverStageAttempt,
} from '../src/index.ts';
import type { SessionRunResult, SmtQuery } from '../src/types.ts';

export function checkContracts(solver: SolverCandidateInfo) {
  const cache = { directory: null, action: 'not_needed' } as const;
  const attempts = [] as const;
  const failed = { passed: false, reason: 'protocol_error', message: '失敗' } as const;
  const error = { status: 'solver_error', exitCode: null, signal: null, message: '失敗' } as const;
  const committed = { value: 1 };
  const verified = { ...solver, version: '5.5.0' };
  const pathSolver = { kind: 'native', stage: 'native', source: 'path', location: '/bin/z3', version: null } as const;
  const workspaceSolver = {
    kind: 'wasm', stage: 'workspace', source: 'workspace', location: '/repo/node.js', version: null,
  } as const;
  type Session = SessionRunResult<string, number>;

  // @ts-expect-error 自動導入には書き込み前の保護検査が必須。
  ({ allowInstall: true } satisfies SetupSolverOptions['cacheWrite']);
  // @ts-expect-error ready にバージョン未確認の候補は渡せない。
  ({ status: 'ready', solver, attempts, cache, smoke: { passed: true } } satisfies SetupSolverReport);
  // @ts-expect-error 実行異常は検算成功として報告できない。
  ({ status: 'solver_error', solver, attempts, cache, smoke: { passed: true } } satisfies SetupSolverReport);
  // @ts-expect-error 回収確認済みのプロトコル異常にタイムアウトを混ぜない。
  ({ status: 'solver_error', solver, attempts, cache, smoke: { ...failed, timeoutMs: 1 } } satisfies SetupSolverReport);
  // @ts-expect-error チェックポイント前のエラーに確定値を含めない。
  ({ ...error, solver, phase: 'before_checkpoint', reason: 'protocol_error', committed } satisfies Session);
  // @ts-expect-error 終了未確認ならチェックポイント後も確定値を破棄する。
  ({ ...error, solver: verified, phase: 'after_checkpoint', reason: 'termination_unconfirmed', committed } satisfies Session);
  // @ts-expect-error 確定後の回収確認済みタイムアウトでは確定値が必須。
  ({ status: 'solver_timeout', phase: 'after_checkpoint', solver: verified, timeoutMs: 1, message: '失敗' } satisfies Session);
  // @ts-expect-error not_found に location を持たせない。
  ({ stage: 'native', source: 'path', status: 'not_found', location: '/bin/z3' } satisfies SolverStageAttempt);
  // @ts-expect-error selected には location が必須。
  ({ stage: 'native', source: 'path', status: 'selected' } satisfies SolverStageAttempt);
  // @ts-expect-error selected に reason を持たせない。
  ({ stage: 'native', source: 'path', status: 'selected', location: '/bin/z3', reason: '不要' } satisfies SolverStageAttempt);
  // @ts-expect-error unusable には location と reason が必須。
  ({ stage: 'native', source: 'path', status: 'unusable', location: '/bin/z3' } satisfies SolverStageAttempt);
  // @ts-expect-error 問いごとの予算は省略できない。
  ({ id: 'q', script: '(assert true)' } satisfies SmtQuery);
  // @ts-expect-error PATH 候補を返すときは実行結果 answer が必須。
  ({ ok: true, solver: pathSolver, attempts } satisfies FoundSolver<number>);
  // @ts-expect-error PATH 以外の候補には answer を持たせない。
  ({ ok: true, solver: workspaceSolver, attempts, answer: 1 } satisfies FoundSolver<number>);
}
