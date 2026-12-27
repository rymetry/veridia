export type ErrorCode = 'USAGE' | 'WORKSPACE_CONFLICT' | 'WRITE_FAILED';
export type ErrorDetails = {
  /** 失敗の原因になったもの。ワークスペースからの相対パス。 */
  readonly path?: string;
  /** 失敗する前に置き換え終えたファイル。 */
  readonly applied?: readonly string[];
  /** 消せずに残った一時ファイルとディレクトリ。絶対パス。 */
  readonly leftovers?: readonly string[];
};

/** 利用者に伝える失敗。これ以外の例外は、想定外の誤りとして扱う。 */
export class OperationError extends Error {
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
