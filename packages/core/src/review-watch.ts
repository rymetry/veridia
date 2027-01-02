import { createHash } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { isValidId, normalizeId, parsePlan } from '@veridia/schema';
import {
  entryKind, isSameEntry, isWorkspaceDirectory, openIndexReader, readCodeFiles, type TrackedName,
} from './artifact-store.ts';
import { decisionHistory, featureInputs } from './decision-history.ts';
import { decisionsUnread, type GateSnapshot } from './gate-decisions.ts';
import type { SourceFile } from './gate-inputs.ts';
import { createGitRunner, type Environment, type GitRunner } from './git-settings.ts';
import { ATTRIBUTES_FILE, outsideCodeScope, PROJECT_FILE, TIER1_DIRECTORIES } from './layout.ts';
import { isManagedPath, managedPathKey } from './managed-path.ts';
import { glob } from './watch-glob.ts';
import { isWatchBaseline, previousScope, type WatchEnvironment, type WatchSnapshot } from './watch-paths.ts';
import { isPlainRecord, parseArtifact, type Diagnostic } from './workspace-facts.ts';

type PreviousPaths = Extract<WatchEnvironment, { kind: 'git' }>['previousPaths'];

async function treeEntries(git: GitRunner, tree: string) {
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

type Workspace = { root: string; prefix: string; isWorkspace(path: string): Promise<boolean> };

async function fromHead(git: GitRunner, head: string, workspace: Workspace, featureId: string, key: PathKey): Promise<PreviousPaths> {
  const { directory, pattern } = TIER1_DIRECTORIES[0];
  let tree = head;
  let folder = workspace.root;
  // Git のパス指定は大文字小文字だけの改名を追わない。各階層で旧名を特定してから子を読む。
  const parents = workspace.prefix.split('/').slice(0, -1);
  for (const [depth, name] of [...parents, ...directory.split('/')].entries()) {
    const entries = await treeEntries(git, tree);
    if (!entries) return 'unknown';
    const matches = [];
    const sameName = (entry: { name: string }) => key(entry.name) === key(name);
    const resolved = entries.some(entry => entry.type === 'tree' && sameName(entry));
    for (const entry of entries) {
      // 通常ファイルなら旧定義はない。リンクやサブモジュールの先にある定義は、この木からは確認できない。
      if (depth <= parents.length && entry.mode?.startsWith('100')) continue;
      // Git が同じ名前とみなすディレクトリがあれば、別の表記のファイルやリンクは旧名ではない。
      if (sameName(entry) || (!(resolved && entry.type === 'blob') &&
          await isSameEntry(join(folder, entry.name), join(folder, name)))) {
        matches.push(entry);
      }
    }
    const [match] = matches;
    if (!match) return 'new';
    if (matches.length > 1 || match.type !== 'tree') return 'unknown';
    tree = match.id;
    folder = join(folder, name);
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
type Tracked = { path: string; tag: string; gitlink: boolean; fullPath: string; unmerged: boolean; alias: string };
type Index = {
  root: string; prefix: string; parents: ReadonlySet<string>; entries: Tracked[];
  key: PathKey; spelling(path: string): Promise<string | undefined>;
};

async function locate(cwd: string, git: GitRunner) {
  const reader = await openIndexReader(cwd);
  const marker = await reader.findUpward('.git');
  // Git は .git のほか、上位の Git ディレクトリに core.worktree がある構成も認識する。
  if (!marker && !await reader.findUpward('HEAD', 'objects', 'refs')) return 'non_git';
  const location = await git(['rev-parse', '--is-inside-work-tree', '--show-toplevel', '--show-prefix']);
  if (location?.code !== 0) return;
  const [inside, root, prefix, end] = location.output.toString().split('\n');
  if (inside !== 'true' || !root || (marker && relative(dirname(marker), root)) || end !== '') return;
  return { root, prefix: prefix!, isWorkspace: (path: string) => isWorkspaceDirectory(root, path, prefix!) };
}

async function readIndex(git: GitRunner, { root, prefix, isWorkspace }: Workspace): Promise<Index | undefined> {
  async function enabled(name: string) {
    const config = await git(['config', '--type=bool', name]);
    if (config?.code === 1) return false;
    if (config?.code === 0) return config.output.toString() === 'true\n';
  }
  const [fold, compose, result] = await Promise.all([
    enabled('core.ignorecase'),
    enabled('core.precomposeunicode'),
    // Git の icase では拾えない別名を見落とさないよう、全体を読んで選ぶ。
    git(['ls-files', '-v', '--stage', '--full-name', '-z', '--', ':(top,literal)']),
  ]);
  if (fold === undefined || compose === undefined || result?.code !== 0) return;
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
  const depth = prefix.split('/').length - 1;
  const rows = result.output.toString().split('\0');
  if (rows.pop() !== '') return;
  const entries = new Map<string, Tracked>();
  // Git は追加するファイルの親を、大小文字だけが違う追跡中の表記へ置き換えて記録する。
  const parents = new Set([prefix]);
  for (const row of rows) {
    const [metadata, ...parts] = row.split('\t');
    const fullPath = parts.join('\t');
    const [tag, mode, , stage] = metadata!.split(' ');
    if (!tag || !mode || !fullPath) return;
    // mutator-disable-next-line MethodExpression: 省いたルートは登録済みで、より深い親は prefix の先頭に一致しない。
    for (const parent of ancestorsOf(fullPath).slice(1, depth + 1)) {
      if (key(prefix).startsWith(key(parent))) parents.add(parent + prefix.slice(parent.length));
    }
    const partsOfPath = fullPath.split('/');
    if (partsOfPath.length <= depth) {
      const unresolved = mode === '160000' || stage !== '0' || tag === 'M';
      if (unresolved && (key(prefix).startsWith(key(fullPath) + '/') || await isWorkspace(fullPath))) return;
      continue;
    }
    const alias = key(fullPath).startsWith(key(prefix)) ? '' : partsOfPath.slice(0, depth).join('/');
    const prior = entries.get(fullPath);
    const unmerged = stage !== '0' || tag === 'M' || !!prior;
    const gitlink = mode === '160000' || !!prior?.gitlink;
    entries.set(fullPath, { tag, gitlink, fullPath, path: partsOfPath.slice(depth).join('/'), unmerged, alias });
  }
  const groups = Map.groupBy(entries.values(), entry => entry.alias);
  const selected = [];
  for (const [other, group] of groups) {
    if (!other || await isWorkspace(other)) selected.push(group);
  }
  return { root, prefix, parents, entries: selected.flat(), key, spelling };
}

async function environment(git: GitRunner, workspace: Workspace, featureId: string, confirmed: boolean, key: PathKey): Promise<WatchEnvironment> {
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

async function convertibleAttributes(git: GitRunner, path: string) {
  // --all なら filter=unspecified も属性名が残る。-filter と filter=unset は同じ出力になる。
  const attrs = await git(['check-attr', '-z', '--all', '--', path]);
  if (attrs?.code !== 0) return;
  // 属性値は UTF-8 とは限らない。異なるバイトを同じ置換文字にしないよう、1バイトずつ文字にする。
  const fields = attrs.output.toString('latin1').split('\0');
  const reported = Buffer.from(path).toString('latin1');
  if (fields.pop() !== '') return;
  // mutator-disable-next-line ArrayDeclaration: 全組に同じ固定値を足しても、整列後の属性の一致・不一致は変わらない。
  const values = [];
  while (fields.length) {
    const value = fields.pop();
    const name = fields.pop();
    if (fields.pop() !== reported) return;
    if (name === 'filter') {
      if (value !== 'unset') return;
      const driver = await git(['config', '--name-only', '--get-regexp', '^filter\\.unset\\.']);
      if (driver?.code !== 1) return;
    }
    // hash-object は文字コード変換に失敗しても、元のバイトの ID と終了コード 0 を返し得る。
    if (name === 'working-tree-encoding' && value !== 'unset' && value?.toUpperCase() !== 'UTF-8') return;
    values.push(name + '\0' + value);
  }
  // 出力順は属性ファイルに現れた順で変わる。
  return values.sort().join('\0');
}

/** check-attr に渡す名前ごとの、hash-object の実行場所と引数。 */
type Spellings = ReadonlyMap<string, { readonly at: readonly string[]; readonly path: string; readonly disk: string }>;

async function hashWith(git: GitRunner, names: Spellings, options: readonly string[] = []) {
  const ids = new Set<string>();
  for (const { at, path, disk } of names.values()) {
    const converted = await git([...at, ...options, 'hash-object', '--path=' + path, '--', disk]);
    if (converted?.code !== 0) return;
    ids.add(converted.output.toString().trimEnd());
  }
  const [oid] = ids;
  return ids.size === 1 ? oid : undefined;
}

async function storedBytes(
  git: GitRunner, bytes: Uint8Array, names: Spellings, fullPath: string,
) {
  // Git は属性ファイルの記録をディレクトリ名の大小文字まで区別して探す。
  const answers = new Set<string | undefined>();
  for (const name of names.keys()) answers.add(await convertibleAttributes(git, name));
  // hash-object は filter を実行し得るため、属性の確認がすべて終わるまで始めない。
  if (answers.size !== 1 || answers.has(undefined)) return;
  // check-attr --all は真偽値と同名の文字列を区別しない。表記ごとに変換し、結果の一致も確認する。
  const oid = await hashWith(git, names);
  if (!oid) return;
  if (blobId(bytes, oid) === oid) return bytes;
  const lf = Buffer.from(Buffer.from(bytes).toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
  if (blobId(lf, oid) !== oid) return;
  // hash-object は add と違い、既存の CRLF を自動判定時に保持する規則を適用しない。
  const eol = await git(['ls-files', '--full-name', '-z',
    '--format=%(stage) %(eolinfo:index) %(eolattr)%x09%(path)', '--', ':(top,literal)' + fullPath]);
  if (eol?.code !== 0) return;
  const rows = eol.output.toString().split('\0');
  if (rows.pop() !== '') return;
  // 同名ディレクトリの旧ファイルは、新しい通常ファイルの改行判定に使わない。
  const exact = rows.filter(row => row.slice(row.indexOf('\t') + 1) === fullPath);
  if (!exact.length) return lf;
  const [stage, index, ...attributes] = exact[0]!.split('\t')[0]!.split(' ');
  if (stage !== '0' || exact.length !== 1) return;
  // core.autocrlf 有効下では text と text=set の差が通常の hash-object に現れないため、早期 return より前に確認する。
  if ((index === 'crlf' || index === 'mixed') && names.size > 1 &&
      !await hashWith(git, names, ['-c', 'core.autocrlf=false'])) return;
  const attr = attributes.join(' ');
  if (['text', 'text eol=lf', 'text eol=crlf'].includes(attr)) return lf;
  if (!['', 'text=auto', 'text=auto eol=lf', 'text=auto eol=crlf'].includes(attr)) return;
  return index === 'crlf' || index === 'mixed' ? bytes : lf;
}

function ancestorsOf(path: string) {
  return ['', ...Array.from(path.matchAll(/\//g), ({ index }) => path.slice(0, index + 1))];
}

async function collect(cwd: string, git: GitRunner, index: Index | undefined, paths: readonly string[]) {
  const patterns = paths.map(glob);
  const matches = (path: string, prefix: boolean) => patterns.some(match => match?.(path, prefix));
  const names = new Map<string, TrackedName>();
  const former = new Map<string, TrackedName>();
  const fullPaths = new Map<string, string>();
  const required = new Set<string>();
  if (index) {
    for (const { tag, gitlink, path, fullPath, unmerged, alias } of index.entries) {
      if (outsideCodeScope(path)) continue;
      // 大小文字だけが違う親の下で、同じパスが二重に記録されている場合も、どちらの内容かを決められない。
      if ((unmerged || alias || fullPaths.has(path)) && matches(path, false)) return 'unavailable';
      if (gitlink && matches(path, true)) return 'unavailable';
      if (alias) {
        former.set(path, { path, directory: false });
        for (const parent of ancestorsOf(path).slice(1)) former.set(parent, { path: parent.slice(0, -1), directory: true });
        continue;
      }
      if (tag !== 'H' && matches(path, false)) required.add(path);
      fullPaths.set(path, fullPath);
      // 大小文字だけが違うディレクトリでも、子を調べる前に Git の表記で照合する。
      let name = path;
      while (name) {
        const directory = name !== path;
        const key = index.key(name);
        const prior = names.get(key);
        const clash = !!prior && (prior.path !== name || prior.directory !== directory);
        if (clash && (matches(prior.path, true) || matches(name, true))) return 'unavailable';
        names.set(key, {
          path: name,
          directory,
          ambiguous: clash || !!prior?.ambiguous || (!directory && (unmerged || gitlink)),
        });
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
  const files = await readCodeFiles(cwd, matches, names, former.values(), ignored, index?.key, index?.spelling);
  if (!files) return 'unavailable';
  for (const { path } of files) required.delete(path);
  if (required.size) return 'unavailable';
  if (!index || !files.length) return files.map(({ path, bytes }) => ({ path, bytes }));
  // 属性ファイルが作業ツリーにないと、add と check-attr はインデックスに遡るが hash-object は遡らない。
  const attributes = await git(['ls-files', '--full-name', '-z', '--', ':(top,glob)**/' + ATTRIBUTES_FILE]);
  if (attributes?.code !== 0) return 'unavailable';
  const attributeRows = attributes.output.toString().split('\0');
  if (attributeRows.pop() !== '') return 'unavailable';
  const recorded = new Set(attributeRows);
  const { root, prefix, parents } = index;
  async function omitsAttributes(path: string) {
    for (const directory of ancestorsOf(path)) {
      const name = directory + ATTRIBUTES_FILE;
      if (recorded.has(name) && await entryKind(join(root, name)) !== 'file') return true;
    }
    return false;
  }
  let attrTree: boolean | undefined;
  let sameRepository: boolean | undefined;
  // core.worktree で外側を作業ツリーにした構成では、最上位から別のリポジトリが見つかり得る。
  async function findsSameRepository() {
    const [here, there] = await Promise.all([[], ['-C', root]].map(at => git([...at, 'rev-parse', '--absolute-git-dir'])));
    return here?.code === 0 && there?.code === 0 && here.output.equals(there.output);
  }
  const up = '../'.repeat(ancestorsOf(prefix).length - 1);
  const stored = [];
  for (const file of files) {
    const diskPath = prefix + file.disk;
    const fullPath = fullPaths.get(file.path);
    const candidates = new Set([diskPath, ...(fullPath ? [fullPath] : Array.from(parents, parent => parent + file.path))]);
    for (const candidate of candidates) if (await omitsAttributes(candidate)) return 'unavailable';
    if (candidates.size > 1) {
      attrTree ??= (await git(['config', 'attr.tree']))?.code !== 1;
      if (attrTree) return 'unavailable';
    }
    // hash-object --path は .. を正規化せずに属性を探すため、ワークスペースの外側の表記は最上位から調べる。
    const spellings: Spellings = new Map(Array.from(candidates, name => {
      const path = name.slice(prefix.length);
      return name.startsWith(prefix) ? [path, { at: [], path, disk: file.disk }]
        : [up + name, { at: ['-C', root], path: name, disk: diskPath }];
    }));
    if ([...spellings.values()].some(({ at }) => at.length) && !(sameRepository ??= await findsSameRepository())) return 'unavailable';
    const bytes = await storedBytes(git, file.bytes, spellings, fullPath ?? prefix + file.path);
    if (!bytes) return 'unavailable';
    stored.push({ path: file.path, bytes });
  }
  return stored;
}

async function findIncompleteSources(
  cwd: string, index: Index | undefined, planOnly: boolean,
  files: readonly { readonly path: string }[], unexpected: readonly { readonly path: string }[],
) {
  const separate = '別の Git リポジトリにある正本は確認できません';
  const problems = new Map<string, string>();
  const sources = TIER1_DIRECTORIES
    .filter(({ category }) => category !== 'defects' && !(planOnly && category === 'exploratory'))
    .map(({ directory }) => directory);
  for (const directory of [...sources, 'qa']) {
    if (await entryKind(join(cwd, directory, '.git')) !== 'absent') problems.set(directory, separate);
  }
  if (!index) return problems;
  const diskFoldsCase = await isSameEntry(join(cwd, 'QA'), join(cwd, 'qa'));
  // Git かファイルシステムが大小文字を区別しなければ、QA/ などの記録も同じ正本を指す。
  const foldsCase = diskFoldsCase || index.key('QA') === 'qa';
  async function placeOf(name: string, places: readonly string[]) {
    const usual = foldsCase ? managedPathKey(name) : name;
    if (places.includes(usual)) return usual;
    for (const place of places) {
      if (await isSameEntry(join(cwd, name), join(cwd, place))) return place;
      // 両方とも未展開なら実体を比べられないため、固定の正本名に対する単純な大小文字の違い（ſ と s など）だけ補う。
      if (diskFoldsCase && new RegExp(`^${place}$`, 'iu').test(name) &&
          await entryKind(join(cwd, name)) === 'absent' && await entryKind(join(cwd, place)) === 'absent') return place;
    }
  }
  const listedFiles = new Set(files.map(({ path }) => path));
  const listedUnexpected = new Set(unexpected.map(({ path }) => path));
  const incomplete = index.entries.filter(({ tag, gitlink, unmerged }) => gitlink || unmerged || tag !== 'H');
  for (const [top, entries] of Map.groupBy(incomplete, ({ path }) => path.split('/')[0]!)) {
    // qa と異なる項目なら、その子やリンク先を調べない。
    if (!await placeOf(top, ['qa'])) continue;
    for (const { path, gitlink, unmerged } of entries) {
      const parts = path.split('/');
      const [, second, third] = parts;
      const directory = second && await placeOf('qa/' + second, sources) || 'qa';
      const child = directory === 'qa' ? second : third;
      const name = child ? directory + '/' + child : directory;
      const deep = parts.length > (directory === 'qa' ? 2 : 3);
      // 一覧は直下の隠しファイル以外をすべて正本として調べ、規則に合わない名前も診断する。
      const inspected = directory === 'qa' ? managedPathKey(name) === PROJECT_FILE : !child?.startsWith('.');
      if (child && !inspected) continue;
      if (gitlink) problems.set(name, separate);
      else if (unmerged) problems.set(name, 'Git の競合が未解決です');
      else if (!listedUnexpected.has(name) && (deep || !listedFiles.has(name))) {
        problems.set(name, 'Git の追跡対象が未展開です');
      }
    }
  }
  return problems;
}

export async function readReviewWorkspace(
  cwd: string, env: Environment, planOnly: boolean, files: readonly SourceFile[], diagnostics: Diagnostic[],
) {
  const run = createGitRunner(cwd, env);
  const readOnlyGit: GitRunner = async args => {
    const result = await run([
      '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'advice.sparseIndexExpanded=false', ...args,
    ]);
    if (!result?.stderr?.length) return result;
  };
  const location = await locate(cwd, readOnlyGit).catch(() => undefined);
  const index = location && location !== 'non_git' ? await readIndex(readOnlyGit, location).catch(() => undefined) : undefined;
  // 一覧の診断のうち、実在する項目を指すのは unexpected_file だけ。
  const unexpected = diagnostics.filter(({ code }) => code === 'unexpected_file');
  const problems = index || location === 'non_git'
    ? await findIncompleteSources(cwd, index, planOnly, files, unexpected).catch(() => undefined) : undefined;
  for (const [path, message] of problems ?? [['qa', 'Git の追跡状態を確認できません'] as const]) {
    diagnostics.push({ path, code: 'unexpected_file', pointer: '', line: null, message });
  }

  return async (input: Omit<GateSnapshot, 'watch'>): Promise<{ watch: WatchSnapshot; previousWatch?: WatchSnapshot }> => {
    const unknown = { kind: 'unknown' } as const;
    if (planOnly || !location) return { watch: { environment: unknown, files: 'unavailable' } };
    const { prior, gate2 } = decisionHistory(input.decisions, featureInputs(input), input);
    const { featureId, watchPaths } = input.feature.plan;
    const watchHistory = decisionsUnread(input) ? 'unrecoverable' : prior.watch;
    const skipHead = watchHistory === 'unrecoverable' || watchHistory.confirmed;
    const place = location === 'non_git' ? { kind: 'non_git' } as const
      : await environment(readOnlyGit, location, featureId, skipHead, index?.key ?? (name => name)).catch(() => unknown);
    const watch: WatchSnapshot = { environment: place, files: 'unavailable' };
    const scope = previousScope(watch, watchHistory);
    if (place.kind === 'unknown' || (location !== 'non_git' && !index)) return { watch };
    const read = (paths: readonly string[]) => collect(cwd, readOnlyGit, index, paths).catch(() => 'unavailable' as const);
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
