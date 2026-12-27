import {expect, test} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdir, mkdtemp, readdir, readFile, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable, Writable} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {runCli} from '../src/index.ts';

const workspace = () => mkdtemp(join(tmpdir(), 'init-'));
async function run(cwd: string, ...argv: string[]) {
  const out: Buffer[] = []; const err: Buffer[] = [];
  const sink = (chunks: Buffer[]) => new Writable({write(chunk, _, done) { chunks.push(chunk); done(); }});
  const code = await runCli(argv, {cwd, now: () => new Date(0), env: process.env, stdin: Readable.from([]), stdout: sink(out), stderr: sink(err)});
  return {code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString()};
}
test('init creates the layout and is idempotent', async () => {
  const cwd = await workspace();
  await writeFile(join(cwd, '.gitignore'), '\ufeffdist\r\n!/.veridia/keep');
  expect((await run(cwd, 'init')).code).toBe(0);
  const snapshot = async () => Promise.all(['.gitignore', '.gitattributes', 'qa/project.yaml'].map((f) => readFile(join(cwd, f), 'utf8')));
  const first = await snapshot();
  expect(first).toEqual(['\ufeff/.veridia/**\r\n!/.veridia/**/\r\n.veridia-tmp-*\r\ndist\r\n!/.veridia/keep', '/qa/generated/** linguist-generated=true\n', 'schemaVersion: 1\n']);
  expect((await run(cwd, 'init', '--json')).code).toBe(0);
  expect(await snapshot()).toEqual(first);
  expect(await readdir(join(cwd, 'qa'))).toEqual(['decisions', 'defects', 'exploratory', 'features', 'generated', 'incompleteness', 'project.yaml', 'questions']);
});
test('conflicts are reported before anything is written', async () => {
  const cwd = await workspace(); const outside = await workspace();
  await symlink(outside, join(cwd, 'qa'), 'junction');
  const result = await run(cwd, 'init', '--json');
  expect(result.code).toBe(3);
  expect(JSON.parse(result.out)).toMatchObject({ok: false, command: 'init', error: {code: 'WORKSPACE_CONFLICT', details: {path: 'qa'}}});
  expect(await readdir(cwd)).toEqual(['qa']); expect(await readdir(outside)).toEqual([]);
});
test('usage errors', async () => {
  const cwd = await workspace();
  expect((await run(cwd, 'init', '--bogus')).code).toBe(2);
  expect((await run(cwd)).code).toBe(2);
  expect(await readdir(cwd)).toEqual([]);
});
test('built binary', async () => {
  const cwd = await workspace(); await mkdir(join(cwd, 'x'));
  const bin = fileURLToPath(new URL('../dist/veridia.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [bin, 'init', '--json'], {cwd: join(cwd, 'x'), encoding: 'utf8'});
  expect(result.status).toBe(0); expect(JSON.parse(result.stdout).ok).toBe(true);
  expect(await readdir(cwd)).toEqual(['x']);
});

test.each([['init', '--json'], ['init'], ['bogus', '--json'], ['bogus']])('a broken output is exit 3, never an exception: %s %s', async (...argv) => {
  const cwd = await workspace();
  const broken = () => new Writable({write(_chunk, _encoding, done) { done(new Error('EPIPE')); }});
  const context = {cwd, now: () => new Date(0), env: {}, stdin: Readable.from([]), stdout: broken(), stderr: broken()};
  expect(await runCli(argv.filter((x) => x !== undefined), context)).toBe(3);
  await new Promise((resolve) => setImmediate(resolve));
});
test.skipIf(process.platform === 'win32')('built binary: closed output and missing cwd are exit 3', async () => {
  const cwd = await workspace(); const bin = fileURLToPath(new URL('../dist/veridia.mjs', import.meta.url));
  const shell = (script: string) => spawnSync('bash', ['-c', script, 'bash', process.execPath, bin], {cwd, encoding: 'utf8'});
  expect(shell('"$1" "$2" init --json | true; echo ${PIPESTATUS[0]}').stdout).toBe('3\n');
  const gone = shell('mkdir d; cd d; rmdir ../d; "$1" "$2" init --json; echo $?').stdout.split('\n');
  expect(JSON.parse(gone[0]!)).toMatchObject({ok: false, command: null, error: {code: 'INTERNAL'}}); expect(gone[1]).toBe('3');
});
test('workspaces do not interfere', async () => {
  const dirs = await Promise.all([workspace(), workspace()]);
  await writeFile(join(dirs[0]!, '.gitignore'), 'one\n');
  const results = await Promise.all(dirs.map((cwd) => run(cwd, 'init', '--json')));
  expect(results.map(({code}) => code)).toEqual([0, 0]);
  expect(results.map(({out}) => JSON.parse(out).data.files[0].status)).toEqual(['updated', 'created']);
});

test.each([
  ['', '', 'effective', 'effective', 0],
  ['!*.sqlite\n', '*.md -linguist-generated\n', 'overridden', 'overridden', 2],
])('reports whether Git honours the settings: %j %j', async (ignore, attributes, cacheIgnored, generatedCollapsed, warnings) => {
  const cwd = await workspace();
  spawnSync('git', ['init', '-q'], {cwd, env: {PATH: process.env['PATH']}});
  await writeFile(join(cwd, '.gitignore'), ignore); await writeFile(join(cwd, '.gitattributes'), attributes);
  const result = await run(cwd, 'init', '--json');
  expect(result.code).toBe(0);
  const {data} = JSON.parse(result.out);
  expect(data.git).toEqual({cacheIgnored, generatedCollapsed}); expect(data.warnings).toHaveLength(warnings);
});
test('outside a repository the Git settings are unverified', async () => {
  const {data} = JSON.parse((await run(await workspace(), 'init', '--json')).out);
  expect(data.git.cacheIgnored).toBe('unverified'); expect(data.warnings).toEqual([]);
});
