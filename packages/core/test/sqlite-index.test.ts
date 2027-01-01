import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { checkWorkspace } from '../src/check-workspace.ts';
import { calculateReview, readReviewInput } from '../src/index.ts';
import { openArtifactReader } from '../src/artifact-store.ts';
import {
  checkWorkspaceWithIndex,
  queryWorkspaceStatus,
  serialize,
  syncWorkspaceIndex,
} from '../src/sqlite-index.ts';
import { emptyWorkspace, everything, put, workspaceWith } from './workspace.ts';

const now = new Date('2027-01-15T00:00:00Z');
const INDEX = '.veridia/index.sqlite';
const LOCK = '.veridia/index.lock';
const FEATURE = 'qa/features/pay.yaml';
const QUESTION = 'qa/questions/Q-1.yaml';
const PROOF = 'qa/generated/proofs/pay.proof.json';
const feature = [
  'schemaVersion: 1',
  'featureId: FEAT-Pay',
  'title: "請求\\0確定"',
  'requirements:',
  '  - id: REQ-1',
].join('\n');
const question = [
  'schemaVersion: 1',
  'id: Q-1',
  'feature: FEAT-Pay',
  'status: open',
  'requirements: [REQ-1, "REQ-2\\0a"]',
].join('\n');
const proof = Buffer.from([0, 255, 14, 25]);
const sources = { [FEATURE]: feature, [QUESTION]: question, [PROOF]: proof };
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const hashes = [
  { path: FEATURE, tier: 1, category: 'features', sha256: hash(feature) },
  { path: QUESTION, tier: 1, category: 'questions', sha256: hash(question) },
  { path: PROOF, tier: 2, category: 'proofs', sha256: hash(proof) },
];

function database<T>(root: string, action: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(root, INDEX));
  try {
    return action(db);
  } finally {
    db.close();
  }
}

function rowSeal(db: DatabaseSync, path: string, version = '4'): string {
  const row = db.prepare('SELECT * FROM files WHERE path=?').get(path)!;
  delete row.seal_sha256;
  const statement = db.prepare('SELECT * FROM definitions WHERE path=? ORDER BY ordinal');
  statement.setReadBigInts(true);
  const definitions = statement.all(path);
  const edges = db.prepare('SELECT * FROM trace_edges WHERE source_path=? ORDER BY ordinal').all(path);
  return hash(JSON.stringify([version, { file: row, definitions, edges }],
    (_, value) => typeof value === 'bigint' ? Number(value) : value));
}

async function expectOriginalFiles(root: string): Promise<void> {
  for (const [path, content] of Object.entries(sources)) {
    expect(await readFile(join(root, path))).toEqual(Buffer.from(content));
  }
}

