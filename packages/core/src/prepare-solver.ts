import { setupSolver, type SetupSolverReport } from '@veridia/formal';
import { inspectWorkspaceSolverPaths } from './artifact-store.ts';
import type { Environment } from './git-settings.ts';
import { OperationError } from './operation-error.ts';

export async function prepareSolver(cwd: string, env: Environment): Promise<SetupSolverReport> {
  const { tempDir, beforeCacheWrite } = await inspectWorkspaceSolverPaths(cwd, env);
  const result = await setupSolver({
    cwd, env, tempDir,
    cacheWrite: env.VERIDIA_SOLVER_INSTALL === '0'
      ? { allowInstall: false }
      : { allowInstall: true, beforeCacheWrite },
  });
  if (result.ok) return result.report;
  const { ok, code, message, ...details } = result;
  throw new OperationError(code, message, details);
}
