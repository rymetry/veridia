export const WASM_BRIDGE_SCRIPT = String.raw`
(async () => {
  const { createInterface } = await import('node:readline');
  const mod = await import(process.argv[1]);
  const init = mod.init ?? mod.default?.init;
  const { Z3, em } = await init();
  const config = Z3.mk_config();
  const ctx = Z3.mk_context(config);
  Z3.del_config(config);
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
    const response = await Z3.eval_smtlib2_string(ctx, script);
    process.stdout.write(response + '\n' + marker + '\n');
  }
  process.exit(1);
})().catch(() => process.exit(1));
`;
