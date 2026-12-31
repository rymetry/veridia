import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';
import { WASM_BRIDGE_SCRIPT } from '../src/wasm-bridge.ts';

const fixture = `
  const Z3 = {
    mk_config: () => 1,
    mk_context: (config) => config + 1,
    del_config: (config) => console.log('config', config),
    eval_smtlib2_string: async (ctx, smt) => JSON.stringify([ctx, smt]),
    del_context: (ctx) => console.log('context', ctx),
  };
  const em = { PThread: { terminateAllThreads: () => console.log('threads') } };
`;

async function run(entry: string, source: string, input: string) {
  await writeFile(entry, fixture + source);
  return spawnSync(process.execPath, ['-e', WASM_BRIDGE_SCRIPT, '--', pathToFileURL(entry).href], {
    input, encoding: 'utf8', timeout: 10_000,
  });
}

test('passes each step to a single context and acknowledges exit after stopping workers', async () => {
  const child = await run('entry.mjs', 'export const init = async () => ({ Z3, em });', [
    '{"op":"handshake","marker":"hello"}',
    '{"op":"step","reset":true,"smt":"(check-sat)","marker":"check"}',
    '{"op":"step","reset":false,"smt":"(get-value (x))","marker":"value"}',
    '{"op":"exit","marker":"done"}',
  ].join('\n') + '\n');
  expect(child.status).toBe(0);
  expect(child.stdout).toBe([
    'config 1', '[2,"(get-info :name)\\n(get-info :version)"]', 'hello',
    '[2,"(reset)\\n(check-sat)"]', 'check', '[2,"(get-value (x))"]', 'value',
    'context 2', 'threads', 'done', '',
  ].join('\n'));
});

test('supports CommonJS default exports without a thread manager', async () => {
  const child = await run('entry.cjs', 'module.exports = Object.freeze({ init: () => ({ Z3 }) });',
    '{"op":"exit","marker":"done"}\n');
  expect(child.status).toBe(0);
  expect(child.stdout).toBe('config 1\ncontext 2\ndone\n');
});

test('does not acknowledge exit when releasing the context fails', async () => {
  const child = await run('failed.mjs', `
    Z3.del_context = () => { throw new Error('failed'); };
    export const init = () => ({ Z3, em });
  `, '{"op":"exit","marker":"done"}\n');
  expect(child.status).toBe(1);
  expect(child.stdout).not.toContain('done');
});

test.each(['', 'not json\n{"op":"exit","marker":"done"}\n'])('fails before exit on input %j', async (input) => {
  const child = await run('incomplete.mjs', 'export const init = () => ({ Z3, em });',
    '{"op":"handshake","marker":"hello"}\n' + input);
  expect(child.status).toBe(1);
  expect(child.stdout).toBe('config 1\n[2,"(get-info :name)\\n(get-info :version)"]\nhello\n');
});
