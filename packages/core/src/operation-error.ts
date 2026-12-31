import type { SolverErrorReason } from '@veridia/formal';

export type ErrorCode =
  | 'USAGE'
  | 'WORKSPACE_CONFLICT'
  | 'SOLVER_CONFIG_INVALID'
  | 'SOLVER_SETUP_FAILED'
  | 'READ_FAILED'
  | 'WRITE_FAILED'
  | 'SQLITE_LOCK_CONFLICT'
  | 'FEATURE_NOT_FOUND';
export type ErrorDetails = {
  readonly variable?: string;
  readonly externalPath?: string;
  readonly solverStatus?: 'solver_timeout' | 'solver_unknown' | 'solver_error';
  readonly solverErrorReason?: SolverErrorReason;
  readonly timeoutMs?: number;
  /** 失敗の原因になったもの。ワークスペースからの相対パス。 */
  readonly path?: string;
  /** 失敗する前に置き換え終えたファイル。 */
  readonly applied?: readonly string[];
  /** 消せずに残った一時ファイルとディレクトリ。絶対パス。 */
  readonly leftovers?: readonly string[];
};

/** 利用者に伝える失敗。これ以外の例外は、想定外の誤りとして扱う。 */
export class OperationError extends Error {
  override readonly name = 'OperationError';
  readonly code: ErrorCode;
  readonly details: ErrorDetails;

  constructor(
    code: ErrorCode,
    message: string,
    details: ErrorDetails = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.code = code;
    this.details = details;
  }
}

/** 書き込みの途中で止まったことを、それまでに書いたものと一緒に伝える。 */
export function interrupted(
  cause: unknown,
  applied: readonly string[],
  leftovers: readonly string[],
): OperationError {
  const known = cause instanceof OperationError ? cause : undefined;
  const reason = cause instanceof Error ? cause.message : String(cause);
  return new OperationError(
    known?.code ?? 'WRITE_FAILED',
    known?.message ?? `変更を書き込めませんでした（${reason}）。`,
    {
      ...known?.details,
      applied: [...applied, ...(known?.details.applied ?? [])],
      leftovers: [...leftovers, ...(known?.details.leftovers ?? [])],
    },
    { cause },
  );
}
