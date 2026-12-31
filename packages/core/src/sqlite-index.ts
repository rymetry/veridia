import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { env, execPath, platform } from 'node:process';
import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { normalizeId } from '@veridia/schema';
import { openIndexReader, type ArtifactReader, type IndexReader } from './artifact-store.ts';
import {
  checkScope,
  clockTime,
  evaluateWorkspace,
  extractFile,
  scanWorkspace,
  summarizeWorkspace,
  type CheckResult,
  type FileFacts,
  type IndexedArtifactHash,
  type WorkspaceScan,
  type WorkspaceStatus,
} from './check-workspace.ts';
import type { Environment } from './git-settings.ts';
import { canUseIndex } from './git-state.ts';
import { validDiagnostics, validMetadata } from './index-json.ts';
import { indexPaths, TEMPORARY_PREFIX } from './layout.ts';
import { interrupted, OperationError, type ErrorDetails } from './operation-error.ts';
import type { FileMetadata } from './workspace-facts.ts';

export type IndexFaultHooks = {
  readonly busyTimeoutMs?: number;
  readonly onBeforeCommit?: () => void;
};

type SyncOptions = {
  readonly env?: Environment;
  readonly reader?: ArtifactReader;
  readonly faultHooks?: IndexFaultHooks;
};

export type IndexedStatusOptions = SyncOptions & { readonly now: Date };
export type IndexedCheckOptions = IndexedStatusOptions & { readonly scope?: string };

export async function checkWorkspaceWithIndex(
  cwd: string,
  options: IndexedCheckOptions,
): Promise<CheckResult> {
  const nowMs = clockTime(options);
  const scope = checkScope(options.scope);
  const { scan, files } = await snapshot(cwd, options);
  return evaluateWorkspace(scan, files, { scope, nowMs });
}

export async function queryWorkspaceStatus(
  cwd: string,
  options: IndexedStatusOptions,
): Promise<WorkspaceStatus> {
  const nowMs = clockTime(options);
  const { scan, files } = await snapshot(cwd, options);
  return summarizeWorkspace(scan, files, nowMs);
}

export async function syncWorkspaceIndex(
  cwd: string,
  options: SyncOptions = {},
): Promise<readonly IndexedArtifactHash[]> {
  const { files } = await snapshot(cwd, options);
  return files.map(({ path, tier, category, sha256 }) => ({ path, tier, category, sha256 }));
}

type Snapshot = { readonly scan: WorkspaceScan; readonly files: readonly FileFacts[] };
const pending = new Map<string, Promise<unknown>>();

function inMemory(scan: WorkspaceScan): Snapshot {
  return { scan, files: scan.files.map(extractFile) };
}

type IndexOptions = SyncOptions & { readonly timeout: number };

async function snapshot(cwd: string, options: SyncOptions): Promise<Snapshot> {
  const { busyTimeoutMs: timeout = 5000 } = options.faultHooks ?? {};
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 2147483647) {
    throw new OperationError('USAGE', 'ロック待機時間が範囲外です。');
  }
  if (options.reader) return inMemory(await scanWorkspace(options.reader));
  const root = await realpath(cwd);
  return serialize(pending, root, () => readWorkspace(root, { ...options, timeout }));
}

// 同じイベントループ上での同期待機は、先にロックを取った側の再開も止めてしまう。
export async function serialize<T>(
  queue: Map<string, Promise<unknown>>,
  root: string,
  run: () => Promise<T>,
): Promise<T> {
  const task = (queue.get(root) ?? Promise.resolve()).then(run, run);
  queue.set(root, task);
  try {
    return await task;
  } finally {
    if (queue.get(root) === task) queue.delete(root);
  }
}

async function readWorkspace(root: string, options: IndexOptions): Promise<Snapshot> {
  const reader = await openIndexReader(root);
  const scan = await scanWorkspace(reader);
  try {
    return await synchronize(root, reader, scan, options);
  } catch (error) {
    throw synchronizationError(error);
  }
}

