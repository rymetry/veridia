import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const releases = {
  'linux-x64': ['x64-glibc-2.39', 'a41b690e89c343931471506cdc6d957b6044a200fd2d240cc017432afdff7d3e'],
  'win32-x64': ['x64-win', '842ddadfd5a0612da8834da559502257895af88f103cd2c18ff76f3a4743e661'],
  'darwin-arm64': ['arm64-osx-13.7.6', '8bb3439772cafd75240d61abf255e89122850bab93563d1283b048359ab4e88f'],
};
const target = `${process.platform}-${process.arch}`;
if (!releases[target]) throw new Error(`Z3 の配布物が未設定です（${target}）。`);
const [suffix, digest] = releases[target];
const version = '4.15.4';
const name = `z3-${version}-${suffix}`;
const response = await fetch(`https://github.com/Z3Prover/z3/releases/download/z3-${version}/${name}.zip`, {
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
const bin = join(cwd, name, 'bin');
const output = execFileSync(join(bin, windows ? 'z3.exe' : 'z3'), ['-version'], { encoding: 'utf8' });
if (!output.startsWith(`Z3 version ${version} `)) throw new Error(`Z3 の版が異なります（${output}）。`);
if (process.env.GITHUB_PATH) await appendFile(process.env.GITHUB_PATH, bin + '\n');
console.log(bin);
