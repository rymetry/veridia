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
  const snapshot = async () => Promise.all(['.gitignore', '.gitattributes', 'qa/.gitattributes', 'qa/project.yaml'].map((f) => readFile(join(cwd, f), 'utf8')));
  const first = await snapshot();
  expect(first).toEqual(['\ufeff/.veridia/**\r\n!/.veridia/**/\r\n/.veridia-tmp-*\r\n/qa/**/.veridia-tmp-*\r\ndist\r\n!/.veridia/keep', '/qa/generated/** linguist-generated=true\n', '/project.yaml -text\n/features/** -text\n/exploratory/** -text\n/questions/** -text\n/defects/** -text\n/incompleteness/** -text\n/decisions/** -text\n/generated/proofs/** -text\n/generated/briefs/** -text\n/generated/specs/** -text\n', 'schemaVersion: 1\n']);
  expect((await run(cwd, 'init', '--json')).code).toBe(0);
  expect(await snapshot()).toEqual(first);
  expect(await readdir(join(cwd, 'qa'))).toEqual(['.gitattributes', 'decisions', 'defects', 'exploratory', 'features', 'generated', 'incompleteness', 'project.yaml', 'questions']);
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

const git = (cwd: string, ...args: string[]) => {
  const env = {PATH: process.env['PATH'], HOME: cwd, GIT_CONFIG_NOSYSTEM: '1'};
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {cwd, env, encoding: 'utf8'});
  expect(result.status, result.stderr).toBe(0); return result.stdout;
};
test.each([
  ['', '', '', ['effective', 'effective', 'effective', 'effective']],
  ['!*.sqlite\n', '*.md -linguist-generated\n', '*.yaml text\n', ['overridden', 'effective', 'overridden', 'overridden']],
  ['!*.sqlite-wal\n', '*.json -linguist-generated\n', '', ['overridden', 'effective', 'overridden', 'effective']],
  ['/.veridia/\n', 'qa/generated/** linguist-generated\n* text=auto eol=lf\n', '', ['effective', 'effective', 'effective', 'effective']],
  ['!.veridia-tmp-*\n', 'qa/**/*.yaml text eol=lf\n', '', ['overridden', 'effective', 'effective', 'overridden']],
  ['.*\n', '*.yaml ident\n', '', ['effective', 'overridden', 'effective', 'overridden']],
  ['qa/generated\n', '*.md eol=crlf\n', '', ['effective', 'overridden', 'effective', 'overridden']],
])('reports whether Git honours the settings: %j %j %j', async (ignore, attributes, artifactAttributes, states) => {
  const cwd = await workspace(); git(cwd, 'init', '-q'); await mkdir(join(cwd, 'qa'));
  await writeFile(join(cwd, '.gitignore'), ignore); await writeFile(join(cwd, '.gitattributes'), attributes); await writeFile(join(cwd, 'qa/.gitattributes'), artifactAttributes);
  const result = await run(cwd, 'init', '--json');
  expect(result.code).toBe(0);
  const {data} = JSON.parse(result.out);
  expect([data.git.localFilesIgnored, data.git.artifactsIncluded, data.git.generatedCollapsed, data.git.bytesPreserved]).toEqual(states); expect(data.warnings).toHaveLength(states.filter((state) => state !== 'effective').length);
});
test('a cache that Git already tracks is reported', async () => {
  const cwd = await workspace(); git(cwd, 'init', '-q'); await mkdir(join(cwd, '.veridia')); await writeFile(join(cwd, '.veridia/index.sqlite'), ''); git(cwd, 'add', '-A');
  expect(JSON.parse((await run(cwd, 'init', '--json')).out).data.git.localFilesIgnored).toBe('overridden');
});
test('outside a repository the Git settings are unverified, and the text says so', async () => {
  const cwd = await workspace(); const {out, code} = await run(cwd, 'init');
  expect(code).toBe(0); expect(out.match(/確かめられませんでした/g)).toHaveLength(4);
});
test('an equivalent setting is not repeated', async () => {
  const cwd = await workspace(); await writeFile(join(cwd, '.gitignore'), '/.veridia/\n'); await writeFile(join(cwd, '.gitattributes'), 'qa/generated/** linguist-generated=true\n');
  await run(cwd, 'init');
  expect(await readFile(join(cwd, '.gitignore'), 'utf8')).toBe('/.veridia-tmp-*\n/qa/**/.veridia-tmp-*\n/.veridia/\n');
  expect(await readFile(join(cwd, '.gitattributes'), 'utf8')).toBe('qa/generated/** linguist-generated=true\n');
});
test.each([['\ufeffdist\n', 'utf16le'], ['a\0b', 'utf8']] as const)('a file that is not UTF-8 text is left alone: %j', async (content, encoding) => {
  const cwd = await workspace(); const before = Buffer.from(content, encoding); await writeFile(join(cwd, '.gitignore'), before);
  const {code, out} = await run(cwd, 'init', '--json');
  expect(code).toBe(3); expect(JSON.parse(out).error).toMatchObject({code: 'WORKSPACE_CONFLICT', details: {path: '.gitignore'}});
  expect((await readFile(join(cwd, '.gitignore'))).equals(before)).toBe(true); expect(await readdir(cwd)).toEqual(['.gitignore']);
});
test.each(['', '* text=auto\n'])('artifacts keep their bytes in a clone that converts line endings: %j', async (attributes) => {
  const cwd = await workspace(); const copy = await workspace(); git(cwd, 'init', '-q'); await writeFile(join(cwd, '.gitattributes'), attributes); await run(cwd, 'init');
  const files = {'qa/features/lf.yaml': 'a: 1\nb: 2\n', 'qa/features/crlf.yaml': 'a: 1\r\nb: 2\r\n', 'qa/generated/briefs/a.brief.md': '# a\n'};
  for (const [path, content] of Object.entries(files)) await writeFile(join(cwd, path), content);
  git(cwd, '-c', 'core.autocrlf=true', 'add', '-A'); git(cwd, 'commit', '-qm', 'x'); git(cwd, '-c', 'core.autocrlf=true', 'clone', '-q', cwd, join(copy, 'c'));
  for (const [path, content] of Object.entries(files)) expect(await readFile(join(copy, 'c', path), 'utf8')).toBe(content);
  expect(await readFile(join(copy, 'c/qa/project.yaml'), 'utf8')).toBe('schemaVersion: 1\n');
});
test('the line endings a user chose are kept, for artifacts and for other files', async () => {
  const cwd = await workspace(); const copy = await workspace(); git(cwd, 'init', '-q'); await mkdir(join(cwd, 'qa/docs'), {recursive: true});
  await writeFile(join(cwd, '.gitattributes'), 'qa/docs/*.txt text eol=crlf\nqa/features/*.yaml text eol=lf\n'); await writeFile(join(cwd, 'qa/docs/manual.txt'), 'a\r\nb\r\n'); git(cwd, 'add', '-A'); git(cwd, 'commit', '-qm', 'x');
  const result = await run(cwd, 'init', '--json');
  expect(JSON.parse(result.out).data.git.bytesPreserved).toBe('overridden');
  expect(await readFile(join(cwd, 'qa/.gitattributes'), 'utf8')).toBe(['project.yaml', 'exploratory/**', 'questions/**', 'defects/**', 'incompleteness/**', 'decisions/**', 'generated/proofs/**', 'generated/briefs/**', 'generated/specs/**'].map((path) => `/${path} -text\n`).join(''));
  expect(git(cwd, 'check-attr', 'text', 'eol', '--', 'qa/docs/manual.txt', 'qa/features/a.yaml')).toBe('qa/docs/manual.txt: text: set\nqa/docs/manual.txt: eol: crlf\nqa/features/a.yaml: text: set\nqa/features/a.yaml: eol: lf\n');
  git(cwd, 'add', '-A'); expect(git(cwd, 'diff', '--cached', '--name-only', '--', 'qa/docs')).toBe('');
  git(cwd, 'commit', '-qm', 'y'); git(cwd, 'clone', '-q', cwd, join(copy, 'c')); expect(await readFile(join(copy, 'c/qa/docs/manual.txt'), 'utf8')).toBe('a\r\nb\r\n');
});
test('two identical runs at the same time both succeed', async () => {
  for (let round = 0; round < 20; round++) {
    const cwd = await workspace(); await writeFile(join(cwd, '.gitignore'), 'mine\n');
    const results = await Promise.all([run(cwd, 'init', '--json'), run(cwd, 'init', '--json')]);
    expect(results.map(({code, out}) => [code, out.includes('CONFLICT')])).toEqual([[0, false], [0, false]]);
    expect(await readFile(join(cwd, '.gitignore'), 'utf8')).toMatch(/\nmine\n$/);
  }
});
test('an output that throws at once is exit 3', async () => {
  const cwd = await workspace(); const thrower = () => { const stream = new Writable(); stream.write = () => { throw new Error('gone'); }; return stream; };
  const stdout = thrower();
  for (const argv of [['bogus'], ['bogus', '--json'], ['init', '--json']]) expect(await runCli(argv, {cwd, now: () => new Date(0), env: {}, stdin: Readable.from([]), stdout, stderr: thrower()})).toBe(3);
  expect(stdout.listenerCount('error')).toBe(0);
});
test('repeated failures of one output do not pile up listeners', async () => {
  const cwd = await workspace(); const stdout = new Writable({autoDestroy: false, write(_chunk, _encoding, done) { done(new Error('EPIPE')); }});
  for (let round = 0; round < 5; round++) { expect(await runCli(['init'], {cwd, now: () => new Date(0), env: {}, stdin: Readable.from([]), stdout, stderr: stdout})).toBe(3); await new Promise((resolve) => setImmediate(resolve)); }
  expect(stdout.listenerCount('error')).toBeLessThanOrEqual(1);
});
