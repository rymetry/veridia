import { prepareSolver } from '@veridia/core';
import type { Command } from './command.ts';
import { sanitizeTextField } from './format-output.ts';

export const setupSolverCommand: Command = async ({ cwd, env }) => {
  const data = await prepareSolver(cwd, env);
  const { status, solver, cache, smoke } = data;
  const lines = [`ソルバ診断\t${status}`, `キャッシュ\t${cache.action}`];
  if (solver) {
    lines.push(['Z3', solver.kind, solver.version ?? '-', solver.location].map(sanitizeTextField).join('\t'));
  }
  if (smoke && !smoke.passed) lines.push(sanitizeTextField(smoke.message));
  if (status === 'solver_not_found') lines.push('Z3 が見つかりません。');
  return { exitCode: status === 'ready' ? 0 : 1, data, text: lines.join('\n') };
};
