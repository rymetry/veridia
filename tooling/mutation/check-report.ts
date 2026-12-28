import type { KillRecord } from './kill-reasons.ts';

type Mutant = {
  readonly id: string;
  readonly mutatorName: string;
  readonly replacement: string;
  readonly status: string;
  readonly statusReason?: string;
  readonly killedBy: readonly string[];
  readonly location: { readonly start: { readonly line: number } };
};
export type MutationReport = {
  readonly files: Readonly<Record<string, { readonly mutants: readonly Mutant[] }>>;
};

/** 期待と比べる前に落ちたことを示す例外。誤りを検出したのではなく、偶然落ちただけかもしれない。 */
const ACCIDENTAL_ERRORS = new Set([
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
]);

function findProblem(mutant: Mutant, records: readonly KillRecord[]): string | undefined {
  switch (mutant.status) {
    case 'CompileError':
      return undefined;
    case 'Ignored':
      return /^(disabled|accepted): \S/.test(mutant.statusReason ?? '')
        ? undefined
        : `除外の理由が書かれていません（${mutant.statusReason ?? '記載なし'}）。`;
    case 'Killed': {
      const errors = records
        .filter(({ mutant: id, test }) => id === mutant.id && mutant.killedBy.includes(test))
        .flatMap((record) => record.errors)
        .filter((name) => /^\w*Error$/.test(name));
      // 名前を正しく記録できていなければ、組み込みの例外だけで落ちたことを見分けられない。
      if (errors.length === 0) {
        return 'テストが落ちた理由の記録がありません（中断した結果が残っているときは、.mutator/ を消すと直ります）。';
      }
      return errors.every((name) => ACCIDENTAL_ERRORS.has(name))
        ? `組み込みの例外（${errors.join(', ')}）で落ちただけです。`
        : undefined;
    }
    default:
      return `検出されていません（${mutant.status}）。`;
  }
}

/** 変異テストの報告にある問題。空なら合格。 */
export function findProblems(report: MutationReport, records: readonly KillRecord[]): string[] {
  const mutants = Object.entries(report.files).flatMap(([file, { mutants: found }]) =>
    found.map((mutant) => ({ file, mutant })),
  );
  if (mutants.length === 0) return ['変異が1件もありません。'];
  return mutants.flatMap(({ file, mutant }) => {
    const problem = findProblem(mutant, records);
    if (!problem) return [];
    const { id, mutatorName, replacement, location } = mutant;
    const change = replacement.replaceAll(/\s+/g, ' ');
    return [`${file}:${location.start.line} ${mutatorName} [${id}] ${problem} 置き換え: ${change}`];
  });
}
