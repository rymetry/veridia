export type ErrorCode = 'USAGE' | 'WORKSPACE_CONFLICT' | 'WRITE_FAILED';
export class OperationError extends Error {
  readonly code: ErrorCode;
  readonly details: object;
  constructor(code: ErrorCode, message: string, details: object = {}, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.details = details;
  }
}
