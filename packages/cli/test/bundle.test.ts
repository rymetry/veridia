import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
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
  const text = code.toString();
  expect(code.length).toBeGreaterThan(0);
  expect(code.length).toBeLessThan(600_000);
  expect(text).not.toMatch(/\.(agents|claude|codex)\b/);
  // 単独で動くこと。標準モジュール以外の import / require を含まず、yaml のデバッグ環境変数も参照しない。
  const staticImports = [...text.matchAll(/^import\b[^;\n]*from\s*"([^"]+)";$/gm)].map(
    ([, name]) => name!,
  );
  const dynamicImports = [...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map(
    ([, name]) => name!,
  );
  const requires = [...text.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map(
    ([, name]) => name!,
  );
  expect(staticImports.length).toBeGreaterThan(0);
  expect(staticImports.filter((name) => !isBuiltin(name))).toEqual([]);
  expect(dynamicImports.filter((name) => !isBuiltin(name))).toEqual([]);
  expect(requires.filter((name) => !isBuiltin(name))).toEqual([]);
  expect(text).not.toContain('createRequire');
  expect(text).not.toContain('LOG_STREAM');
  expect(text).not.toContain('LOG_TOKENS');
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
    stderr: 'USAGE: 使い方: veridia init|check [--json]\n',
  });
  expect(await readdir(cwd)).toEqual([]);
});

test('the bundle runs check --json on valid and failing workspaces', async () => {
  const validCwd = await emptyWorkspace();
  await mkdir(join(validCwd, 'qa/features'), { recursive: true });
  await writeFile(
    join(validCwd, 'qa/project.yaml'),
    [
      'schemaVersion: 1',
      'valueProfile:',
      '  impact:',
      '    1: 表示の乱れ',
      '    2: 操作のやり直し',
      '    3: 一部の機能が使えない',
      '    4: 多くの利用者が使えない',
      '    5: 金額の誤請求',
      'allowedEnvironments: []',
      'commonAssumptions: []',
      'exitCriteria: []',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(validCwd, 'qa/features/light-banner.yaml'),
    [
      'schemaVersion: 1',
      'featureId: FEAT-light-banner',
      'title: お知らせバナー表示',
      'watchPaths:',
      '  - src/banner/**',
      'tailoring: light-brief',
      'requirements:',
      '  - id: REQ-banner-01',
      '    summary: バナー文言を表示する',
      '    risk:',
      '      impact: 1',
      '      probability: 2',
      '',
    ].join('\n'),
  );

  const passed = start(validCwd, 'check', '--json');
  expect({ status: passed.status, stderr: passed.stderr }).toEqual({ status: 0, stderr: '' });
  const expectedValidOutput = {
    ok: true,
    command: 'check',
    data: {
      checked: {
        project: 1,
        features: 1,
        exploratory: 0,
        questions: 0,
        defects: 0,
        incompleteness: 0,
        decisions: 0,
      },
      diagnostics: [],
    },
  };
  expect(parseLine(passed.stdout)).toEqual(expectedValidOutput);

  // 親ディレクトリに node_modules がない独立配置でも動き、LOG_STREAM / LOG_TOKENS 設定下でも JSON を汚さない。
  const standaloneDir = await emptyWorkspace();
  const standaloneBundle = join(standaloneDir, 'veridia.mjs');
  await copyFile(bundle, standaloneBundle);
  const isolated = spawnSync(process.execPath, [standaloneBundle, 'check', '--json'], {
    cwd: validCwd,
    env: { ...env, LOG_STREAM: '1', LOG_TOKENS: '1' },
    encoding: 'utf8',
  });
  expect({ status: isolated.status, stderr: isolated.stderr }).toEqual({ status: 0, stderr: '' });
  expect(parseLine(isolated.stdout)).toEqual(expectedValidOutput);

  await mkdir(join(validCwd, 'qa/questions'), { recursive: true });
  await writeFile(
    join(validCwd, 'qa/questions/Q-missing.yaml'),
    [
      'schemaVersion: 1',
      'id: Q-missing',
      'feature: FEAT-light-banner',
      'requirements:',
      '  - REQ-nonexistent',
      'scope: plan',
      'source: undefined_spec',
      'question: バナーを閉じるボタンは必要か',
      'status: open',
      '',
    ].join('\n'),
  );

  const failed = start(validCwd, 'check', '--json');
  expect({ status: failed.status, stderr: failed.stderr }).toEqual({ status: 1, stderr: '' });
  expect(parseLine(failed.stdout)).toEqual({
    ok: false,
    command: 'check',
    data: {
      checked: {
        project: 1,
        features: 1,
        exploratory: 0,
        questions: 1,
        defects: 0,
        incompleteness: 0,
        decisions: 0,
      },
      diagnostics: [
        {
          code: 'undefined_reference',
          path: 'qa/questions/Q-missing.yaml',
          line: 5,
          pointer: '/requirements/0',
          message: expect.any(String),
        },
      ],
    },
  });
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