const DIRECTORY = '.veridia';
const LOCK = '.veridia/index.lock';
const INDEX = '.veridia/index.sqlite';
const SIDECARS = ['-wal', '-shm', '-journal'];
const APPLICATION_ID = 0x56524449;
const EXTRACTOR_VERSION = '3';

function synchronizationError(cause: unknown, details: ErrorDetails = {}): OperationError {
  if (cause instanceof OperationError) {
    return details.leftovers ? interrupted(cause, [], details.leftovers) : cause;
  }
  const code = sqliteCode(cause);
  if (code === 5 || code === 6) return lockConflict(cause, details);
  return new OperationError('WRITE_FAILED', 'インデックスの同期に失敗しました。', details, { cause });
}

function lockConflict(cause: unknown, details: ErrorDetails = {}): OperationError {
  return new OperationError(
    'SQLITE_LOCK_CONFLICT',
    'インデックスのロックを取得できませんでした。ほかの処理の終了後に再実行してください。',
    details,
    { cause },
  );
}

function conflict(path: string): OperationError {
  return new OperationError('WORKSPACE_CONFLICT', `${path} をインデックスに使用できません。`, { path });
}

function sqliteCode(error: unknown): number | undefined {
  if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number') {
    return error.errcode & 0xff;
  }
  return undefined;
}

async function synchronize(
  root: string,
  reader: IndexReader,
  scan: WorkspaceScan,
  options: IndexOptions,
): Promise<Snapshot> {
  const temporary = `${DIRECTORY}/${TEMPORARY_PREFIX}${randomUUID()}`;
  const paths = indexPaths(temporary);
  for (const name of await readdir(root)) {
    if (name.toLowerCase() === DIRECTORY && name !== DIRECTORY) throw conflict(name);
  }
  const exists = await reader.hasDirectory(DIRECTORY);
  if (exists) {
    for (const name of await readdir(join(root, DIRECTORY))) {
      const lower = name.toLowerCase();
      if (lower === '.git' || (name !== lower && paths.includes(`${DIRECTORY}/${lower}`))) {
        throw conflict(`${DIRECTORY}/${name}`);
      }
    }
  } else if (!(await reader.hasDirectory('qa'))) {
    return inMemory(scan);
  }
  if (!(await canUseIndex(root, options.env ?? env, reader, paths))) return inMemory(scan);
  if (!exists) await mkdir(join(root, DIRECTORY), { recursive: true });
  await ownership(root, false);
  const { DatabaseSync } = await import('node:sqlite');
  const hooks = options.faultHooks;
  const busy = `PRAGMA busy_timeout = ${options.timeout};`;
  const gate = new DatabaseSync(join(root, LOCK));
  try {
    gate.exec(`${busy} PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE;`);
    try {
      const state = await ownership(root, true);
      const session = { DatabaseSync, busy, scan, hooks };
      if (state === 'owned') {
        const files = update(join(root, INDEX), session);
        if (files) return { scan, files };
      }
      return { scan, files: await rebuild(root, temporary, session) };
    } finally {
      gate.exec('ROLLBACK');
    }
  } finally {
    gate.close();
  }
}

