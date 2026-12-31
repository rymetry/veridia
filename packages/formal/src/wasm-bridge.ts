export const WASM_BRIDGE_SCRIPT = String.raw`
(async () => {
  const { createInterface } = await import('node:readline');
  const mod = await import(process.argv[1]);
  const init = mod.init ?? mod.default?.init;
  const { Z3, em } = await init();
  const config = Z3.mk_config();
  const ctx = Z3.mk_context(config);
  Z3.del_config(config);

  async function evaluate(script) {
    // 別スレッドで評価する版では ccall の一時領域が読み取り前に再利用され得る。
    // 非同期の WASM エントリを持たない実装は公開 API で評価する。
    if (!em?._async_Z3_eval_smtlib2_string) return Z3.eval_smtlib2_string(ctx, script);
    const bytes = Buffer.from(script + '\0');
    const ptr = em._malloc(bytes.length);
    if (!ptr) throw new Error('SMT 入力の領域を確保できません。');
    try {
      em.HEAPU8.set(bytes, ptr);
      return await em.async_call(em._async_Z3_eval_smtlib2_string, ctx, ptr);
    } finally {
      em._free(ptr);
    }
  }

  for await (const line of createInterface({ input: process.stdin })) {
    const { op, marker, reset, smt } = JSON.parse(line);
    if (op === 'exit') {
      Z3.del_context(ctx);
      em?.PThread?.terminateAllThreads?.();
      process.stdout.write(marker + '\n', (error) => process.exit(error ? 1 : 0));
      return;
    }
    const script = op === 'handshake'
      ? '(get-info :name)\n(get-info :version)'
      : (reset ? '(reset)\n' : '') + smt;
    const response = await evaluate(script);
    process.stdout.write(response + '\n' + marker + '\n');
  }
  process.exit(1);
})().catch(() => process.exit(1));
`;
