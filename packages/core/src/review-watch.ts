import { createHash } from 'node:crypto';
import { dirname, relative } from 'node:path';
import { isValidId, normalizeId, parsePlan } from '@veridia/schema';
import { isWorkspaceDirectory, openIndexReader, readCodeFiles } from './artifact-store.ts';
import { decisionHistory, featureInputs } from './decision-history.ts';
import type { GateSnapshot } from './gate-decisions.ts';
import { categoryOf, type SourceFile } from './gate-inputs.ts';
import { runGitBytes, type Environment } from './git-settings.ts';
import { ATTRIBUTES_FILE, outsideCodeScope, PROJECT_FILE, TIER1_DIRECTORIES } from './layout.ts';
import { isManagedPath } from './managed-path.ts';
import { glob } from './watch-glob.ts';
import { isWatchBaseline, previousScope, type WatchEnvironment, type WatchSnapshot } from './watch-paths.ts';
import { isPlainRecord, parseArtifact, type Diagnostic } from './workspace-facts.ts';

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

type Workspace = { prefix: string; isWorkspace(path: string): Promise<boolean> };

async function fromHead(git: Git, head: string, workspace: Workspace, featureId: string, key: PathKey): Promise<PreviousPaths> {
  const { directory, pattern } = TIER1_DIRECTORIES[0];
  let tree = head;
  // Git のパス指定は大文字小文字だけの改名を追わない。各階層で旧名を特定してから子を読む。
  const parents = workspace.prefix.split('/').slice(0, -1);
  for (const [depth, name] of [...parents, ...directory.split('/')].entries()) {
    const entries = await treeEntries(git, tree);
    if (!entries) return 'unknown';
    const matches = [];
    for (const entry of entries) {
      if (depth === parents.length && entry.type !== 'tree') continue;
      if (key(entry.name) === key(name) ||
          (depth < parents.length && entry.type === 'tree' &&
            await workspace.isWorkspace(parents.with(depth, entry.name).join('/')))) {
        matches.push(entry);
      }
    }
    const [match] = matches;
    if (!match) return 'new';
    if (matches.length > 1 || match.type !== 'tree') return 'unknown';
    tree = match.id;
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

type PathKey = (path: string) => string;
type Tracked = { path: string; tag: string; gitlink: boolean; fullPath: string; unmerged: boolean; alias: boolean };
type Index = { prefix: string; entries: Tracked[]; key: PathKey; spelling(path: string): Promise<string | undefined> };

async function locate(cwd: string, git: Git) {
  const reader = await openIndexReader(cwd);
  const marker = await reader.findUpward('.git');
  // Git は .git のほか、上位の Git ディレクトリに core.worktree がある構成も認識する。
  if (!marker && !await reader.findUpward('HEAD', 'objects', 'refs')) return 'non_git';
  const location = await git(['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--show-prefix']);
  if (location?.code !== 0) return;
  const [inside, root, prefix, end] = location.output.toString().split('\n');
  if (inside !== 'true' || !root || (marker && relative(dirname(marker), root)) || end !== '') return;
  return { prefix: prefix!, isWorkspace: (path: string) => isWorkspaceDirectory(root, path, prefix!) };
}

async function readIndex(git: Git, { prefix, isWorkspace }: Workspace): Promise<Index | undefined> {
  async function enabled(name: string) {
    const config = await git(['config', '--type=bool', name]);
    if (config?.code === 1) return false;
    if (config?.code === 0) return config.output.toString() === 'true\n';
  }
  const fold = await enabled('core.ignorecase');
  const compose = await enabled('core.precomposeunicode');
  if (fold === undefined || compose === undefined) return;
  // Git の macOS 向け変換には NFC と異なる文字がある。候補のパスは Git が返す表記を使う。
  async function spelling(path: string) {
    if (!compose || path === path.normalize()) return path;
    const answer = await git(['check-attr', '-z', 'text', '--', path]);
    if (answer?.code !== 0) return;
    const [name] = answer.output.toString().split('\0');
    if (name?.normalize() === path.normalize()) return name;
  }
  // Git の icase は Ö と ö など、ASCII 外の大小文字を同一視しない。
  const key = (path: string) => fold ? path.replace(/[A-Z]/g, letter => letter.toLowerCase()) : path;
  // listRecorded と同じく同じ深さの候補から選ぶ。Git の icase では拾えない別名を見落とさない。
  const depth = prefix.split('/').length - 1;
  const pattern = depth ? ':(top,glob)' + '*/'.repeat(depth) + '**' : ':(top,literal)';
  const result = await git(['ls-files', '-v', '--stage', '--full-name', '-z', '--', pattern]);
  if (result?.code !== 0) return;
  const rows = result.output.toString().split('\0');
  if (rows.pop() !== '') return;
  const entries = new Map<string, Tracked>();
  const siblings = new Map<string, boolean>();
  for (const row of rows) {
    const [metadata, ...parts] = row.split('\t');
    const fullPath = parts.join('\t');
    const [tag, mode, , stage] = metadata!.split(' ');
    if (!tag || !mode || !fullPath) return;
    const partsOfPath = fullPath.split('/');
    if (partsOfPath.length <= depth) return;
    const alias = !key(fullPath).startsWith(key(prefix));
    if (alias) {
      const other = partsOfPath.slice(0, depth).join('/');
      const same = siblings.get(other) ?? await isWorkspace(other);
      siblings.set(other, same);
      if (!same) continue;
    }
    const prior = entries.get(fullPath);
    const unmerged = stage !== '0' || tag === 'M' || !!prior;
    const gitlink = mode === '160000' || !!prior?.gitlink;
    entries.set(fullPath, { tag, gitlink, fullPath, path: partsOfPath.slice(depth).join('/'), unmerged, alias });
  }
  return { prefix, entries: [...entries.values()], key, spelling };
}

async function environment(git: Git, workspace: Workspace, featureId: string, confirmed: boolean, key: PathKey): Promise<WatchEnvironment> {
  const unknown = { kind: 'unknown' } as const;
  const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (head?.code === 1) {
    // HEAD の解決失敗だけでは unborn と区別できない。指すブランチが存在しないことも確かめる。
    const ref = await git(['symbolic-ref', '-q', 'HEAD']);
    const branch = ref?.output.toString().trimEnd();
    if (ref?.code !== 0 || !branch?.startsWith('refs/heads/')) return unknown;
    const found = await git(['show-ref', '--verify', '--quiet', branch]);
    return found?.code === 1 ? { kind: 'unborn' } : unknown;
  }
  const id = head?.output.toString().trimEnd();
  if (head?.code !== 0 || !id || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) return unknown;
  const previousPaths = confirmed ? 'unknown' : await fromHead(git, id, workspace, featureId, key);
  return { kind: 'git', source: 'HEAD', previousPaths };
}

function blobId(bytes: Uint8Array, oid: string) {
  return createHash(oid.length === 64 ? 'sha256' : 'sha1')
    .update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

async function storedBytes(git: Git, { disk: path, bytes }: SourceFile & { disk: string }, fullPath: string, source: string[]) {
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
  const eol = await git([...source, 'ls-files', '--full-name', '-z',
    '--format=%(stage) %(eolinfo:index) %(eolattr)%x09%(path)', '--', ':(top,literal)' + fullPath]);
  if (eol?.code !== 0) return;
  const rows = eol.output.toString().split('\0');
  if (rows.pop() !== '') return;
  // 同名ディレクトリの旧ファイルは、新しい通常ファイルの改行判定に使わない。
  const exact = rows.filter(row => row.slice(row.indexOf('\t') + 1) === fullPath);
  if (!exact.length) return lf;
  const [stage, index, ...attributes] = exact[0]!.split('\t')[0]!.split(' ');
  if (stage !== '0' || exact.length !== 1) return;
  const attr = attributes.join(' ');
  if (['text', 'text eol=lf', 'text eol=crlf'].includes(attr)) return lf;
  if (!['', 'text=auto', 'text=auto eol=lf', 'text=auto eol=crlf'].includes(attr)) return;
  return index === 'crlf' || index === 'mixed' ? bytes : lf;
}

async function collect(cwd: string, git: Git, index: Index | undefined, paths: readonly string[]) {
  const patterns = paths.map(glob);
  const matches = (path: string, prefix: boolean) => patterns.some(match => match?.(path, prefix));
  const names = new Map<string, { path: string; directory: boolean }>();
  const fullPaths = new Map<string, string>();
  const required = new Set<string>();
  if (index) {
    for (const { tag, gitlink, path, fullPath, unmerged, alias } of index.entries) {
      if (outsideCodeScope(path)) continue;
      if ((unmerged || alias) && matches(path, false)) return 'unavailable';
      if (gitlink && matches(path, true)) return 'unavailable';
      if (tag !== 'H' && matches(path, false)) required.add(path);
      fullPaths.set(path, fullPath);
      // 大小文字だけが違うディレクトリでも、子を調べる前に Git の表記で照合する。
      let name = path;
      while (name) {
        const key = index.key(name);
        const prior = names.get(key);
        if (prior && prior.path !== name && (matches(prior.path, true) || matches(name, true))) return 'unavailable';
        names.set(key, { path: name, directory: name !== path });
        name = name.substring(0, name.lastIndexOf('/'));
      }
    }
  }
  async function ignored(path: string) {
    if (!index) return false;
    const answer = await git(['check-ignore', '--no-index', '-q', '--', './' + path]);
    if (answer?.code === 0) return true;
    if (answer?.code === 1) return false;
  }
  const files = await readCodeFiles(cwd, matches, names, ignored, index?.key, index?.spelling);
  if (!files) return 'unavailable';
  for (const { path } of files) required.delete(path);
  if (required.size) return 'unavailable';
  if (!index || !files.length) return files.map(({ path, bytes }) => ({ path, bytes }));
  // 属性ファイルが作業ツリーにないと、check-attr はインデックスに遡るが hash-object は遡らない。
  // 削除・sparse-checkout 等では有効な属性と照合した HEAD を変換にも指定する。
  const attrs = await git(['ls-files', '-t', '-z', '--cached', '--deleted', '--', ':(top,glob)**/' + ATTRIBUTES_FILE]);
  if (attrs?.code !== 0) return 'unavailable';
  const source = /(?:^|\0)[^H]/.test(attrs.output.toString()) ? ['--attr-source=HEAD'] : [];
  const stored = [];
  for (const file of files) {
    const bytes = await storedBytes(git, file,
      fullPaths.get(file.path) ?? index.prefix + file.path, source);
    if (!bytes) return 'unavailable';
    stored.push({ path: file.path, bytes });
  }
  return stored;
}

export async function readReviewWorkspace(
  cwd: string, env: Environment, planOnly: boolean, files: readonly SourceFile[], diagnostics: Diagnostic[],
) {
  const git: Git = async args => {
    const result = await runGitBytes(cwd, env, [
      '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'advice.sparseIndexExpanded=false', ...args,
    ]);
    if (!result?.stderr?.length) return result;
  };
  const location = await locate(cwd, git).catch(() => undefined);
  const index = location && location !== 'non_git' ? await readIndex(git, location) : undefined;
  if (index) {
    const present = new Set(files.map(file => file.path));
    for (const { tag, path, unmerged } of index.entries) {
      if (!unmerged && (tag === 'H' || present.has(path))) continue;
      if (path !== PROJECT_FILE) {
        const category = categoryOf(path);
        if (!category || category === 'defects' || (planOnly && category === 'exploratory')) continue;
      }
      diagnostics.push({ path, code: 'unexpected_file', pointer: '', line: null,
        message: unmerged ? 'Git の競合が未解決です' : 'Git の追跡対象が未展開です' });
    }
  } else if (location !== 'non_git') {
    diagnostics.push({ path: 'qa', code: 'unexpected_file', pointer: '', line: null, message: 'Git の追跡状態を確認できません' });
  }

  return async (input: Omit<GateSnapshot, 'watch'>): Promise<{ watch: WatchSnapshot; previousWatch?: WatchSnapshot }> => {
    const unknown = { kind: 'unknown' } as const;
    if (planOnly || !location) return { watch: { environment: unknown, files: 'unavailable' } };
    const { prior, gate2 } = decisionHistory(input.decisions, featureInputs(input), input);
    const { featureId, watchPaths } = input.feature.plan;
    const confirmed = prior.watch !== 'unrecoverable' && prior.watch.confirmed;
    const place = location === 'non_git' ? { kind: 'non_git' } as const
      : await environment(git, location, featureId, confirmed, index?.key ?? (name => name)).catch(() => unknown);
    const watch: WatchSnapshot = { environment: place, files: 'unavailable' };
    const scope = previousScope(watch, prior.watch);
    if (place.kind === 'unknown' || (location !== 'non_git' && !index)) return { watch };
    const read = (paths: readonly string[]) => collect(cwd, git, index, paths).catch(() => 'unavailable' as const);
    const saved = gate2 && !gate2.conflict ? gate2.decision.baseline : undefined;
    const comparison = isWatchBaseline(saved) ? [...saved.previousPaths, ...saved.currentPaths] : undefined;
    let current = watch;
    if (scope) {
      const paths = [...scope.previousPaths, ...watchPaths];
      current = { ...watch, files: await read(paths) };
      if (current.files !== 'unavailable' && comparison?.every(path => paths.includes(path))) return { watch: current };
    }
    if (!comparison) return { watch: current };
    return { watch: current, previousWatch: { ...watch, files: await read(comparison) } };
  };
}