async function size(root: string, path: string, recheckUnlinked = false): Promise<number | undefined> {
  try {
    const absolute = join(root, path);
    let info = await lstat(absolute);
    // macOS では他のプロセスの rename や unlink と重なると、消えた旧ファイルの情報が返ることがある。
    if (recheckUnlinked && info.isFile() && info.nlink === 0) info = await lstat(absolute);
    if (!info.isFile() || info.nlink !== 1) throw conflict(path);
    return info.size;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

type Ownership = 'owned' | 'missing' | 'corrupt';

async function ownership(root: string, locked: boolean): Promise<Ownership> {
  const lock = await size(root, LOCK);
  if (lock !== 0 && (locked || lock !== undefined)) throw conflict(LOCK);
  let nonempty: string | undefined;
  for (const suffix of SIDECARS) {
    if ((await size(root, LOCK + suffix)) !== undefined) throw conflict(LOCK + suffix);
    if ((await size(root, INDEX + suffix, !locked)) ?? 0) nonempty = INDEX + suffix;
  }
  const length = await size(root, INDEX, !locked);
  if (length === undefined) {
    if (nonempty) throw conflict(nonempty);
    return 'missing';
  }
  if (length < 100) return 'corrupt';
  const header = await readHeader(join(root, INDEX));
  if (header.length > 100) {
    throw new OperationError('WRITE_FAILED', 'インデックスのヘッダー読み取り結果が 100 バイトを超えました。', { path: INDEX });
  }
  if (header.length < 100 || !header.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) {
    return 'corrupt';
  }
  if (header.readUInt32BE(68) !== APPLICATION_ID) throw conflict(INDEX);
  // 書込形式が 2 を超えると SQLite は読み取り専用で開き、差分が出るまで失敗しない。
  if (header.readUInt8(18) > 2) return 'corrupt';
  // SQLite のスキーマ形式は最大 4。範囲外でも SQLITE_CORRUPT ではなく汎用エラーになる。
  if (header.readUInt32BE(44) > 4) return 'corrupt';
  return 'owned';
}

function binaryOutput(file: string, args: string[], options: { env?: Environment } = {}): Promise<Buffer> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const child = execFile(file, args, { encoding: 'buffer', ...options },
    (error, stdout) => error ? reject(error) : resolve(stdout));
  child.stdin?.end();
  return promise;
}

async function readHeader(path: string): Promise<Buffer> {
  if (platform === 'win32') {
    const handle = await open(path, 'r');
    try {
      const bytes = Buffer.alloc(100);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return bytes.subarray(0, offset);
    } finally {
      await handle.close();
    }
  }
  // POSIX では同じ DB を SQLite を介さずに開閉すると、同一プロセスの fcntl ロックが外れる。
  for (const dd of ['/bin/dd', '/usr/bin/dd']) {
    try {
      return await binaryOutput(dd, ['ibs=1', 'count=100', `if=${path}`]);
    } catch {
      // dd が使えない環境でも、最後の Node プロセスの読み取りエラーは呼び出し側へ返す。
    }
  }
  // プリロードの標準出力がヘッダーに混ざると、別用途の DB を破損と誤認する。
  const nodeEnv = { ...env };
  delete nodeEnv.NODE_OPTIONS;
  return binaryOutput(execPath, [
    '--no-warnings',
    '-e',
    `const fs = require('node:fs');
     const data = Buffer.alloc(100);
     const fd = fs.openSync(process.argv[1], 'r');
     try {
       let offset = 0;
       while (offset < data.length) {
         const n = fs.readSync(fd, data, offset, data.length - offset, null);
         if (!n) break;
         offset += n;
       }
       process.stdout.write(data.subarray(0, offset));
     } finally { fs.closeSync(fd); }`,
    path,
  ], { env: nodeEnv });
}

type Session = {
  readonly DatabaseSync: typeof DatabaseSync;
  readonly busy: string;
  readonly scan: WorkspaceScan;
  readonly hooks: IndexFaultHooks | undefined;
};

function update(path: string, session: Session): readonly FileFacts[] | undefined {
  const db = new session.DatabaseSync(path);
  try {
    db.exec(session.busy);
    if (db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') return undefined;
    db.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;');
    const cache = load(db);
    if (!cache) return undefined;
    return commit(db, session, cache);
  } catch (error) {
    const code = sqliteCode(error);
    if (code === 11 || code === 26 || error instanceof InvalidIndexValue) return undefined;
    throw error;
  } finally {
    db.close();
  }
}

async function rebuild(root: string, temporary: string, session: Session): Promise<readonly FileFacts[]> {
  const path = join(root, temporary);
  for (const suffix of SIDECARS) {
    if ((await size(root, temporary + suffix)) !== undefined) throw conflict(temporary + suffix);
  }
  const handle = await open(path, 'wx');
  try {
    await handle.close();
    const files = createDatabase(path, session);
    for (const suffix of SIDECARS) {
      if ((await size(root, temporary + suffix)) !== undefined) {
        throw new OperationError('WRITE_FAILED', '一時インデックスの補助ファイルが残っています。');
      }
    }
    await publish(root, path);
    return files;
  } catch (error) {
    const leftovers: string[] = [];
    for (const suffix of ['', ...SIDECARS]) {
      try {
        if ((await size(root, temporary + suffix)) !== undefined) await unlink(path + suffix);
      } catch {
        leftovers.push(path + suffix);
      }
    }
    if (leftovers.length) throw synchronizationError(error, { leftovers });
    throw error;
  }
}

function createDatabase(path: string, session: Session): readonly FileFacts[] {
  const db = new session.DatabaseSync(path);
  try {
    // 所有権ヘッダと全ページを先に本体へ確定し、未反映の WAL を公開しない。
    db.exec(`${session.busy} PRAGMA application_id = ${APPLICATION_ID};
      PRAGMA user_version = 1; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;`);
    db.exec(DDL.join(';'));
    db.prepare("INSERT INTO meta VALUES ('EXTRACTOR_VERSION', ?)").run(EXTRACTOR_VERSION);
    const files = commit(db, session, new Map());
    if (db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') {
      throw new OperationError('WRITE_FAILED', 'インデックスを WAL モードに変更できませんでした。');
    }
    const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (checkpoint?.busy !== 0 || checkpoint.log !== checkpoint.checkpointed) {
      throw new OperationError('WRITE_FAILED', 'インデックスのチェックポイントが完了しませんでした。');
    }
    return files;
  } finally {
    db.close();
  }
}

async function publish(root: string, path: string): Promise<void> {
  const delays = [10, 20, 40, 80, 160, 320];
  for (;;) {
    await ownership(root, true);
    try {
      for (const suffix of SIDECARS) {
        if ((await size(root, INDEX + suffix)) !== undefined) await unlink(join(root, INDEX + suffix));
      }
      await rename(path, join(root, INDEX));
      return;
    } catch (error) {
      if (platform !== 'win32' || !(error instanceof Error) || !('code' in error) ||
          !['EBUSY', 'EPERM', 'EACCES'].includes(String(error.code))) throw error;
      const wait = delays.shift();
      if (wait === undefined) throw lockConflict(error);
      await setTimeout(wait);
    }
  }
}

const DDL = [
  `CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE files (
    path TEXT PRIMARY KEY,
    tier INTEGER NOT NULL,
    category TEXT NOT NULL,
    category_rank INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    owner_feature_id TEXT,
    metadata_json TEXT,
    diagnostics_json TEXT NOT NULL,
    seal_sha256 TEXT NOT NULL
  ) STRICT`,
  'CREATE INDEX idx_files_owner_feature ON files(owner_feature_id)',
  'CREATE INDEX idx_files_rank_path ON files(category_rank, path)',
  `CREATE TABLE definitions (
    path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    id TEXT NOT NULL,
    normalized_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    feature_id TEXT,
    line INTEGER NOT NULL,
    pointer TEXT NOT NULL,
    PRIMARY KEY (path, ordinal)
  ) STRICT`,
  'CREATE INDEX idx_definitions_id ON definitions(id)',
  'CREATE INDEX idx_definitions_normalized ON definitions(normalized_id)',
  'CREATE INDEX idx_definitions_feature ON definitions(feature_id)',
  `CREATE TABLE trace_edges (
    source_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    source_id TEXT,
    source_feature_id TEXT,
    relation TEXT NOT NULL,
    target_id_json TEXT NOT NULL,
    expected_kind TEXT NOT NULL,
    check_cross_ref INTEGER NOT NULL,
    line INTEGER NOT NULL,
    pointer TEXT NOT NULL,
    PRIMARY KEY (source_path, ordinal)
  ) STRICT`,
  'CREATE INDEX idx_trace_edges_target ON trace_edges(target_id_json)',
  'CREATE INDEX idx_trace_edges_source_feature ON trace_edges(source_feature_id)',
];

function validSchema(db: DatabaseSync): boolean {
  if (db.prepare('PRAGMA user_version').get()?.user_version !== 1) return false;
  // 未知の CHECK 式を integrity_check に実行させない。
  const schema = readRows(db.prepare('SELECT CAST(name AS BLOB) AS name, CAST(sql AS BLOB) AS sql FROM sqlite_schema'));
  const expected = new Set(DDL);
  for (const { name, sql } of schema) {
    if (typeof name !== 'string' || name.includes('\0')) return false;
    if (name.startsWith('sqlite_')) continue;
    if (typeof sql !== 'string' || !expected.delete(sql)) return false;
  }
  if (expected.size !== 0) return false;
  if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok') return false;
  if (db.prepare('SELECT 1 AS broken FROM pragma_foreign_key_check LIMIT 1').get()) return false;
  const meta = readRows(selectRows(db, 'meta'));
  return meta.length === 1 && meta[0]?.key === 'EXTRACTOR_VERSION' && meta[0].value === EXTRACTOR_VERSION;
}

function records(facts: FileFacts) {
  const { path, tier, category, categoryRank, sha256, ownerFeatureId, metadata } = facts;
  return {
    file: {
      path,
      tier,
      category,
      category_rank: categoryRank,
      sha256,
      owner_feature_id: ownerFeatureId,
      metadata_json: tier === 1 ? JSON.stringify(metadata) : null,
      diagnostics_json: JSON.stringify(facts.diagnostics),
    },
    definitions: facts.definitions.map(({ id, kind, featureId, line, pointer }, ordinal) => ({
      path,
      ordinal,
      id,
      normalized_id: normalizeId(id),
      kind,
      feature_id: featureId,
      line,
      pointer,
    })),
    edges: facts.edges.map((edge, ordinal) => ({
      source_path: path,
      ordinal,
      source_id: edge.sourceId,
      source_feature_id: edge.sourceFeatureId,
      relation: edge.relation,
      target_id_json: JSON.stringify(edge.targetId),
      expected_kind: edge.expectedKind,
      check_cross_ref: Number(edge.checkCrossRef),
      line: edge.line,
      pointer: edge.pointer,
    })),
  };
}

function seal(rows: unknown): string {
  return createHash('sha256').update(JSON.stringify([EXTRACTOR_VERSION, rows])).digest('hex');
}

function commit(
  db: DatabaseSync,
  session: Session,
  cache: ReadonlyMap<string, FileFacts>,
): readonly FileFacts[] {
  const remove = db.prepare('DELETE FROM files WHERE path = ?');
  // REPLACE の削除で古い定義と参照も ON DELETE CASCADE により消える。
  const insert = db.prepare('INSERT OR REPLACE INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const define = db.prepare('INSERT INTO definitions VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const trace = db.prepare('INSERT INTO trace_edges VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const current = new Set<string>(session.scan.files.map(({ path }) => path));
  for (const path of cache.keys()) {
    if (!current.has(path)) remove.run(path);
  }
  const files = session.scan.files.map((input) => {
    const old = cache.get(input.path);
    if (old && old.sha256 === input.sha256 && old.tier === input.tier &&
        old.category === input.category && old.categoryRank === input.categoryRank) return old;
    const facts = extractFile(input);
    const rows = records(facts);
    insert.run(...Object.values(rows.file), seal(rows));
    for (const row of rows.definitions) define.run(...Object.values(row));
    for (const row of rows.edges) trace.run(...Object.values(row));
    return facts;
  });
  session.hooks?.onBeforeCommit?.();
  db.exec('COMMIT');
  return files;
}

type Row = Record<string, SQLOutputValue>;

class InvalidIndexValue extends Error {}

// Node 22.13.0 の TEXT は NUL 以降を失い、不正な UTF-8 も置換文字に変わる。
// 正規 DDL と照合済みの列を保存順に読み、元のバイト列と照合する。
function selectRows(db: DatabaseSync, table: string, clause = ''): StatementSync {
  const columns = db.prepare('SELECT name, type FROM pragma_table_info(?) ORDER BY cid').all(table);
  const projection = columns.map(({ name, type }) =>
    type === 'TEXT' ? `CAST(${name} AS BLOB) AS ${name}` : name,
  );
  return db.prepare(`SELECT ${projection.join(', ')} FROM ${table} ${clause}`);
}

function readRows(statement: StatementSync, ...args: SQLOutputValue[]): Row[] {
  statement.setReadBigInts(true);
  const rows = statement.all(...args);
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (typeof value === 'bigint') {
        const n = Number(value);
        if (!Number.isSafeInteger(n)) throw new InvalidIndexValue();
        row[key] = n;
      } else if (value instanceof Uint8Array) {
        const text = Buffer.from(value).toString('utf8');
        if (!Buffer.from(text).equals(value)) throw new InvalidIndexValue();
        row[key] = text;
      }
    }
  }
  return rows;
}

function load(db: DatabaseSync): ReadonlyMap<string, FileFacts> | undefined {
  if (!validSchema(db)) return undefined;
  const files = readRows(selectRows(db, 'files'));
  const byPath = selectRows(db, 'definitions', 'WHERE path = ? ORDER BY ordinal');
  const bySource = selectRows(db, 'trace_edges', 'WHERE source_path = ? ORDER BY ordinal');
  const cache = new Map<string, FileFacts>();
  for (const { seal_sha256, ...file } of files) {
    const definitions = readRows(byPath, file.path!);
    const edges = readRows(bySource, file.path!);
    const rows = { file, definitions, edges };
    if (seal(rows) !== seal_sha256) return undefined;
    const facts = restoreVerifiedRows(rows as ReturnType<typeof records>);
    if (!facts) return undefined;
    cache.set(facts.path, facts);
  }
  return cache;
}

function restoreVerifiedRows(rows: ReturnType<typeof records>): FileFacts | undefined {
  const { file, definitions } = rows;
  try {
    const diagnostics: unknown = JSON.parse(file.diagnostics_json);
    if (!validDiagnostics(diagnostics, file.path)) return undefined;
    if ((file.tier === 1) !== (file.metadata_json !== null)) return undefined;
    let metadata: FileMetadata = {};
    if (file.metadata_json !== null) {
      const value: unknown = JSON.parse(file.metadata_json);
      if (!validMetadata(value, file.path)) return undefined;
      metadata = value;
    }
    const edges = [];
    for (const edge of rows.edges) {
      if (edge.check_cross_ref !== 0 && edge.check_cross_ref !== 1) return undefined;
      const targetId: unknown = JSON.parse(edge.target_id_json);
      if (typeof targetId !== 'string') return undefined;
      edges.push({
        sourceId: edge.source_id,
        sourceFeatureId: edge.source_feature_id,
        relation: edge.relation,
        targetId,
        expectedKind: edge.expected_kind,
        checkCrossRef: edge.check_cross_ref === 1,
        line: edge.line,
        pointer: edge.pointer,
      });
    }
    return {
      path: file.path,
      tier: file.tier,
      category: file.category,
      categoryRank: file.category_rank,
      sha256: file.sha256,
      ownerFeatureId: file.owner_feature_id,
      metadata,
      diagnostics,
      definitions: definitions.map(({ id, kind, feature_id, line, pointer }) => ({
        id, kind, featureId: feature_id, line, pointer,
      })),
      edges,
    };
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}
