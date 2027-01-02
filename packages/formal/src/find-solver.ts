import {
  resolveSolver,
  resolveWorkspaceAndCache,
  type NonPathSolverCandidate,
  type PathSolverCandidate,
  type SolverConfig,
} from './resolve-solver.ts';
import { releaseOf } from './smt-protocol.ts';
import { PINNED_Z3_SOLVER_VERSION } from './solver-archives.ts';
import type {
  SolverCandidateInfo,
  SolverConfigInvalid,
  SolverErrorReason,
  SolverStageAttempt,
} from './types.ts';

interface RunResult {
  readonly solver: SolverCandidateInfo;
  readonly reason?: SolverErrorReason;
  /** 異常の内容。正常なら省く。 */
  readonly message?: string;
}

export type FoundSolver<T> =
  | SolverConfigInvalid
  | {
      readonly ok: true;
      readonly solver: PathSolverCandidate;
      readonly attempts: readonly SolverStageAttempt[];
      /** `PATH` の Z3 を選んだときの、`run` の結果。 */
      readonly answer: T;
    }
  | {
      readonly ok: true;
      readonly solver: NonPathSolverCandidate | null;
      readonly attempts: readonly SolverStageAttempt[];
      readonly answer?: never;
    };

export function isPinnedRelease(version: string): boolean {
  return releaseOf(version) === PINNED_Z3_SOLVER_VERSION;
}

/**
 * 使うソルバを1つに決める。`PATH` の Z3 だけは `run` で起動し、固定版と違う版を答えたら次の候補へ進む。
 * 版を答える前の異常や終了未確認（`termination_unconfirmed`）は、次の候補で隠さずに `answer` で伝える。
 */
export async function findSolver<T extends RunResult>(
  cwd: string,
  config: SolverConfig,
  run: (solver: PathSolverCandidate) => Promise<T>,
): Promise<FoundSolver<T>> {
  const found = await resolveSolver(cwd, config);
  if (!found.ok) return found;
  if (found.solver?.source !== 'path') {
    return { ok: true, solver: found.solver, attempts: found.attempts };
  }
  const answer = await run(found.solver);
  const { stage, source, location, version } = answer.solver;
  const release = version === null ? null : releaseOf(version) ?? JSON.stringify(version);
  if (answer.reason === 'termination_unconfirmed' || release === null || release === PINNED_Z3_SOLVER_VERSION) {
    return { ok: true, solver: found.solver, attempts: found.attempts, answer };
  }

  const next = await resolveWorkspaceAndCache(cwd, config.cacheDirectory);
  const reason = `固定版 ${PINNED_Z3_SOLVER_VERSION} と異なる版の Z3 です（${release}）。` +
    (answer.message ?? '');
  return {
    ok: true,
    solver: next.solver,
    attempts: [{ stage, source, status: 'unusable', location, reason }, ...next.attempts],
  };
}
