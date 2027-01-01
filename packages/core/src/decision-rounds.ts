import { compareTimestamps } from '@veridia/schema';

export function decisionRounds<T extends { readonly decidedAt: string }>(records: readonly T[]): T[][] {
  const rounds: T[][] = [];
  for (const record of [...records].sort((a, b) => compareTimestamps(a.decidedAt, b.decidedAt))) {
    const previous = rounds.at(-1);
    if (previous && compareTimestamps(previous[0]!.decidedAt, record.decidedAt) === 0) previous.push(record);
    else rounds.push([record]);
  }
  return rounds;
}
