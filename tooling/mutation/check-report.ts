import type { KillRecord } from './kill-reasons.ts';

export type Mutant = {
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

/**
 * 期待と比べた結果か、コードが自分で投げたもの。ほかの例外は、誤りを検出したのではなく、偶然落ちただけかもしれない。
 * OS や Node.js の例外にも名前が Error のものがあるので、Error は数えない。
 */
const DELIBERATE_ERRORS = new Set(['AssertionError', 'OperationError']);

/** 期待と比べて落ちたのでなければ、ほかの例外が原因の失敗は、包まれていても偶然とみなす。 */
function isAccidental([name = '', ...causes]: readonly string[]): boolean {
  return (
    name !== 'AssertionError' && [name, ...causes].some((each) => !DELIBERATE_ERRORS.has(each))
  );
}

/** mutant を検出したテストの例外。名前を正しく記録できていないものは除く。 */
function errorsOf(mutant: Mutant, records: readonly KillRecord[]): KillRecord['errors'] {
  return records
    .filter(({ mutant: id, test }) => id === mutant.id && mutant.killedBy.includes(test))
    .flatMap((record) => record.errors)
    .filter(([name = '']) => /^\w*Error$/.test(name));
}

/**
 * 例外や時間切れで止まっただけの変異。ほかのテストが、期待と比べて検出するかもしれない。
 * テストは分けて同時に動くので、どれが先に終わるかで、止まり方は実行のたびに変わる。
 */
export function findUndecided(
  report: MutationReport,
  records: readonly KillRecord[],
): readonly { readonly file: string; readonly id: string }[] {
  return Object.entries(report.files).flatMap(([file, { mutants }]) =>
    mutants
      .filter((mutant) => {
        if (['RuntimeError', 'Timeout'].includes(mutant.status)) return true;
        const errors = errorsOf(mutant, records);
        return mutant.status === 'Killed' && errors.length > 0 && errors.every(isAccidental);
      })
      .map(({ id }) => ({ file, id })),
  );
}

function findProblem(mutant: Mutant, records: readonly KillRecord[]): string | undefined {
  switch (mutant.status) {
    case 'CompileError':
      return undefined;
    case 'Ignored':
      return /^(disabled|accepted): \S/.test(mutant.statusReason ?? '')
        ? undefined
        : `除外の理由が書かれていません（${mutant.statusReason ?? '記載なし'}）。`;
    case 'Killed': {
      const errors = errorsOf(mutant, records);
      // 名前を正しく記録できていなければ、組み込みの例外だけで落ちたことを見分けられない。
      if (errors.length === 0) {
        return 'テストが落ちた理由の記録がありません（中断した結果が残っているときは、.mutator/ を消すと直ります）。';
      }
      const names = errors.map((chain) => chain.join(' の原因は '));
      return errors.every(isAccidental)
        ? `組み込みの例外（${names.join(', ')}）で落ちただけです。`
        : undefined;
    }
    default:
      return `検出されていません（${mutant.status}）。`;
  }
}

export function mutantsOf(report: MutationReport): readonly Mutant[] {
  return Object.values(report.files).flatMap((file) => file.mutants);
}

/** report のうち targets だけを、latest の結果に替える。 */
export function replaceMutants(
  report: MutationReport,
  latest: MutationReport,
  targets: readonly { readonly id: string }[],
): MutationReport {
  const ids = new Set(targets.map(({ id }) => id));
  const results = new Map(mutantsOf(latest).map((mutant) => [mutant.id, mutant]));
  const files = Object.entries(report.files).map(([file, { mutants }]) => {
    const replaced = mutants.map((mutant) => {
      if (!ids.has(mutant.id)) return mutant;
      const result = results.get(mutant.id);
      if (!result) throw new Error(`もう一度動かした報告に、変異 ${mutant.id} がありません。`);
      return result;
    });
    return [file, { mutants: replaced }];
  });
  return { files: Object.fromEntries(files) };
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
