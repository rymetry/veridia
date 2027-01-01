import { createHash } from 'node:crypto';
import { dirname, relative } from 'node:path';
import { isValidId, normalizeId, parsePlan } from '@veridia/schema';
import { openIndexReader, readCodeFiles } from './artifact-store.ts';
import { decisionHistory, featureInputs } from './decision-history.ts';
import type { GateSnapshot } from './gate-decisions.ts';
import type { SourceFile } from './gate-inputs.ts';
import { runGitBytes, type Environment } from './git-settings.ts';
import { ATTRIBUTES_FILE, TIER1_DIRECTORIES } from './layout.ts';
import { isManagedPath } from './managed-path.ts';
import { glob } from './watch-glob.ts';
import { previousScope, type WatchEnvironment, type WatchSnapshot } from './watch-paths.ts';
import { isPlainRecord, parseArtifact } from './workspace-facts.ts';

type Git = (args: readonly string[]) => ReturnType<typeof runGitBytes>;
type PreviousPaths = Extract<WatchEnvironment, { kind: 'git' }>['previousPaths'];

async function treeEntries(git: Git, tree: string) {
  const result = await git(['ls-tree', '--full-tree', '-z', tree, '--']);
  if (result?.code !== 0) return;
  const records = result.output.toString().split('\0');
  if (records.pop() !== '') return;
  const entries = [];
  for (const record of records) {
    const [metadata, ...parts] = record.split('\t');
    const name = parts.join('\t');
    if (!name) return;
    const [mode, type, id] = metadata!.split(' ');
    if (!id) return;
    entries.push({ mode, type, id, name });
  }
  return entries;
}

async function fromHead(git: Git, head: string, prefix: string, featureId: string): Promise<PreviousPaths> {
  const { directory, pattern } = TIER1_DIRECTORIES[0];
  let tree = head;
  // Git のパス指定は大文字小文字だけの改名を追わない。各階層で旧名を特定してから子を読む。
  for (const name of (prefix + directory).split('/')) {
    const entries = await treeEntries(git, tree);
    if (!entries) return 'unknown';
    const matches = entries.filter(entry => entry.name.toLowerCase() === name.toLowerCase());
    if (!matches.length) return 'new';
    const [match] = matches;
    if (matches.length > 1 || match!.type !== 'tree') return 'unknown';
    tree = match!.id;
  }
  const features = await treeEntries(git, tree);
  if (!features) return 'unknown';
  let paths: PreviousPaths = 'new';
  for (const { name, mode, id } of features) {
    if (name.startsWith('.')) continue;
    if (!isManagedPath(directory + '/' + name) || !pattern.test(name) || !mode?.startsWith('100')) return 'unknown';
    const blob = await git(['cat-file', 'blob', id]);
    if (blob?.code !== 0) return 'unknown';
    const yaml = parseArtifact('features', blob.output);
    if (!yaml.ok) return 'unknown';
    const raw = yaml.document.value;
    if (isPlainRecord(raw) && typeof raw.featureId === 'string' && isValidId(raw.featureId, 'feature') &&
        normalizeId(raw.featureId) !== normalizeId(featureId)) continue;
    const parsed = parsePlan(raw);
    if (!parsed.ok) return 'unknown';
    if (parsed.value.featureId !== featureId || paths !== 'new') return 'unknown';
    paths = parsed.value.watchPaths;
  }
  return paths;
}

const unknown = { kind: 'unknown', prefix: undefined } as const;

async function environment(cwd: string, git: Git, featureId: string, confirmed: boolean): Promise<WatchEnvironment & { prefix?: string }> {
  const reader = await openIndexReader(cwd);
  const marker = await reader.findUpward('.git');
  // Git は .git のほか、上位の Git ディレクトリに core.worktree がある構成も認識する。
  if (!marker && !await reader.findUpward('HEAD', 'objects', 'refs')) return { kind: 'non_git' };
  const location = await git(['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--show-prefix']);
  if (location?.code !== 0) return unknown;
  const [inside, root, prefix, end] = location.output.toString().split('\n');
  if (inside !== 'true' || !root || (marker && relative(dirname(marker), root)) || end !== '') return unknown;
  const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (head?.code === 1) {
    // HEAD の解決失敗だけでは unborn と区別できない。指すブランチが存在しないことも確かめる。
    const ref = await git(['symbolic-ref', '-q', 'HEAD']);
    const branch = ref?.output.toString().trimEnd();
    if (ref?.code !== 0 || !branch?.startsWith('refs/heads/')) return unknown;
    const found = await git(['show-ref', '--verify', '--quiet', branch]);
    return found?.code === 1 ? { kind: 'unborn', prefix } : unknown;
  }
  const id = head?.output.toString().trimEnd();
  if (head?.code !== 0 || !id || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) return unknown;
  const previousPaths = confirmed ? 'unknown' : await fromHead(git, id, prefix!, featureId);
  return { kind: 'git', source: 'HEAD', previousPaths, prefix };
}

