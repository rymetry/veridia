import { fileURLToPath } from 'node:url';

/** 変異を入れて落ちたテストと、そのときの例外の名前。1行に1件の JSON で追記する。 */
export type KillRecord = {
  readonly mutant: string;
  /** mutator の報告と同じ形。`<ファイル>#<テスト名>` */
  readonly test: string;
  readonly errors: readonly string[];
};

/** mutator のキャッシュと同じ場所に置く。前回の結果を使い回すときに、理由も一緒に使い回すため。 */
export const KILL_REASONS_FILE = fileURLToPath(
  new URL('../../.mutator/kill-reasons.jsonl', import.meta.url),
);

export function formatKillRecords(records: readonly KillRecord[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join('');
}

function parseLine(line: string): KillRecord {
  try {
    return JSON.parse(line);
  } catch (cause) {
    throw new Error('記録が途中で切れています。.mutator/ を消して、もう一度実行してください。', {
      cause,
    });
  }
}

/** 同じ変異を同じテストで何度も試したときは、最後の記録だけを返す。 */
export function parseKillRecords(text: string): readonly KillRecord[] {
  const records = text.split('\n').filter(Boolean).map(parseLine);
  return [
    ...new Map(records.map((record) => [`${record.mutant} ${record.test}`, record])).values(),
  ];
}
