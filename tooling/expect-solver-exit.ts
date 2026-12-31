import { expect } from 'vitest';

export async function expectSolverExit<T>(run: Promise<T>, timeoutMs: number): Promise<T> {
  // 実プロセスの回収猶予 2,000 ms に加え、負荷の高い CI でのイベント通知の遅れを許容する。
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error('ソルバの回収が完了しません。')), timeoutMs + 3_000);
  try {
    const result = Promise.race([run, deadline.promise]);
    await expect(result).resolves.toBeDefined();
    return await result;
  } finally {
    clearTimeout(timer);
  }
}
