import { spawnSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { emptyWorkspace, parseLine, repository } from './streams.ts';

// ビルド済みの CLI を、別のプロセスとして起動する。先に pnpm build が必要。
const bundle = fileURLToPath(new URL('../dist/veridia.mjs', import.meta.url));
const { PATH, SystemRoot } = process.env;
const env = { PATH, SystemRoot };
const start = (cwd: string, ...argv: string[]) =>
  spawnSync(process.execPath, [bundle, ...argv], { cwd, env, encoding: 'utf8' });

test('the bundle is below the size limit, and does not refer to development assets', async () => {
  const code = await readFile(bundle);
  expect(code.length).toBeGreaterThan(0);
  expect(code.length).toBeLessThan(600_000);
  expect(code.toString()).not.toMatch(/\.(agents|claude|codex)\b/);
  // 単独で動くこと。標準モジュール以外を読み込まない。
  const imports = [...code.toString().matchAll(/^import .*from "([^"]+)";$/gm)].map(
    ([, name]) => name,
  );
  expect(imports.length).toBeGreaterThan(0);
  expect(imports.filter((name) => !name!.startsWith('node:'))).toEqual([]);
});

test('the bundle initializes the directory it is started in', async () => {
  const { cwd } = await repository();
  const text = start(cwd, 'init');
  expect({ status: text.status, stderr: text.stderr }).toEqual({ status: 0, stderr: '' });
  expect(text.stdout).toContain('created\tqa/project.yaml\n');
  const json = start(cwd, 'init', '--json');
  expect({ status: json.status, stderr: json.stderr }).toEqual({ status: 0, stderr: '' });
  expect(parseLine(json.stdout)).toMatchObject({ ok: true, command: 'init' });
  expect((await readdir(cwd)).sort()).toEqual(['.git', '.gitattributes', '.gitignore', 'qa']);
  expect((await readdir(join(cwd, 'qa'))).sort()).toEqual([
    '.gitattributes',
    'decisions',
    'defects',
    'exploratory',
    'features',
    'generated',
    'incompleteness',
    'project.yaml',
    'questions',
  ]);
});

test('the bundle exits with 2 for a usage error', async () => {
  const cwd = await emptyWorkspace();
  const { status, stdout, stderr } = start(cwd, 'unknown');
  expect({ status, stdout, stderr }).toEqual({
    status: 2,
    stdout: '',
    stderr: 'USAGE: 使い方: veridia init [--json]\n',
  });
  expect(await readdir(cwd)).toEqual([]);
});

test.skipIf(process.platform === 'win32')('the bundle can be started by its name', async () => {
  const cwd = await emptyWorkspace();
  const path = [dirname(process.execPath), PATH].join(delimiter);
  const { error, status } = spawnSync(bundle, ['unknown'], { cwd, env: { ...env, PATH: path } });
  expect({ error, status }).toEqual({ error: undefined, status: 2 });
});

test.skipIf(process.platform === 'win32')(
  'the bundle exits with 3 when its output is closed or its directory is gone',
  async () => {
    const cwd = await emptyWorkspace();
    const shell = (script: string) =>
      spawnSync('bash', ['-c', script, 'bash', process.execPath, bundle], {
        cwd,
        env,
        encoding: 'utf8',
      });
    expect(shell('"$1" "$2" init --json | true; echo "${PIPESTATUS[0]}"').stdout).toBe('3\n');
    const gone = shell('mkdir d && cd d && rmdir ../d && "$1" "$2" init --json; echo "$?"');
    const [report, status] = gone.stdout.split('\n');
    expect(JSON.parse(report!)).toMatchObject({
      ok: false,
      command: null,
      error: { code: 'INTERNAL' },
    });
    expect(status).toBe('3');
  },
);

const direct = [
  '--experimental-strip-types',
  fileURLToPath(new URL('./run-directly.ts', import.meta.url)),
];
test.skipIf(process.platform === 'win32').each([
  ['the bundle, stdout', [bundle], 'printf %01000d 0; "$@" init --json', '>'],
  ['the bundle, stderr', [bundle], 'printf %01000d 0 >&2; "$@" unknown', '2>'],
  ['runCli, stdout', direct, 'printf %01000d 0; "$@" init --json', '>'],
  ['runCli, stderr', direct, 'printf %01000d 0 >&2; "$@" unknown', '2>'],
])(
  'a report of which only a part fits into the file is a failure: %s',
  async (_, program, commands, redirection) => {
    const cwd = await emptyWorkspace();
    // 1つのファイルの大きさを1024バイトまでにする。容量が足りないディスクと同じく、入る分だけが書かれる。
    // 先に1000バイトを書いた出力先を、そのまま引き継がせる。追記で開き直すと、macOS では途中まで書かれる状態にならない。
    const script = `ulimit -f 1; { ${commands}; } ${redirection} output; echo "$?"`;
    const { stdout } = spawnSync('bash', ['-c', script, 'bash', process.execPath, ...program], {
      cwd,
      env,
      encoding: 'utf8',
    });
    expect(stdout).toBe('3\n');
    expect(await readFile(join(cwd, 'output'))).toHaveLength(1024);
  },
);
