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

const delayedModule = `
  let live = false;
  const memory = Buffer.alloc(256, 255);
  Object.assign(em, {
    HEAPU8: memory,
    _malloc(size) {
      if (live) throw new Error('still in use');
      live = true;
      memory.fill(255);
      console.log('allocated', size);
      return 16;
    },
    _free(ptr) {
      console.log('released', ptr);
      live = false;
    },
    async_call: (fn, ...args) => new Promise((resolve, reject) => {
      setImmediate(() => {
        if (!live) return reject(new Error('already released'));
        try { resolve(fn(...args)); } catch (error) { reject(error); }
      });
    }),
    _async_Z3_eval_smtlib2_string(ctx, ptr) {
      const end = memory.indexOf(0, ptr);
      if (end < 0) throw new Error('unterminated');
      const text = memory.toString('utf8', ptr, end);
      if (text === 'reject') throw new Error('worker failed');
      return JSON.stringify([ctx, text]);
    },
  });
  export const init = () => ({ Z3, em });
`;

test('retains null-terminated UTF-8 until each asynchronous evaluation finishes', async () => {
  const text = '(assert (= x "青🍀"))';
  const child = await run('delayed.mjs', delayedModule, [
    JSON.stringify({ op: 'handshake', marker: 'hello' }),
    JSON.stringify({ op: 'step', reset: true, smt: text, marker: 'step' }),
    JSON.stringify({ op: 'exit', marker: 'done' }),
  ].join('\n') + '\n');
  expect(child.status).toBe(0);
  const hello = '(get-info :name)\n(get-info :version)';
  const script = '(reset)\n' + text;
  expect(child.stdout.split('\n')).toStrictEqual([
    'config 1',
    'allocated ' + (Buffer.byteLength(hello) + 1), 'released 16', JSON.stringify([2, hello]), 'hello',
    'allocated ' + (Buffer.byteLength(script) + 1), 'released 16', JSON.stringify([2, script]), 'step',
    'context 2', 'threads', 'done', '',
  ]);
});

test('releases the script on worker rejection and does not acknowledge the request', async () => {
  const child = await run('rejection.mjs', delayedModule, '{"op":"step","marker":"step","smt":"reject"}\n');
  expect(child.status).toBe(1);
  expect(child.stdout).toBe('config 1\nallocated 7\nreleased 16\n');
});

test('does not evaluate or release a null allocation', async () => {
  const child = await run('allocation.mjs', delayedModule + 'em._malloc = () => 0;',
    '{"op":"handshake","marker":"hello"}\n');
  expect(child.status).toBe(1);
  expect(child.stdout).toBe('config 1\n');
});
