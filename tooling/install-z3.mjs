import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const version = '5.5.0';
const wheel = `z3_solver-${version}.0`;
const releases = {
  // Linux の ZIP は glibc 2.43 以上でしか動かない。同じリリースの wheel（中身は ZIP）は 2.27 から動く。
  'linux-x64': {
    file: `${wheel}-py3-none-manylinux_2_27_x86_64.whl`,
    digest: 'fd14a8733748c4e5a6f8aa458ab592753436c97ee0900a17bcfd6f618bc7d060',
    directory: join(`${wheel}.data`, 'data', 'bin'),
  },
  'win32-x64': {
    file: `z3-${version}-x64-win.zip`,
    digest: '973a2821a7df4e4f2df78ca689f8380cad98a7a119f4449f80aa141d6001ee5a',
    directory: join(`z3-${version}-x64-win`, 'bin'),
  },
  'darwin-arm64': {
    file: `z3-${version}-arm64-osx-13.3.zip`,
    digest: 'ee0afc8a316653cf3b81a6aeb715d69fe910b761465d2e9f0d8d42de2e6bc44b',
    directory: join(`z3-${version}-arm64-osx-13.3`, 'bin'),
  },
};
const target = `${process.platform}-${process.arch}`;
if (!releases[target]) throw new Error(`Z3 の配布物が未設定です（${target}）。`);
const { file, digest, directory } = releases[target];
const response = await fetch(`https://github.com/Z3Prover/z3/releases/download/z3-${version}/${file}`, {
  signal: AbortSignal.timeout(120_000),
});
if (!response.ok) throw new Error(`Z3 の取得に失敗しました（HTTP ${response.status}）。`);
const bytes = Buffer.from(await response.arrayBuffer());
if (createHash('sha256').update(bytes).digest('hex') !== digest) {
  throw new Error('Z3 の SHA-256 が一致しません。');
}

const cwd = await mkdtemp(join(tmpdir(), 'native-z3-'));
await writeFile(join(cwd, 'z3.zip'), bytes);
const windows = process.platform === 'win32';
if (windows) {
  // PATH 上の GNU tar と区別し、ZIP を展開できる Windows 付属の bsdtar を使う。
  execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', 'z3.zip'], { cwd });
} else {
  execFileSync('unzip', ['-q', 'z3.zip'], { cwd });
}
const bin = join(cwd, directory);
const output = execFileSync(join(bin, windows ? 'z3.exe' : 'z3'), ['-version'], { encoding: 'utf8' });
if (!output.startsWith(`Z3 version ${version} `)) throw new Error(`Z3 の版が異なります（${output}）。`);
if (process.env.GITHUB_PATH) await appendFile(process.env.GITHUB_PATH, bin + '\n');
console.log(bin);
