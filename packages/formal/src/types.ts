export type SolverEnvironment = Readonly<Record<string, string | undefined>>;

export type SolverKind = 'native' | 'wasm';
export type SolverStage = 'native' | 'workspace' | 'cache';
export type SolverSource = 'env' | 'path' | 'workspace' | 'cache-wasm';

export type SolverErrorReason =
  | 'spawn_failed'
  | 'non_z3_binary'
  | 'handshake_failed'
  | 'premature_exit'
  | 'nonzero_exit'
  | 'shutdown_timeout'
  | 'output_limit_exceeded'
  | 'protocol_error'
  | 'termination_unconfirmed';

export type ConfirmedSolverErrorReason = Exclude<SolverErrorReason, 'termination_unconfirmed'>;

export interface SolverCandidateInfo {
  readonly kind: SolverKind;
  readonly stage: SolverStage;
  readonly source: SolverSource;
  readonly location: string;
  readonly packageVersion?: string;
  readonly version: string | null;
}

export interface VerifiedSolverInfo extends SolverCandidateInfo {
  readonly version: string;
}

export type SolverStageAttempt = {
  readonly stage: SolverStage;
  readonly source: SolverSource;
} & (
  | { readonly status: 'not_found' }
  | { readonly status: 'selected'; readonly location: string }
  | { readonly status: 'unusable'; readonly location: string; readonly reason: string }
);

export type SetupSolverStatus =
  | 'ready'
  | 'solver_not_found'
  | 'solver_timeout'
  | 'solver_unknown'
  | 'solver_error';

export type CacheAction = 'not_needed' | 'reused' | 'installed' | 'skipped';

export type SetupSolverReport =
  | {
      readonly status: 'ready';
      readonly solver: VerifiedSolverInfo;
      readonly cache: {
        readonly directory: string | null;
        readonly action: 'not_needed' | 'reused' | 'installed';
      };
      readonly smoke: { readonly passed: true };
      readonly attempts: readonly SolverStageAttempt[];
    }
  | {
      readonly status: 'solver_not_found';
      readonly solver: null;
      readonly cache: {
        readonly directory: string | null;
        readonly action: 'skipped';
      };
      readonly smoke: null;
      readonly attempts: readonly SolverStageAttempt[];
    }
  | {
      readonly status: 'solver_timeout';
      readonly solver: SolverCandidateInfo;
      readonly cache: {
        readonly directory: string | null;
        readonly action: 'not_needed' | 'reused';
      };
      readonly smoke: {
        readonly passed: false;
        readonly timeoutMs: number;
        readonly message: string;
      };
      readonly attempts: readonly SolverStageAttempt[];
    }
  | {
      readonly status: 'solver_unknown';
      readonly solver: VerifiedSolverInfo;
      readonly cache: {
        readonly directory: string | null;
        readonly action: 'not_needed' | 'reused';
      };
      readonly smoke: {
        readonly passed: false;
        readonly reason: 'unknown_result';
        readonly message: string;
      };
      readonly attempts: readonly SolverStageAttempt[];
    }
  | {
      readonly status: 'solver_error';
      readonly solver: SolverCandidateInfo;
      readonly cache: {
        readonly directory: string | null;
        readonly action: 'not_needed' | 'reused';
      };
      readonly smoke:
        | {
            readonly passed: false;
            readonly reason: ConfirmedSolverErrorReason;
            readonly timeoutMs?: undefined;
            readonly message: string;
          }
        | {
            readonly passed: false;
            readonly reason: 'termination_unconfirmed';
            readonly timeoutMs?: number;
            readonly message: string;
          };
      readonly attempts: readonly SolverStageAttempt[];
    };

export type SolverConfigInvalid =
  | {
      readonly ok: false;
      readonly code: 'SOLVER_CONFIG_INVALID';
      readonly message: string;
      readonly variable: string;
      readonly externalPath?: string;
      readonly solverStatus?: undefined;
    }
  | {
      readonly ok: false;
      readonly code: 'SOLVER_CONFIG_INVALID';
      readonly message: string;
      readonly variable: 'VERIDIA_Z3_PATH';
      readonly externalPath: string;
      readonly solverStatus: 'solver_timeout';
      readonly timeoutMs: number;
    }
  | {
      readonly ok: false;
      readonly code: 'SOLVER_CONFIG_INVALID';
      readonly message: string;
      readonly variable: 'VERIDIA_Z3_PATH';
      readonly externalPath: string;
      readonly solverStatus: 'solver_error';
      readonly solverErrorReason: ConfirmedSolverErrorReason;
      readonly timeoutMs?: undefined;
    }
  | {
      readonly ok: false;
      readonly code: 'SOLVER_CONFIG_INVALID';
      readonly message: string;
      readonly variable: 'VERIDIA_Z3_PATH';
      readonly externalPath: string;
      readonly solverStatus: 'solver_error';
      readonly solverErrorReason: 'termination_unconfirmed';
      readonly timeoutMs?: number;
    };

