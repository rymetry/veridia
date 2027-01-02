import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';
import { WASM_BRIDGE_SCRIPT } from '../src/wasm-bridge.ts';

const fixture = `
  let configs = 10;
  let contexts = 1;
  const Z3 = {
    mk_config: () => ++configs,
    mk_context(config) {
      console.log('create', config);
      return ++contexts;
    },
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

test('evaluates each reset step in a fresh context and acknowledges exit after stopping workers', async () => {
  const child = await run('entry.mjs', 'export const init = async () => ({ Z3, em });', [
    '{"op":"handshake","marker":"hello"}',
    '{"op":"step","reset":true,"smt":"(check-sat-using smt)","marker":"check-smt"}',
    '{"op":"step","reset":true,"smt":"(check-sat)","marker":"check-sat"}',
    '{"op":"step","reset":false,"smt":"(get-value (x))","marker":"value"}',
    '{"op":"step","reset":false,"smt":"","marker":"checkpoint"}',
    '{"op":"exit","marker":"done"}',
  ].join('\n') + '\n');
  expect(child.status).toBe(0);
  expect(child.stdout).toBe([
    'create 11', 'config 11', '[2,"(get-info :name)\\n(get-info :version)"]', 'hello',
    'context 2', 'create 12', 'config 12', '[3,"(check-sat-using smt)"]', 'check-smt',
    'context 3', 'create 13', 'config 13', '[4,"(check-sat)"]', 'check-sat',
    '[4,"(get-value (x))"]', 'value', '[4,""]', 'checkpoint',
    'context 4', 'threads', 'done', '',
  ].join('\n'));
});

test('supports CommonJS default exports without a thread manager', async () => {
  const child = await run('entry.cjs', 'module.exports = Object.freeze({ init: () => ({ Z3 }) });',
    '{"op":"exit","marker":"done"}\n');
  expect(child.status).toBe(0);
  expect(child.stdout).toBe('create 11\nconfig 11\ncontext 2\ndone\n');
});

test('does not acknowledge exit when releasing the context fails', async () => {
  const child = await run('failed.mjs', `
    Z3.del_context = () => { throw new Error('failed'); };
    export const init = () => ({ Z3, em });
  `, '{"op":"exit","marker":"done"}\n');
  expect(child.status).toBe(1);
  expect(child.stdout).toBe('create 11\nconfig 11\n');
});

test('does not evaluate a reset step when releasing the previous context fails', async () => {
  const child = await run('release.mjs', `
    Z3.del_context = (ctx) => { console.log('context', ctx); throw new Error('failed'); };
    export const init = () => ({ Z3, em });
  `, '{"op":"step","reset":true,"smt":"(check-sat)","marker":"step"}\n{"op":"exit","marker":"done"}\n');
  expect(child.status).toBe(1);
  expect(child.stdout).toBe('create 11\nconfig 11\ncontext 2\n');
});

test('releases the configuration but does not evaluate when creating the next context fails', async () => {
  const child = await run('create.mjs', `
    const create = Z3.mk_context;
    Z3.mk_context = (config) => {
      const ctx = create(config);
      if (ctx === 3) throw new Error('failed');
      return ctx;
    };
    export const init = () => ({ Z3, em });
  `, '{"op":"step","reset":true,"smt":"(check-sat)","marker":"step"}\n{"op":"exit","marker":"done"}\n');
  expect(child.status).toBe(1);
  expect(child.stdout).toBe('create 11\nconfig 11\ncontext 2\ncreate 12\nconfig 12\n');
});

test.each(['{"op":"reset","marker":"step","smt":"(check-sat)"}', '{"marker":"step","smt":"(check-sat)"}'])(
  'rejects the unsupported operation %s without evaluating or acknowledging it', async (request) => {
    const child = await run('unsupported.mjs', 'export const init = () => ({ Z3, em });',
      request + '\n{"op":"exit","marker":"done"}\n');
    expect(child.status).toBe(1);
    expect(child.stdout).toBe('create 11\nconfig 11\n');
  },
);

test.each(['', 'not json\n{"op":"exit","marker":"done"}\n'])('fails before exit on input %j', async (input) => {
  const child = await run('incomplete.mjs', 'export const init = () => ({ Z3, em });',
    '{"op":"handshake","marker":"hello"}\n' + input);
  expect(child.status).toBe(1);
  expect(child.stdout).toBe('create 11\nconfig 11\n[2,"(get-info :name)\\n(get-info :version)"]\nhello\n');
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
  expect(child.stdout.split('\n')).toStrictEqual([
    'create 11', 'config 11',
    'allocated ' + (Buffer.byteLength(hello) + 1), 'released 16', JSON.stringify([2, hello]), 'hello',
    'context 2', 'create 12', 'config 12',
    'allocated ' + (Buffer.byteLength(text) + 1), 'released 16', JSON.stringify([3, text]), 'step',
    'context 3', 'threads', 'done', '',
  ]);
});

test('releases the script on worker rejection and does not acknowledge the request', async () => {
  const child = await run('rejection.mjs', delayedModule, '{"op":"step","marker":"step","smt":"reject"}\n');
  expect(child.status).toBe(1);
  expect(child.stdout).toBe('create 11\nconfig 11\nallocated 7\nreleased 16\n');
});

test('does not evaluate or release a null allocation', async () => {
  const child = await run('allocation.mjs', delayedModule + 'em._malloc = () => 0;',
    '{"op":"handshake","marker":"hello"}\n');
  expect(child.status).toBe(1);
  expect(child.stdout).toBe('create 11\nconfig 11\n');
});
