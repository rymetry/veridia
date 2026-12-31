import { expect, test } from 'vitest';

test('loads the public schema and reads a decision with a disconnected proof', async () => {
  const record = {
    schemaVersion: 1, id: 'GATE12-order', gate: 'gate1+2', feature: 'FEAT-order',
    outcome: 'rejected', decidedBy: '担当者', decidedAt: '2026-02-28T12:00:00Z',
    inputHashes: {}, proof: { status: 'disconnected' },
  };
  const result = import('../src/index.ts').then(({ parseDecision }) => parseDecision(record));
  await expect(result).resolves.toStrictEqual({ ok: true, value: record });
});