async function expectPublished(root: string): Promise<void> {
  expect((await readdir(join(root, '.veridia'))).sort()).toEqual(['index.lock', 'index.sqlite']);
  expect((await stat(join(root, LOCK))).size).toBe(0);
  const header = await readFile(join(root, INDEX));
  expect(header.subarray(0, 16).toString()).toBe('SQLite format 3\0');
  expect(header.subarray(68, 72).toString()).toBe('VRDI');
  database(root, (db) => {
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
    expect(db.prepare('PRAGMA integrity_check(1)').get()).toEqual({ integrity_check: 'ok' });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM meta').all()).toEqual([{ key: 'EXTRACTOR_VERSION', value: '4' }]);
    const schema = db.prepare("SELECT name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name");
    expect(schema.all().map(({ name }) => name)).toEqual([
      'definitions', 'files', 'idx_definitions_feature', 'idx_definitions_id',
      'idx_definitions_normalized', 'idx_files_owner_feature', 'idx_files_rank_path',
      'idx_trace_edges_source_feature', 'idx_trace_edges_target', 'meta', 'trace_edges',
    ]);
    expect(db.prepare('SELECT path,tier,category,sha256 FROM files ORDER BY category_rank').all())
      .toEqual(hashes);
    expect(db.prepare('SELECT * FROM definitions ORDER BY path,ordinal').all()).toEqual([
      { path: FEATURE, ordinal: 0, id: 'FEAT-Pay', normalized_id: 'feat-pay', kind: 'feature',
        feature_id: 'FEAT-Pay', line: 2, pointer: '/featureId' },
      { path: FEATURE, ordinal: 1, id: 'REQ-1', normalized_id: 'req-1', kind: 'requirement',
        feature_id: 'FEAT-Pay', line: 5, pointer: '/requirements/0/id' },
      { path: QUESTION, ordinal: 0, id: 'Q-1', normalized_id: 'q-1', kind: 'question',
        feature_id: 'FEAT-Pay', line: 2, pointer: '/id' },
    ]);
    const source = { source_path: QUESTION, source_id: 'Q-1', source_feature_id: 'FEAT-Pay' };
    expect(db.prepare('SELECT * FROM trace_edges ORDER BY ordinal').all()).toEqual([
      { ...source, ordinal: 0, relation: 'feature', target_id_json: '"FEAT-Pay"',
        expected_kind: 'feature', check_cross_ref: 1, line: 3, pointer: '/feature' },
      { ...source, ordinal: 1, relation: 'requirements', target_id_json: '"REQ-1"',
        expected_kind: 'requirement', check_cross_ref: 1, line: 5, pointer: '/requirements/0' },
      { ...source, ordinal: 2, relation: 'requirements', target_id_json: '"REQ-2\\u0000a"',
        expected_kind: 'requirement', check_cross_ref: 0, line: 5, pointer: '/requirements/1' },
    ]);
    const rows = db.prepare('SELECT * FROM files ORDER BY category_rank').all();
    expect(rows.map((row) => row.owner_feature_id)).toEqual(['FEAT-Pay', 'FEAT-Pay', null]);
    expect(rows.map((row) => row.category_rank)).toEqual([1, 3, 7]);
    expect(rows[2]).toMatchObject({ metadata_json: null, diagnostics_json: '[]' });
    for (const row of rows) {
      expect(row.seal_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(row.seal_sha256).toBe(rowSeal(db, String(row.path)));
    }
  });
  await expectOriginalFiles(root);
}

test('the queue releases finished workspaces without dropping a queued successor', async () => {
  const queue = new Map<string, Promise<unknown>>();
  const start = Promise.withResolvers<void>();
  const first = serialize(queue, 'a', () => start.promise);
  const finish = Promise.withResolvers<void>();
  const second = serialize(queue, 'a', () => finish.promise);
  await expect(serialize(queue, 'b', async () => 'independent')).resolves.toBe('independent');
  expect([...queue.keys()]).toEqual(['a']);
  start.resolve();
  await first;
  expect([...queue.keys()]).toEqual(['a']);
  finish.reject(new Error('aborted'));
  await expect(second).rejects.toThrow('aborted');
  expect(queue.size).toBe(0);
  await expect(serialize(queue, 'a', async () => 1)).resolves.toBe(1);
  expect(queue.size).toBe(0);
});

test('empty roots and injected readers never need an index', async () => {
  const root = await emptyWorkspace();
  await expect(syncWorkspaceIndex(root)).resolves.toEqual([]);
  await expect(queryWorkspaceStatus(root, { now })).resolves.toMatchObject({ project: 'missing', features: [] });
  await expect(checkWorkspaceWithIndex(root, { now })).resolves.toMatchObject({
    diagnostics: [{ code: 'project_missing' }],
  });
  expect(await everything(root)).toEqual({});

  const injected = await workspaceWith(sources);
  const reader = await openArtifactReader(injected);
  await put(root, { '.veridia': '利用者のファイル' });
  await expect(syncWorkspaceIndex(root, { reader })).resolves.toEqual(hashes);
  await expect(queryWorkspaceStatus(root, { now, reader })).resolves.toMatchObject({ openQuestions: 1 });
  await expect(checkWorkspaceWithIndex(root, { now, reader, scope: 'FEAT-Pay' }))
    .resolves.toMatchObject({ checked: { features: 1, questions: 1 } });
  expect(await everything(root)).toEqual({ '.veridia': '利用者のファイル' });
  expect(await readdir(injected)).toEqual(['qa']);
});

test('cold and warm reads keep sealed file facts and recompute time-dependent warnings', async () => {
  const root = await workspaceWith(sources);
  await expect(syncWorkspaceIndex(root)).resolves.toEqual(hashes);
  await expectPublished(root);
  const path = join(root, INDEX);
  const inode = (await stat(path, { bigint: true })).ino;
  const observer = new DatabaseSync(path);
  const controller = new AbortController();
  try {
    const version = observer.prepare('PRAGMA data_version').get();
    const pending = setTimeout(3000, 'pending', { signal: controller.signal });
    await expect(Promise.race([queryWorkspaceStatus(root, { now }), pending])).resolves.toMatchObject({
      features: [{ featureId: 'FEAT-Pay', title: '請求\0確定', openQuestions: 1 }],
    });
    const reader = await openArtifactReader(root);
    const expected = await checkWorkspaceWithIndex(root, { now, reader });
    expect(expected.checked).toEqual({
      project: 0, features: 1, exploratory: 0, questions: 1, defects: 0, incompleteness: 0, decisions: 0,
    });
    await expect(checkWorkspaceWithIndex(root, { now })).resolves.toEqual(expected);
    expect(observer.prepare('PRAGMA data_version').get()).toEqual(version);
    expect((await stat(path, { bigint: true })).ino).toBe(inode);
  } finally {
    controller.abort();
    observer.close();
  }

  await put(root, { 'qa/incompleteness/INC-1.yaml': [
    'schemaVersion: 1', 'id: INC-1', 'feature: FEAT-Pay', 'status: proposed', 'revisitAt: "2027-01-15"',
  ].join('\n') });
  for (const run of [queryWorkspaceStatus, checkWorkspaceWithIndex]) {
    await expect(run(root, { now: new Date(now.getTime() - 1) })).resolves.toMatchObject({ warnings: [] });
    for (const offset of [0, 1]) {
      const result = await run(root, { now: new Date(now.getTime() + offset) });
      expect(result.warnings).toEqual([{
        code: 'revisit_at_due', id: 'INC-1', feature: 'FEAT-Pay', status: 'proposed',
        revisitAt: '2027-01-15', path: 'qa/incompleteness/INC-1.yaml', line: 5,
        pointer: '/revisitAt', message: '再評価期限に達しました',
      }]);
    }
  }
  expect((await stat(path, { bigint: true })).ino).toBe(inode);
});

test('same-size edits, additions, deletions and removal of qa are synchronized in place', async () => {
  const root = await workspaceWith(sources);
  await expect(syncWorkspaceIndex(root)).resolves.toEqual(hashes);
  const inode = (await stat(join(root, INDEX), { bigint: true })).ino;
  const next = feature.replace('REQ-1', 'REQ-2');
  const binary = Buffer.from([0, 255, 14, 26]);
  await put(root, { [FEATURE]: next, [PROOF]: binary, 'qa/generated/briefs/pay.md': 'brief',
    'qa/generated/specs/pay.md': 'spec' });
  await rm(join(root, QUESTION));
  const updated = [
    { path: FEATURE, tier: 1, category: 'features', sha256: hash(next) },
    { path: PROOF, tier: 2, category: 'proofs', sha256: hash(binary) },
    { path: 'qa/generated/briefs/pay.md', tier: 2, category: 'briefs', sha256: hash('brief') },
    { path: 'qa/generated/specs/pay.md', tier: 2, category: 'specs', sha256: hash('spec') },
  ];
  await expect(syncWorkspaceIndex(root)).resolves.toEqual(updated);
  database(root, (db) => {
    expect(db.prepare('SELECT path,tier,category,sha256 FROM files ORDER BY category_rank').all())
      .toEqual(updated);
    expect(db.prepare('SELECT id FROM definitions ORDER BY ordinal').all()).toEqual([
      { id: 'FEAT-Pay' }, { id: 'REQ-2' },
    ]);
    expect(db.prepare('SELECT * FROM trace_edges').all()).toEqual([]);
  });
  await rm(join(root, 'qa'), { recursive: true });
  await expect(syncWorkspaceIndex(root)).resolves.toEqual([]);
  expect((await stat(join(root, INDEX), { bigint: true })).ino).toBe(inode);
  database(root, (db) => {
    expect(db.prepare('SELECT * FROM files').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM definitions').all()).toEqual([]);
  });
});

test('repairs invalid UTF-8 even when decoding would match a literal replacement character', async () => {
  const root = await workspaceWith({ [FEATURE]: feature.replace('請求', '請�求') });
  const expected = await syncWorkspaceIndex(root);
  const metadata = () => database(root, (db) =>
    db.prepare('SELECT hex(metadata_json) AS bytes FROM files').get()!.bytes);
  const original = metadata();
  database(root, (db) => db.exec("UPDATE files SET metadata_json=replace(metadata_json,'�',cast(x'ff' AS TEXT))"));
  expect(metadata()).not.toBe(original);
  await expect(syncWorkspaceIndex(root)).resolves.toEqual(expected);
  expect(metadata()).toBe(original);
});

test('an unsupported SQLite write version is repaired before the next edit', async () => {
  const root = await workspaceWith({ ...sources, [PROOF]: 'old' });
  await syncWorkspaceIndex(root);
  const path = join(root, INDEX);
  const bytes = await readFile(path);
  expect(bytes[18]).toBe(2);
  bytes[18] = 3;
  await writeFile(path, bytes);

  await expect(queryWorkspaceStatus(root, { now })).resolves.toMatchObject({ openQuestions: 1 });
  const restoredVersion = (await readFile(path))[18];
  await put(root, { [PROOF]: proof });
  await expect(syncWorkspaceIndex(root)).resolves.toEqual(hashes);
  expect(restoredVersion).toBe(2);
  await expectPublished(root);
});

test('a raw NUL after the canonical index DDL triggers a rebuild', async () => {
  const root = await workspaceWith(sources);
  await syncWorkspaceIndex(root);
  const ddl = 'CREATE INDEX idx_definitions_id ON definitions(id)';
  database(root, (db) => db.exec(`DROP INDEX idx_definitions_id; ${ddl}/*suffix*/`));
  const path = join(root, INDEX);
  const bytes = await readFile(path);
  const offset = bytes.indexOf('/*suffix*/');
  expect(offset).toBeGreaterThan(0);
  bytes[offset] = 0;
  await writeFile(path, bytes);
  const inode = (await stat(path, { bigint: true })).ino;

  await expect(syncWorkspaceIndex(root)).resolves.toEqual(hashes);
  expect((await stat(path, { bigint: true })).ino).not.toBe(inode);
  database(root, (db) => {
    expect(db.prepare('SELECT name FROM sqlite_schema WHERE sql = ?').all(ddl))
      .toEqual([{ name: 'idx_definitions_id' }]);
  });
  await expectPublished(root);
});

test.each([
  'PRAGMA user_version = 0',
  "UPDATE meta SET value='0'",
  "UPDATE meta SET value=value||char(0)||'suffix'",
  "UPDATE files SET path=path||char(0)||'suffix' WHERE tier=2",
  "UPDATE definitions SET normalized_id=normalized_id||char(0)||'suffix'",
  "UPDATE trace_edges SET target_id_json=target_id_json||char(0)||'suffix'",
  'DELETE FROM meta',
  "INSERT INTO meta VALUES ('unexpected','1')",
  'DROP INDEX idx_definitions_normalized',
  'CREATE TRIGGER unexpected BEFORE DELETE ON files BEGIN SELECT 1; END',
  `CREATE TABLE extra(n INTEGER CHECK(abs(n)));
   PRAGMA ignore_check_constraints = ON;
   INSERT INTO extra VALUES (-9223372036854775808)`,
  'CREATE TABLE extra(x REFERENCES extra(x))',
  'PRAGMA foreign_keys = OFF; DELETE FROM files WHERE tier=1',
  'DELETE FROM trace_edges WHERE ordinal=1',
  'DELETE FROM definitions',
  'UPDATE definitions SET line=9223372036854775807',
  'UPDATE trace_edges SET ordinal=-9223372036854775808 WHERE ordinal=1',
  'UPDATE files SET category_rank=9007199254740992',
  "UPDATE files SET diagnostics_json='[]' WHERE tier=1",
  "UPDATE files SET metadata_json='{'",
  "UPDATE trace_edges SET target_id_json='null'",
  "UPDATE definitions SET normalized_id='changed'",
  "UPDATE files SET seal_sha256='broken' WHERE tier=2",
])('a noncanonical index is atomically rebuilt after %s', async (sql) => {
  const root = await workspaceWith(sources);
  await expect(syncWorkspaceIndex(root)).resolves.toEqual(hashes);
  const path = join(root, INDEX);
  database(root, (db) => db.exec(sql));
  const inode = (await stat(path, { bigint: true })).ino;
  await expect(syncWorkspaceIndex(root)).resolves.toEqual(hashes);
  expect((await stat(path, { bigint: true })).ino).not.toBe(inode);
  await expectPublished(root);
});

test.each([
  'UPDATE files SET tier=2',
  'UPDATE files SET tier=2, metadata_json=NULL',
  "UPDATE files SET category='features'",
  'UPDATE files SET category_rank=1',
  "UPDATE files SET diagnostics_json='['",
  "UPDATE trace_edges SET target_id_json='null'",
  "UPDATE trace_edges SET target_id_json='{'",
  'UPDATE trace_edges SET check_cross_ref=-1',
  'UPDATE trace_edges SET check_cross_ref=2',
  'UPDATE definitions SET line=9007199254740993',
])('a matching seal does not make wrong file attributes or invalid records usable (%s)', async (sql) => {
  const root = await workspaceWith(sources);
  await expect(syncWorkspaceIndex(root)).resolves.toEqual(hashes);
  database(root, (db) => {
    const key = sql.startsWith('UPDATE trace_edges') ? 'source_path' : 'path';
    db.prepare(`${sql} WHERE ${key}=?`).run(QUESTION);
    db.prepare('UPDATE files SET seal_sha256=? WHERE path=?').run(rowSeal(db, QUESTION), QUESTION);
  });
  const path = join(root, INDEX);
  const inode = (await stat(path, { bigint: true })).ino;
  await expect(syncWorkspaceIndex(root)).resolves.toEqual(hashes);
  if (sql.startsWith('UPDATE definitions')) expect((await stat(path, { bigint: true })).ino).not.toBe(inode);
  await expectPublished(root);
});

test('disabled envelope checks retain their edges without storing unreachable diagnostics', async () => {
  const root = await workspaceWith({
    [FEATURE]: [
      'schemaVersion: 1', 'featureId: FEAT-Pay', 'designModes:',
      '  - mode: exploratory-sbtm', '    externalCharter: SES-a',
      '    requirements: [REQ-1]', '    risks: [RISK-REQ-2]',
      '  - mode: structured-model', '    requirements: [REQ-1]', '    risks: [RISK-REQ-2]',
    ].join('\n'),
  });
  await syncWorkspaceIndex(root);
  database(root, (db) => {
    expect(db.prepare('SELECT pointer, check_cross_ref FROM trace_edges ORDER BY ordinal').all()).toEqual([
      { pointer: '/designModes/0/externalCharter', check_cross_ref: 1 },
      { pointer: '/designModes/0/requirements/0', check_cross_ref: 0 },
      { pointer: '/designModes/0/risks/0', check_cross_ref: 0 },
      { pointer: '/designModes/1/requirements/0', check_cross_ref: 1 },
      { pointer: '/designModes/1/risks/0', check_cross_ref: 1 },
    ]);
    const row = db.prepare('SELECT metadata_json FROM files WHERE path=?').get(FEATURE);
    const metadata = JSON.parse(String(row?.metadata_json));
    expect(metadata.onResolved.map((item: { pointers: string[] }) => item.pointers)).toEqual([
      ['/designModes/0/externalCharter'],
      ['/designModes/1/requirements/0', '/designModes/1/risks/0'],
    ]);
  });
});

test('reuses all metadata on a warm read, including resolved references and combined decisions', async () => {
  const root = await workspaceWith({
    'qa/project.yaml': Buffer.from([0xff]),
    [FEATURE]: [
      'schemaVersion: 1', 'featureId: FEAT-Pay', 'tailoring: exploratory-first',
      'designModes:', '  - mode: exploratory-sbtm', '    externalCharter: SES-a',
    ].join('\n'),
    'qa/exploratory/a.md': '---\nschemaVersion: 1\nid: SES-a\nfeature: FEAT-Pay\n---\n',
    'qa/decisions/GATE12-a.yaml': [
      'schemaVersion: 1', 'id: GATE12-a', 'feature: FEAT-Pay', 'gate: gate1+2', 'outcome: rejected',
    ].join('\n'),
    'qa/incompleteness/INC-a.yaml': [
      'schemaVersion: 1', 'id: INC-a', 'feature: FEAT-Pay', 'status: approved', 'revisitAt: "2027-01-15"',
    ].join('\n'),
  });
  const reader = await openArtifactReader(root);
  const direct = await checkWorkspace(reader, { now });
  expect(direct.diagnostics.filter(({ path }) => path === 'qa/project.yaml')).toEqual([{
    code: 'yaml_syntax', path: 'qa/project.yaml', line: null, pointer: '',
    message: 'UTF-8 として解釈できないバイト列が含まれています',
  }]);
  expect(direct.diagnostics.map(({ code }) => code)).toContain('design_mode_unimplemented');
  expect(direct.warnings.map(({ status }) => status)).toEqual(['approved']);
  await syncWorkspaceIndex(root);
  const index = join(root, INDEX);
  const before = (await stat(index, { bigint: true })).ino;
  await expect(checkWorkspaceWithIndex(root, { now })).resolves.toEqual(direct);
  const status = await queryWorkspaceStatus(root, { now });
  expect(status.features[0]?.decisions['gate1+2'].recorded).toEqual({ approved: 0, rejected: 1 });
  expect((await stat(index, { bigint: true })).ino).toBe(before);
});

const diagnostic = { path: FEATURE, code: 'invalid_value', pointer: '', line: 1, message: 'invalid' };
const riskCounts = { High: 0, Medium: 0, Low: 0 };
const metadataFeature = { featureId: 'FEAT-Pay', title: null, tailoring: null, risks: riskCounts };
const warning = {
  path: FEATURE, code: 'revisit_at_due', pointer: '/revisitAt', line: 2, message: 'due',
  feature: 'FEAT-Pay', id: 'INC-a', status: 'approved', revisitAt: '2027-01-15',
};

test.each([
  [PROOF, 'metadata_json', '{}'],
  [PROOF, 'metadata_json', 'null'],
  [FEATURE, 'metadata_json', null],
  [FEATURE, 'metadata_json', '{'],
  ...[
    null, [], 'text', { openQuestion: 1 }, { externalCharters: {} },
    { openQuestion: true, extra: 1 },
    { feature: { ...metadataFeature, extra: 1 } },
    { feature: { ...metadataFeature, risks: { ...riskCounts, extra: 1 } } },
    { decision: { gate: 'gate1', outcome: 'approved', extra: 1 } },
    { revisit: { ...warning, extra: 1 } },
    { onResolved: [{ pointers: [], diagnostic }] },
    { onResolved: [{ pointers: ['/a'], diagnostic, extra: 1 }] },
    { onResolved: [{ pointers: ['/a'], diagnostic: { ...diagnostic, extra: 1 } }] },
    { externalCharters: [null] }, { externalCharters: ['SES-ok', 'invalid'] },
    { onResolved: {} }, { onResolved: [{ pointers: ['/a'], diagnostic }, null] },
    { onResolved: [{ pointers: 0, diagnostic }] },
    { onResolved: [{ pointers: ['/a', null], diagnostic }] }, { onResolved: [{ pointers: [], diagnostic: {} }] },
    { decision: null }, { decision: { gate: 'gate3', outcome: 'approved' } },
    { decision: { gate: 'gate1', outcome: 'unknown' } },
    { feature: null }, { feature: {} },
    ...[{ featureId: 'invalid' }, { featureId: 1 }, { title: 1 }, { title: ' ' },
      { tailoring: 'unknown' }, { risks: null }, { risks: { ...riskCounts, High: -1 } },
      { risks: { ...riskCounts, Medium: 0.5 } }, { risks: { ...riskCounts, Low: '1' } },
    ].map((patch) => ({ feature: { ...metadataFeature, ...patch } })),
    { revisit: null },
    ...[{ code: '' }, { status: 'closed' }, { feature: 'invalid' }, { id: 'invalid' },
      { feature: 1 }, { id: 1 }, { revisitAt: 0 }, { revisitAt: 'never' }, { pointer: '' },
      { line: null }, { path: QUESTION }, { message: null },
    ].map((patch) => ({ revisit: { ...warning, ...patch } })),
  ].map((value) => [FEATURE, 'metadata_json', JSON.stringify(value)] as const),
  ...[{}, null, [null], ...[{ path: QUESTION }, { code: 'unknown' }, { line: 0 }, { line: 1.5 },
    { pointer: 1 }, { message: 1 }, { extra: 1 },
  ].map((patch) => [{ ...diagnostic, ...patch }])].map(
    (value) => [FEATURE, 'diagnostics_json', JSON.stringify(value)] as const,
  ),
] as const)('rebuilds sealed but malformed JSON in %s %s (%j)', async (path, column, value) => {
  const root = await workspaceWith(sources);
  const reader = await openArtifactReader(root);
  const status = await queryWorkspaceStatus(root, { now, reader });
  await syncWorkspaceIndex(root);
  database(root, (db) => {
    db.prepare(`UPDATE files SET ${column}=? WHERE path=?`).run(value, path);
    db.prepare('UPDATE files SET seal_sha256=? WHERE path=?').run(rowSeal(db, path), path);
  });
  const index = join(root, INDEX);
  const before = (await stat(index, { bigint: true })).ino;
  await expect(queryWorkspaceStatus(root, { now })).resolves.toEqual(status);
  expect((await stat(index, { bigint: true })).ino).not.toBe(before);
  await expect(checkWorkspaceWithIndex(root, { now })).resolves.toEqual(await checkWorkspace(reader, { now }));
});

test('recovers the original inline charter diagnostic from a sealed first-version index', async () => {
  const source = [
    'schemaVersion: 1', 'featureId: FEAT-Pay', 'title: ok', 'designModes:',
    '  - mode: exploratory-sbtm', '    id: SES-inline',
  ].join('\n');
  const root = await workspaceWith({ [FEATURE]: source });
  const reader = await openArtifactReader(root);
  const direct = await checkWorkspace(reader, { now });
  const message = 'exploratory-sbtm（SES-inline）に対応するチャーター本体がありません';
  expect(direct.diagnostics.map((item) => item.message)).toContain(message);
  await syncWorkspaceIndex(root);
  database(root, (db) => {
    db.exec("UPDATE meta SET value='1' WHERE key='EXTRACTOR_VERSION'");
    const oldMessage = 'exploratory-sbtm（SES-inline） に対応するチャーター本体がありません';
    db.prepare('UPDATE files SET diagnostics_json=replace(diagnostics_json,?,?)').run(message, oldMessage);
    db.prepare('UPDATE files SET seal_sha256=?').run(rowSeal(db, FEATURE, '1'));
  });
  const index = join(root, INDEX);
  const old = (await stat(index, { bigint: true })).ino;
  await expect(checkWorkspaceWithIndex(root, { now })).resolves.toEqual(direct);
  const rebuilt = (await stat(index, { bigint: true })).ino;
  expect(rebuilt).not.toBe(old);
  database(root, (db) => {
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
    expect(db.prepare('SELECT * FROM meta').all()).toEqual([{ key: 'EXTRACTOR_VERSION', value: '4' }]);
    expect(db.prepare('SELECT seal_sha256 FROM files').get()).toEqual({ seal_sha256: rowSeal(db, FEATURE) });
  });
  await expect(checkWorkspaceWithIndex(root, { now })).resolves.toEqual(direct);
  expect((await stat(index, { bigint: true })).ino).toBe(rebuilt);
  expect(await readFile(join(root, FEATURE), 'utf8')).toBe(source);
});

const omittedLevelFiles = {
  'qa/project.yaml': [
    'schemaVersion: 1',
    'valueProfile:',
    '  impact: { 1: 軽微, 2: 小, 3: 中, 4: 大, 5: 致命的 }',
    'allowedEnvironments: []', 'commonAssumptions: []', 'exitCriteria: []',
  ].join('\n'),
  [FEATURE]: [
    'schemaVersion: 1', 'featureId: FEAT-Pay', 'title: 請求処理',
    'watchPaths: [src/pay/**]', 'tailoring: light-brief', 'requirements:',
    '  - id: REQ-1', '    summary: 二重請求を防ぐ', '    risk: { impact: 5, probability: 1 }',
    '  - id: REQ-2', '    summary: 誤請求を防ぐ', '    risk:',
    '      impact: 5', '      probability: 1',
  ].join('\n'),
};
const legacyRiskFiles = {
  ...omittedLevelFiles,
  [FEATURE]: `${omittedLevelFiles[FEATURE]}\n      level: Low`,
};

test('review leaves a sealed v3 index untouched and check re-extracts model numbers', async () => {
  const source = [
    omittedLevelFiles[FEATURE],
    'structuredModel: { threshold: 0.5 }',
  ].join('\n');
  const files = { ...omittedLevelFiles, [FEATURE]: source };
  const root = await workspaceWith(files);
  const reader = await openArtifactReader(root);
  const expected = await checkWorkspace(reader, { now });
  const pointer = '/structuredModel/threshold';
  const numeric = expected.diagnostics.filter(d => d.pointer === pointer);
  expect(numeric).toMatchObject([{ code: 'invalid_value', pointer }]);
  await syncWorkspaceIndex(root);
  database(root, db => {
    db.exec("UPDATE meta SET value='3' WHERE key='EXTRACTOR_VERSION'");
    const row = db.prepare('SELECT diagnostics_json FROM files WHERE path=?').get(FEATURE)!;
    const legacy = JSON.parse(String(row.diagnostics_json)).filter((d: { pointer: string }) => d.pointer !== pointer);
    db.prepare('UPDATE files SET diagnostics_json=? WHERE path=?').run(JSON.stringify(legacy), FEATURE);
    for (const path of Object.keys(files)) {
      db.prepare('UPDATE files SET seal_sha256=? WHERE path=?').run(rowSeal(db, path, '3'), path);
    }
  });
  // everything は UTF-8 として読むため、SQLite の一部のバイト差を区別できない。
  const observe = async () => [await everything(root), await readFile(join(root, INDEX))];
  const before = await observe();
  const input = await readReviewInput(reader, { cwd: root, env: {}, featureId: 'FEAT-Pay', gate: 'gate2' });
  expect(calculateReview(input, now.getTime()).diagnostics).toStrictEqual(numeric);
  expect(await observe()).toStrictEqual(before);
  await expect(checkWorkspaceWithIndex(root, { now })).resolves.toStrictEqual(expected);
  database(root, db => {
    expect(db.prepare('SELECT * FROM meta').all()).toEqual([{ key: 'EXTRACTOR_VERSION', value: '4' }]);
    expect(db.prepare('SELECT seal_sha256 FROM files WHERE path=?').get(FEATURE))
      .toEqual({ seal_sha256: rowSeal(db, FEATURE) });
  });
  expect(await readFile(join(root, FEATURE), 'utf8')).toBe(source);
});

test('reports the legacy Low declaration without editing it and accepts a user correction', async () => {
  const root = await workspaceWith(legacyRiskFiles);
  const source = legacyRiskFiles[FEATURE];
  const risks = { High: 0, Medium: 2, Low: 0 };
  const check = await checkWorkspaceWithIndex(root, { now });
  expect(check.diagnostics).toEqual([{
    code: 'risk_level_below_computed', path: FEATURE, line: 15, pointer: '/requirements/1/risk/level',
    message: 'risk.level（Low）は算出値（Medium）より低くできません。level を省略するか、Medium または High に変更してください。High では light-brief を選べません',
  }]);
  await expect(queryWorkspaceStatus(root, { now })).resolves.toMatchObject({
    diagnosticsCount: 1, risks, features: [{ featureId: 'FEAT-Pay', risks }],
  });
  expect(await readFile(join(root, FEATURE), 'utf8')).toBe(source);

  const corrected = source.replace('level: Low', 'level: Medium');
  await put(root, { [FEATURE]: corrected });
  await expect(checkWorkspaceWithIndex(root, { now })).resolves.toMatchObject({ diagnostics: [] });
  await expect(queryWorkspaceStatus(root, { now })).resolves.toMatchObject({
    diagnosticsCount: 0, risks, features: [{ featureId: 'FEAT-Pay', risks }],
  });
  expect(await readFile(join(root, FEATURE), 'utf8')).toBe(corrected);
});

test.each([
  { first: 'status', files: legacyRiskFiles, diagnostics: 1 },
  { first: 'check', files: legacyRiskFiles, diagnostics: 1 },
  { first: 'status', files: omittedLevelFiles, diagnostics: 0 },
  { first: 'check', files: omittedLevelFiles, diagnostics: 0 },
] as const)('$first rebuilds sealed v2 Low counts for 5 x 1 (diagnostics = $diagnostics)', async ({
  first, files, diagnostics,
}) => {
  const root = await workspaceWith(files);
  const freshCheck = await checkWorkspaceWithIndex(root, { now });
  const freshStatus = await queryWorkspaceStatus(root, { now });
  expect(freshCheck.diagnostics).toHaveLength(diagnostics);
  expect(freshStatus.risks).toEqual({ High: 0, Medium: 2, Low: 0 });
  database(root, (db) => {
    db.exec("UPDATE meta SET value='2' WHERE key='EXTRACTOR_VERSION'");
    const row = db.prepare('SELECT metadata_json FROM files WHERE path=?').get(FEATURE);
    const metadata = JSON.parse(String(row?.metadata_json));
    metadata.feature.risks = { High: 0, Medium: 0, Low: 2 };
    db.prepare("UPDATE files SET metadata_json=?, diagnostics_json='[]' WHERE path=?")
      .run(JSON.stringify(metadata), FEATURE);
    for (const path of Object.keys(files)) {
      db.prepare('UPDATE files SET seal_sha256=? WHERE path=?').run(rowSeal(db, path, '2'), path);
    }
  });
  const index = join(root, INDEX);
  const old = (await stat(index, { bigint: true })).ino;
  if (first === 'status') {
    await expect(queryWorkspaceStatus(root, { now })).resolves.toEqual(freshStatus);
  } else {
    await expect(checkWorkspaceWithIndex(root, { now })).resolves.toEqual(freshCheck);
  }
  const rebuilt = (await stat(index, { bigint: true })).ino;
  expect(rebuilt).not.toBe(old);
  database(root, (db) => {
    expect(db.prepare('SELECT * FROM meta').all()).toEqual([{ key: 'EXTRACTOR_VERSION', value: '4' }]);
    for (const path of Object.keys(files)) {
      expect(db.prepare('SELECT seal_sha256 FROM files WHERE path=?').get(path))
        .toEqual({ seal_sha256: rowSeal(db, path) });
    }
  });
  await expect(checkWorkspaceWithIndex(root, { now })).resolves.toEqual(freshCheck);
  await expect(queryWorkspaceStatus(root, { now })).resolves.toEqual(freshStatus);
  expect((await stat(index, { bigint: true })).ino).toBe(rebuilt);
  for (const [path, content] of Object.entries(files)) {
    expect(await readFile(join(root, path), 'utf8')).toBe(content);
  }
});

test('cache deletion and physical damage recover the same results in parallel', async () => {
  const root = await workspaceWith(sources);
  const reader = await openArtifactReader(root);
  const expected = await checkWorkspaceWithIndex(root, { reader, now });
  const status = await queryWorkspaceStatus(root, { reader, now });
  await expect(checkWorkspaceWithIndex(root, { now })).resolves.toEqual(expected);
  const path = join(root, INDEX);
  const broken = await readFile(path);
  const unsupported = Buffer.from(broken);
  unsupported.writeUInt32BE(5, 44);
  broken.fill(0xff, 100, 110);
  await rm(join(root, '.veridia'), { recursive: true });
  const header = Buffer.alloc(99);
  header.write('SQLite format 3\0');
  for (const bytes of [undefined, Buffer.alloc(0), header, Buffer.alloc(100, 0xff), broken, unsupported]) {
    if (bytes) await writeFile(path, bytes);
    const faultHooks = { busyTimeoutMs: 25 };
    await expect(Promise.all([
      checkWorkspaceWithIndex(root, { now, faultHooks }),
      queryWorkspaceStatus(root, { now, faultHooks }),
      syncWorkspaceIndex(root, { faultHooks }),
    ])).resolves.toEqual([expected, status, hashes]);
    await expectPublished(root);
  }
});

test('a pre-commit failure never publishes partial rows and a later run reads the replacement', async () => {
  const root = await workspaceWith(sources);
  const failure = new Error('before commit');
  const faultHooks = { onBeforeCommit() { throw failure; } };
  await expect(syncWorkspaceIndex(root, { faultHooks })).rejects.toMatchObject({
    code: 'WRITE_FAILED', cause: failure,
  });
  expect(await readdir(join(root, '.veridia'))).toEqual(['index.lock']);
  await expectOriginalFiles(root);
  await expect(syncWorkspaceIndex(root)).resolves.toEqual(hashes);
  const path = join(root, INDEX);
  const old = await readFile(path);
  await put(root, { 'qa/questions/.new': question.replace('open', 'closed') });
  await rename(join(root, 'qa/questions/.new'), join(root, QUESTION));
  await expect(queryWorkspaceStatus(root, { now, faultHooks })).rejects.toMatchObject({
    code: 'WRITE_FAILED', cause: failure,
  });
  expect(await readFile(path)).toEqual(old);
  database(root, (db) => {
    expect(db.prepare('SELECT sha256 FROM files WHERE path=?').get(QUESTION))
      .toEqual({ sha256: hash(question) });
  });
  const reader = await openArtifactReader(root);
  const status = await queryWorkspaceStatus(root, { now, reader });
  const expected = await checkWorkspace(reader, { now });
  expect(status.openQuestions).toBe(0);
  expect(expected.checked.questions).toBe(1);
  await expect(queryWorkspaceStatus(root, { now })).resolves.toEqual(status);
  await expect(checkWorkspaceWithIndex(root, { now })).resolves.toEqual(expected);
  expect(await readFile(join(root, QUESTION), 'utf8')).toBe(question.replace('open', 'closed'));
  expect(await readFile(join(root, PROOF))).toEqual(proof);
  await rename(path, join(root, 'old'));
  await expect(checkWorkspaceWithIndex(root, { now })).resolves.toEqual(expected);
  await rm(path);
  await rename(join(root, '.veridia'), join(root, 'retired'));
  await rm(root, { recursive: true });
});

test.each([LOCK, INDEX])('a writer on %s blocks check and status until it releases the lock', async (path) => {
  const root = await workspaceWith(sources);
  await expect(syncWorkspaceIndex(root)).resolves.toEqual(hashes);
  const holder = new DatabaseSync(join(root, path));
  try {
    if (path === LOCK) holder.exec('PRAGMA journal_mode = MEMORY');
    holder.exec('BEGIN EXCLUSIVE');
    const faultHooks = { busyTimeoutMs: 15 };
    for (const run of [checkWorkspaceWithIndex, queryWorkspaceStatus]) {
      await expect(run(root, { now, faultHooks })).rejects.toMatchObject({
        name: 'OperationError', code: 'SQLITE_LOCK_CONFLICT', cause: expect.any(Error),
        message: 'インデックスのロックを取得できませんでした。ほかの処理の終了後に再実行してください。',
      });
    }
    holder.exec('ROLLBACK');
  } finally {
    holder.close();
  }
  await expect(syncWorkspaceIndex(root)).resolves.toEqual(hashes);
  await expectPublished(root);
  await rm(root, { recursive: true });
});

test('a newly initialized empty qa directory publishes an empty index', async () => {
  const root = await emptyWorkspace();
  await mkdir(join(root, 'qa'));
  await expect(syncWorkspaceIndex(root)).resolves.toEqual([]);
  expect(database(root, (db) => db.prepare('SELECT * FROM files').all())).toEqual([]);
});

test.each([-1, 0.5, 2147483648])('invalid busy timeout %s is rejected before opening a lock', async (busyTimeoutMs) => {
  const root = await workspaceWith(sources);
  const before = await everything(root);
  await expect(syncWorkspaceIndex(root, { faultHooks: { busyTimeoutMs } }))
    .rejects.toMatchObject({ code: 'USAGE', message: 'ロック待機時間が範囲外です。' });
  expect(await everything(root)).toEqual(before);
});

test.each([undefined, null, 0, '2027-01-15', new Date(NaN), { getTime: (): number => 0 }])(
  'rejects invalid indexed clocks before touching the workspace (%s)',
  async (value) => {
    const root = await workspaceWith(sources);
    const before = await everything(root);
    const options = { now: value as Date };
    const invalid = { code: 'USAGE', message: '基準時刻が不正です' };
    for (const run of [checkWorkspaceWithIndex, queryWorkspaceStatus]) {
      await expect(run(root, options)).rejects.toMatchObject(invalid);
      expect(await everything(root)).toEqual(before);
    }
    const reader = await openArtifactReader(root);
    if (value !== undefined) await expect(checkWorkspace(reader, options)).rejects.toMatchObject(invalid);
  },
);

test('missing options on indexed queries fail before opening the workspace', async () => {
  const root = await workspaceWith(sources);
  for (const run of [checkWorkspaceWithIndex, queryWorkspaceStatus]) {
    await expect(Reflect.apply(run, undefined, [root])).rejects.toMatchObject({ code: 'USAGE' });
  }
  expect(await readdir(root)).toEqual(['qa']);
});

test('invalid scopes and timeouts win over workspace and reader errors', async () => {
  const root = await workspaceWith(sources);
  const before = await everything(root);
  for (const scope of ['BAD', null, 0]) {
    await expect(checkWorkspaceWithIndex(root, { now, scope: scope as string }))
      .rejects.toMatchObject({ code: 'USAGE', message: 'スコープには機能 ID を指定してください' });
    expect(await everything(root)).toEqual(before);
  }
  const reader = await openArtifactReader(root);
  await rm(root, { recursive: true });
  const faultHooks = { busyTimeoutMs: -1 };
  for (const run of [checkWorkspaceWithIndex, queryWorkspaceStatus, syncWorkspaceIndex]) {
    await expect(run(root, { now, reader, faultHooks })).rejects.toMatchObject({ code: 'USAGE' });
    await expect(run(root, { now, faultHooks })).rejects.toMatchObject({ code: 'USAGE' });
  }
  await expect(checkWorkspace(reader, { scope: 'BAD' })).rejects.toMatchObject({ code: 'USAGE' });
});

test('captures the clock and scope before the first asynchronous read', async () => {
  const root = await workspaceWith({ ...sources, 'qa/incompleteness/INC-1.yaml': [
    'schemaVersion: 1', 'id: INC-1', 'feature: FEAT-Pay', 'status: proposed', 'revisitAt: "2027-01-15"',
  ].join('\n') });
  const reader = await openArtifactReader(root);
  const options = { now: new Date(now), scope: 'FEAT-Pay' };
  const direct = checkWorkspace(reader, options);
  const check = checkWorkspaceWithIndex(root, options);
  const status = queryWorkspaceStatus(root, { now: options.now });
  options.now.setTime(0);
  options.scope = 'FEAT-other';
  const [first, second, third] = await Promise.all([direct, check, status]);
  expect(first.scope).toBe('FEAT-Pay');
  expect(first.warnings.map(({ id }) => id)).toEqual(['INC-1']);
  expect(second).toEqual(first);
  expect(third.warnings).toEqual(first.warnings);
});
