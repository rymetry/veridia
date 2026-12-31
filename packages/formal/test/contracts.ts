import type { SetupSolverOptions, SetupSolverReport, SolverCandidateInfo } from '../src/index.ts';
import type { SessionRunResult } from '../src/types.ts';

export function checkContracts(solver: SolverCandidateInfo) {
  const cache = { directory: null, action: 'not_needed' } as const;
  const attempts = [] as const;
  const failed = { passed: false, reason: 'protocol_error', message: '失敗' } as const;
  const error = { status: 'solver_error', exitCode: null, signal: null, message: '失敗' } as const;
  const committed = { value: 1 };
  const verified = { ...solver, version: '4.15.4' };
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
}