function blobId(bytes: Uint8Array, oid: string) {
  return createHash(oid.length === 64 ? 'sha256' : 'sha1')
    .update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

async function storedBytes(git: Git, { path, bytes }: SourceFile, prefix: string, source: string[]) {
  // --all なら filter=unspecified も属性名が残る。-filter と filter=unset は同じ出力になる。
  const query = ['check-attr', '-z', '--all', '--', path];
  const attrs = await git(query);
  if (attrs?.code !== 0) return;
  const fields = attrs.output.toString().split('\0');
  if (fields.pop() !== '') return;
  while (fields.length) {
    const value = fields.pop();
    const name = fields.pop();
    if (fields.pop() !== path) return;
    if (name === 'filter') {
      if (value !== 'unset') return;
      const driver = await git(['config', '--name-only', '--get-regexp', '^filter\\.unset\\.']);
      if (driver?.code !== 1) return;
    }
    // hash-object は文字コード変換に失敗しても、元のバイトの ID と終了コード 0 を返し得る。
    if (name === 'working-tree-encoding' && value !== 'unset' && value?.toUpperCase() !== 'UTF-8') return;
  }
  if (source.length) {
    const pinned = await git([...source, ...query]);
    if (pinned?.code !== 0 || !pinned.output.equals(attrs.output)) return;
  }
  const converted = await git([...source, 'hash-object', '--', path]);
  if (converted?.code !== 0) return;
  const oid = converted.output.toString().trimEnd();
  if (blobId(bytes, oid) === oid) return bytes;
  const lf = Buffer.from(Buffer.from(bytes).toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
  if (blobId(lf, oid) !== oid) return;
  // hash-object は add と違い、既存の CRLF を自動判定時に保持する規則を適用しない。
  const ignoreCase = await git(['config', '--type=bool', 'core.ignorecase']);
  if (ignoreCase?.code !== 0 && ignoreCase?.code !== 1) return;
  const magic = ignoreCase.output.toString() === 'true\n' ? ':(top,literal,icase)' : ':(top,literal)';
  const eol = await git([...source, 'ls-files', '--format=%(eolinfo:index) %(eolattr)', '--', magic + prefix + path]);
  if (eol?.code !== 0) return;
  if (!eol.output.length) return lf;
  const [line, end] = eol.output.toString().split('\n');
  if (end !== '') return;
  const [index, attr] = line!.split(' ');
  if (attr !== '' && attr !== 'text=auto') return lf;
  return index === 'crlf' || index === 'mixed' ? bytes : lf;
}

async function collect(cwd: string, git: Git, prefix: string | undefined, paths: readonly string[]) {
  const patterns = paths.map(glob);
  const files = await readCodeFiles(cwd, (path, prefix) => patterns.some(match => match?.(path, prefix)));
  if (files === 'unavailable' || prefix === undefined || !files.length) return files;
  // 属性ファイルが作業ツリーにないと、check-attr はインデックスに遡るが hash-object は遡らない。
  // 削除・sparse-checkout 等では有効な属性と照合した HEAD を変換にも指定する。
  const attrs = await git(['ls-files', '-t', '-z', '--cached', '--deleted', '--', ':(top,glob)**/' + ATTRIBUTES_FILE]);
  if (attrs?.code !== 0) return 'unavailable';
  const source = /(?:^|\0)[^H]/.test(attrs.output.toString()) ? ['--attr-source=HEAD'] : [];
  const stored = [];
  for (const file of files) {
    const bytes = await storedBytes(git, file, prefix, source);
    if (!bytes) return 'unavailable';
    stored.push({ path: file.path, bytes });
  }
  return stored;
}

export async function readWatchSnapshot(
  cwd: string, env: Environment, input: Omit<GateSnapshot, 'watch'>,
): Promise<WatchSnapshot> {
  const git: Git = async args => {
    const result = await runGitBytes(cwd, env, [
      '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args,
    ]);
    if (!result?.stderr?.length) return result;
  };
  const { prior, gate2 } = decisionHistory(input.decisions, featureInputs(input), input);
  const { featureId, watchPaths } = input.feature.plan;
  const confirmed = prior.watch !== 'unrecoverable' && prior.watch.confirmed;
  const { prefix, ...place } = await environment(cwd, git, featureId, confirmed).catch(() => unknown);
  const snapshot = { environment: place, files: [] };
  const scope = previousScope(snapshot, prior.watch);
  if (!scope || place.kind === 'unknown') return snapshot;
  const saved = gate2 && !gate2.conflict ? gate2.decision.baseline : undefined;
  const paths = [...scope.previousPaths, ...watchPaths];
  if (saved?.previousPaths) paths.push(...saved.previousPaths);
  const files = await collect(cwd, git, prefix, paths).catch(() => 'unavailable' as const);
  return { environment: place, files };
}