export type SolverSetupFailed =
  | {
      readonly ok: false;
      readonly code: 'SOLVER_SETUP_FAILED';
      readonly message: string;
      readonly externalPath?: string;
      readonly leftovers?: readonly string[];
      readonly solverStatus?: undefined;
    }
  | {
      readonly ok: false;
      readonly code: 'SOLVER_SETUP_FAILED';
      readonly message: string;
      readonly externalPath: string;
      readonly leftovers?: readonly string[];
      readonly solverStatus: 'solver_timeout';
      readonly timeoutMs: number;
    }
  | {
      readonly ok: false;
      readonly code: 'SOLVER_SETUP_FAILED';
      readonly message: string;
      readonly externalPath: string;
      readonly leftovers?: readonly string[];
      readonly solverStatus: 'solver_error';
      readonly solverErrorReason: ConfirmedSolverErrorReason;
      readonly timeoutMs?: undefined;
    }
  | {
      readonly ok: false;
      readonly code: 'SOLVER_SETUP_FAILED';
      readonly message: string;
      readonly externalPath: string;
      readonly leftovers?: readonly string[];
      readonly solverStatus: 'solver_error';
      readonly solverErrorReason: 'termination_unconfirmed';
      readonly timeoutMs?: number;
    }
  | {
      readonly ok: false;
      readonly code: 'SOLVER_SETUP_FAILED';
      readonly message: string;
      readonly externalPath: string;
      readonly leftovers?: readonly string[];
      readonly solverStatus: 'solver_unknown';
    };

export type SetupSolverResult =
  | { readonly ok: true; readonly report: SetupSolverReport }
  | SolverConfigInvalid
  | SolverSetupFailed;

export type CacheWritePolicy =
  | { readonly allowInstall: false }
  | {
      readonly allowInstall: true;
      readonly beforeCacheWrite: (cacheRoot: string) => Promise<void>;
    };

export interface SetupSolverOptions {
  readonly cwd: string;
  readonly env: SolverEnvironment;
  readonly tempDir: string;
  readonly cacheWrite: CacheWritePolicy;
}

export type SmtExpectedSort =
  | { readonly kind: 'int' }
  | { readonly kind: 'bool' }
  | { readonly kind: 'string' }
  | { readonly kind: 'enum'; readonly symbols: readonly string[] };

export interface SmtExpectedOutput {
  readonly name: string;
  readonly sort: SmtExpectedSort;
}

export type SmtScalarValue =
  | { readonly kind: 'int'; readonly value: string }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'enum'; readonly value: string };

export interface SmtQuery {
  readonly id: string;
  readonly script: string;
  readonly rlimit: number;
  readonly outputs?: readonly SmtExpectedOutput[];
}

export type QueryAnswer =
  | { readonly id: string; readonly status: 'sat'; readonly values: Readonly<Record<string, SmtScalarValue>> }
  | { readonly id: string; readonly status: 'unsat' }
  | { readonly id: string; readonly status: 'solver_unknown'; readonly reason?: string };

export type SessionFailurePhase =
  | 'handshake'
  | 'before_checkpoint'
  | 'after_checkpoint'
  | 'shutdown';

export interface SequentialSolverSession<TCommitted = never> {
  readonly solver: VerifiedSolverInfo;
  query(query: SmtQuery): Promise<QueryAnswer>;
  checkpoint(value: TCommitted): Promise<TCommitted>;
}

export type SessionRunResult<TFinal, TCommitted = never> =
  | {
      readonly status: 'completed';
      readonly solver: VerifiedSolverInfo;
      readonly value: TFinal;
      readonly committed: { readonly value: TCommitted } | undefined;
    }
  | {
      readonly status: 'solver_timeout';
      readonly solver: SolverCandidateInfo;
      readonly phase: 'handshake' | 'before_checkpoint';
      readonly committed?: undefined;
      readonly timeoutMs: number;
      readonly message: string;
    }
  | {
      readonly status: 'solver_timeout';
      readonly solver: VerifiedSolverInfo;
      readonly phase: 'after_checkpoint';
      readonly committed: { readonly value: TCommitted };
      readonly timeoutMs: number;
      readonly message: string;
    }
  | {
      readonly status: 'solver_timeout';
      readonly solver: VerifiedSolverInfo;
      readonly phase: 'shutdown';
      readonly committed: { readonly value: TCommitted } | undefined;
      readonly timeoutMs: number;
      readonly message: string;
    }
  | {
      readonly status: 'solver_error';
      readonly solver: SolverCandidateInfo;
      readonly phase: 'handshake' | 'before_checkpoint';
      readonly reason: ConfirmedSolverErrorReason;
      readonly committed?: undefined;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly message: string;
    }
  | {
      readonly status: 'solver_error';
      readonly solver: VerifiedSolverInfo;
      readonly phase: 'after_checkpoint';
      readonly reason: ConfirmedSolverErrorReason;
      readonly committed: { readonly value: TCommitted };
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly message: string;
    }
  | {
      readonly status: 'solver_error';
      readonly solver: VerifiedSolverInfo;
      readonly phase: 'shutdown';
      readonly reason: ConfirmedSolverErrorReason;
      readonly committed: { readonly value: TCommitted } | undefined;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly message: string;
    }
  | {
      readonly status: 'solver_error';
      readonly solver: SolverCandidateInfo;
      readonly phase: SessionFailurePhase;
      readonly reason: 'termination_unconfirmed';
      readonly committed?: undefined;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly timeoutMs?: number;
      readonly message: string;
    };

export type BatchRunResult = SessionRunResult<readonly QueryAnswer[], never>;
