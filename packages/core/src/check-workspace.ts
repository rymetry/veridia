import { createHash } from 'node:crypto';
import {
  isRevisitAtDue,
  isValidId,
  normalizeId,
  riskIdFor,
  type GateKind,
  type TailoringProfile,
} from '@veridia/schema';
import type { ArtifactReader, FileSnapshot } from './artifact-store.ts';
import type { GateDecisionValidity } from './gate-issue.ts';
import { compareCodeUnit, PROJECT_FILE, TIER1_DIRECTORIES } from './layout.ts';
import { managedPath, managedPathKey } from './managed-path.ts';
import { OperationError } from './operation-error.ts';
import {
  extractDuplicateWarning,
  extractFile,
  TIER2_CATEGORIES,
  type Diagnostic,
  type FileCategory,
  type FileCounts,
  type FileFacts,
  type FileInput,
  type FileMetadata,
  type RiskCounts,
  type WorkspaceWarning,
} from './workspace-facts.ts';

export {
  extractFile,
  type Diagnostic,
  type FileCounts,
  type FileFacts,
  type FileInput,
  type IndexedArtifactHash,
  type RevisitAtWarning,
  type RiskCounts,
  type WorkspaceWarning,
} from './workspace-facts.ts';

export type CheckOptions = {
  readonly now?: Date;
  readonly scope?: string;
};

export type CheckResult = {
  readonly scope: string | null;
  readonly checked: FileCounts;
  readonly diagnostics: readonly Diagnostic[];
  readonly warnings: readonly WorkspaceWarning[];
};

export type RecordedDecisionCounts = {
  readonly approved: number;
  readonly rejected: number;
};

export type GateStatus = {
  readonly recorded: RecordedDecisionCounts;
  readonly validity: GateDecisionValidity;
};

export type FeatureDecisionsStatus = {
  readonly gate1: GateStatus;
  readonly gate2: GateStatus;
  readonly 'gate1+2': GateStatus;
};

export type FeatureStatus = {
  readonly featureId: string;
  readonly path: string;
  readonly title: string | null;
  readonly tailoring: TailoringProfile | null;
  readonly risks: RiskCounts;
  readonly openQuestions: number;
  readonly decisions: FeatureDecisionsStatus;
};

export type ProjectFileStatus = 'valid' | 'invalid' | 'missing';

export type WorkspaceStatus = {
  readonly project: ProjectFileStatus;
  readonly diagnosticsCount: number;
  readonly unparsedFiles: number;
  readonly risks: RiskCounts;
  readonly openQuestions: number;
  readonly features: readonly FeatureStatus[];
  readonly warnings: readonly WorkspaceWarning[];
};

export type WorkspaceScan = {
  readonly files: readonly FileInput[];
  readonly walkDiagnostics: readonly Diagnostic[];
  readonly duplicateWarnings: readonly WorkspaceWarning[];
};

function lineOrder({ line }: Diagnostic): number {
  return line ?? -1;
}

function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
  return (
    compareCodeUnit(a.path, b.path) ||
    lineOrder(a) - lineOrder(b) ||
    compareCodeUnit(a.pointer, b.pointer) ||
    compareCodeUnit(a.code, b.code)
  );
}

function fileInput<T extends FileCategory>(snapshot: FileSnapshot, kind: T, categoryRank: number) {
  const { path, bytes } = snapshot;
  if (bytes === undefined) return [];
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return [{ path, ...kind, categoryRank, bytes, sha256 }];
}

export async function scanSources(reader: ArtifactReader, scope: 'all' | 'review' | 'plan') {
  const files: (FileInput & { tier: 1 })[] = [];
  const diagnostics: Diagnostic[] = [];
  const duplicateWarnings: WorkspaceWarning[] = [];

  let projectSnapshot: FileSnapshot | undefined;
  try {
    projectSnapshot = await reader.read(managedPath(PROJECT_FILE));
  } catch (error) {
    if (error instanceof OperationError && error.code === 'WORKSPACE_CONFLICT') {
      const conflictPath = error.details.path;
      if (conflictPath === PROJECT_FILE) {
        diagnostics.push({
          code: 'unexpected_file',
          path: PROJECT_FILE,
          line: null,
          pointer: '',
          message: '管理対象の形式に合わないファイルまたはエントリです',
        });
      } else if (conflictPath !== undefined && conflictPath.toLowerCase() === PROJECT_FILE) {
        // 大文字・小文字を区別しない環境でも、qa/Project.yaml のみの状態を Linux と同じ診断・終了コード1にそろえる。
        projectSnapshot = { path: managedPath(PROJECT_FILE), bytes: undefined };
      } else {
        throw error;
      }
    } else {
      throw error;
    }
  }

  if (projectSnapshot !== undefined) {
    if (projectSnapshot.bytes === undefined) {
      diagnostics.push({
        code: 'project_missing',
        path: PROJECT_FILE,
        line: null,
        pointer: '',
        message: `${PROJECT_FILE} が見つかりません`,
      });
    } else {
      files.push(...fileInput(projectSnapshot, { tier: 1, category: 'project' }, 0));
    }
  }

  for (const variant of await reader.caseVariants(managedPath(PROJECT_FILE))) {
    diagnostics.push({
      code: 'unexpected_file',
      path: variant,
      line: null,
      pointer: '',
      message: '大文字と小文字だけが違う重複ファイル名です',
    });
  }

  for (const [index, spec] of TIER1_DIRECTORIES.entries()) {
    if (scope !== 'all' && spec.category === 'defects') continue;
    if (scope === 'plan' && spec.category === 'exploratory') continue;
    const snapshot = await reader.list(spec.directory);
    for (const unexpectedPath of snapshot.unexpected) {
      diagnostics.push({
        code: 'unexpected_file',
        path: unexpectedPath,
        line: null,
        pointer: '',
        message: '管理対象の形式に合わないファイルまたはエントリです',
      });
    }

    const sortedFiles = [...snapshot.files].sort(compareCodeUnit);
    const lastByLower = new Map<string, string>();

    for (const file of sortedFiles) {
      const name = file.slice(spec.directory.length + 1);
      if (!spec.pattern.test(name)) {
        diagnostics.push({
          code: 'unexpected_file',
          path: file,
          line: null,
          pointer: '',
          message: 'このディレクトリで許可されたファイル名の規則に合いません',
        });
        continue;
      }

      const lower = managedPathKey(file);
      const previous = lastByLower.get(lower);
      lastByLower.set(lower, file);
      if (previous !== undefined) {
        diagnostics.push({
          code: 'unexpected_file',
          path: file,
          line: null,
          pointer: '',
          message: '大文字と小文字だけが違う重複ファイル名です',
        });
        if (previous !== file && spec.category === 'incompleteness') {
          const warning = extractDuplicateWarning(await reader.read(file));
          if (warning) duplicateWarnings.push(warning);
        }
        continue;
      }
      files.push(...fileInput(await reader.read(file), { tier: 1, category: spec.category }, index + 1));
    }
  }

  return { files, walkDiagnostics: diagnostics, duplicateWarnings };
}

export async function scanWorkspace(reader: ArtifactReader): Promise<WorkspaceScan> {
  const scan = await scanSources(reader, 'all');
  const files: FileInput[] = [...scan.files];
  for (const [index, category] of TIER2_CATEGORIES.entries()) {
    const snapshot = await reader.list(`qa/generated/${category}`);
    for (const file of [...snapshot.files].sort(compareCodeUnit)) {
      files.push(...fileInput(await reader.read(file), { tier: 2, category }, TIER1_DIRECTORIES.length + index + 1));
    }
  }
  return { ...scan, files };
}

type Definition = FileFacts['definitions'][number] & { readonly path: string };
type ReferenceTarget = Pick<Definition, 'kind' | 'featureId'>;

function collectDefinitions(
  docs: readonly FileFacts[],
  scope: string | null,
  included: ReadonlySet<string>,
) {
  const byLower = new Map<string, Definition>();
  const byExact = new Map<string, ReferenceTarget>();
  const riskFeatureByLower = new Map<string, string | null>();
  const scopedGroups = new Set<string>();
  if (scope !== null) scopedGroups.add(normalizeId(scope));
  const duplicates: Definition[] = [];

  for (const doc of docs) {
    for (const item of doc.definitions) {
      const definition = { ...item, path: doc.path };
      const { id, featureId } = item;
      const lower = normalizeId(id);
      if (included.has(doc.path)) scopedGroups.add(lower);
      if (byLower.has(lower)) duplicates.push(definition);
      else byLower.set(lower, definition);
      if (!byExact.has(id)) byExact.set(id, definition);
      if (item.kind === 'requirement') {
        const risk = riskIdFor(id);
        if (!byExact.has(risk)) byExact.set(risk, { kind: 'risk', featureId });
        const key = normalizeId(risk);
        if (!riskFeatureByLower.has(key)) riskFeatureByLower.set(key, featureId);
      }
    }
  }

  const diagnostics: Diagnostic[] = [];
  for (const { id, path, line, pointer } of duplicates) {
    const key = normalizeId(id);
    if (scopedGroups.has(key)) {
      diagnostics.push({
        code: 'duplicate_id',
        path,
        line,
        pointer,
        message: `識別子 ${id} は ${byLower.get(key)!.path} で既に定義されています`,
      });
    }
  }

  function targetsScope(id: string): boolean {
    const lower = normalizeId(id);
    return (
      byExact.get(id)?.featureId === scope ||
      byLower.get(lower)?.featureId === scope ||
      riskFeatureByLower.get(lower) === scope
    );
  }

  return { byExact, targetsScope, diagnostics, duplicates };
}

function judgeCrossReferences(
  doc: FileFacts,
  byExact: ReadonlyMap<string, ReferenceTarget>,
  declaredCharters: ReadonlySet<string>,
): Diagnostic[] {
  const { path, ownerFeatureId: owner } = doc;
  const diagnostics: Diagnostic[] = [];
  const resolved = new Set<string>();
  for (const edge of doc.edges) {
    if (!edge.checkCrossRef) continue;
    const { targetId, expectedKind, pointer, line } = edge;
    const target = byExact.get(targetId);
    if (target === undefined) {
      diagnostics.push({
        code: 'undefined_reference',
        path,
        line,
        pointer,
        message: `参照先 ${targetId} が定義されていません`,
      });
    } else if (target.kind !== expectedKind) {
      diagnostics.push({
        code: 'traceability_bypass',
        path,
        line,
        pointer,
        message: `参照先 ${targetId} の種類が期待される種類と一致しません`,
      });
    } else if (owner !== null && target.featureId !== null && target.featureId !== owner) {
      diagnostics.push({
        code: 'foreign_reference',
        path,
        line,
        pointer,
        message: `参照先 ${targetId} は別の機能（${target.featureId}）に属しています`,
      });
    } else {
      resolved.add(pointer);
    }
  }

  for (const { pointers, diagnostic } of doc.metadata.onResolved ?? []) {
    if (pointers.every((pointer) => resolved.has(pointer))) diagnostics.push(diagnostic);
  }

  if (doc.category === 'exploratory' && owner !== null && byExact.has(owner)) {
    for (const { id, line, pointer } of doc.definitions) {
      if (!declaredCharters.has(`${owner}\0${id}`)) {
        diagnostics.push({
          code: 'undeclared_design_model',
          path,
          line,
          pointer,
          message: `機能 ${owner} の designModes に externalCharter として宣言されていない外部チャーターです`,
        });
      }
    }
  }
  return diagnostics;
}

function inboundDiagnosticPointers(doc: FileFacts, targetsScope: (id: string) => boolean) {
  const pointers = new Set<string>();
  for (const edge of doc.edges) {
    if (!targetsScope(edge.targetId)) continue;
    // 型誤りや禁止位置の診断は参照要素の親を指すことがある。
    let pointer = '';
    for (const segment of edge.pointer.split('/').slice(1)) {
      pointer += `/${segment}`;
      pointers.add(pointer);
    }
  }
  return pointers;
}

export function reviewReferences(docs: readonly FileFacts[], scope: string) {
  const included = new Set(docs.filter(d => d.category === 'project' || d.ownerFeatureId === scope).map(d => d.path));
  // スキーマ未確定でも、機能 ID が読めれば他機能の作成途中の文書を区別できる。
  const declaredFeatureIds = new Set(docs.filter(d => d.category === 'features').map(d => d.ownerFeatureId).filter(Boolean));
  const { diagnostics, byExact, targetsScope, duplicates } = collectDefinitions(docs, scope, included);
  for (const doc of docs) {
    if (included.has(doc.path)) continue;
    const pointers = inboundDiagnosticPointers(doc, targetsScope);
    if (declaredFeatureIds.has(scope) && !declaredFeatureIds.has(doc.ownerFeatureId)) {
      pointers.add('/feature');
      pointers.add('/schemaVersion');
    }
    for (const problem of [...doc.diagnostics, ...judgeCrossReferences(doc, byExact, new Set())]) {
      if (pointers.has(problem.pointer)) diagnostics.push(problem);
    }
  }
  // スキーマ検証で決裁本体が脱落しても、読み取れた ID の衝突は履歴の判定に残す。
  const duplicateDecisionIds = duplicates.filter(d => d.kind.startsWith('decision')).map(d => d.id);
  return { diagnostics, duplicateDecisionIds };
}

export function checkScope(scope: string | undefined): string | null {
  if (scope === undefined) return null;
  if (typeof scope !== 'string' || !isValidId(scope, 'feature')) {
    throw new OperationError('USAGE', 'スコープには機能 ID を指定してください');
  }
  return scope;
}

export function clockTime(options: CheckOptions | undefined): number {
  const now = options?.now;
  const nowMs = now instanceof Date ? now.getTime() : NaN;
  if (!Number.isSafeInteger(nowMs)) {
    throw new OperationError('USAGE', '基準時刻が不正です');
  }
  return nowMs;
}

type Inspection = { readonly scope: string | null; readonly nowMs: number | undefined };

function inspect(scan: WorkspaceScan, files: readonly FileFacts[], { scope, nowMs }: Inspection) {
  const candidates = [...scan.duplicateWarnings];
  const docs: FileFacts[] = [];
  const features = new Set<string>();
  const declaredCharters = new Set<string>();
  let unidentified = scan.walkDiagnostics.some(({ path }) => path.startsWith('qa/features/'));
  for (const file of files) {
    if (file.tier !== 1) continue;
    const { metadata } = file;
    if (metadata.revisit) candidates.push(metadata.revisit);
    docs.push(file);
    if (file.category === 'features') {
      if (file.ownerFeatureId === null) unidentified = true;
      else {
        features.add(file.ownerFeatureId);
        // ID が重複して参照解決に失敗しても、各機能の宣言は有効。
        metadata.externalCharters?.forEach((id) => {
          declaredCharters.add(`${file.ownerFeatureId}\0${id}`);
        });
      }
    }
  }
  if (scope !== null && !features.has(scope) && !unidentified) {
    throw new OperationError('FEATURE_NOT_FOUND', `機能 ${scope} が見つかりません`);
  }

  const included = new Set<string>();
  const checked = {
    project: 0,
    features: 0,
    exploratory: 0,
    questions: 0,
    defects: 0,
    incompleteness: 0,
    decisions: 0,
  };
  for (const { path, ownerFeatureId: owner, category } of docs) {
    if (scope !== null && owner !== null && owner !== scope && features.has(owner)) continue;
    included.add(path);
    checked[category as keyof FileCounts]++;
  }

  const definitions = collectDefinitions(docs, scope, included);
  const diagnostics = [...scan.walkDiagnostics, ...definitions.diagnostics];
  for (const doc of docs) {
    const cross = judgeCrossReferences(doc, definitions.byExact, declaredCharters);
    const pointers = included.has(doc.path)
      ? null
      : inboundDiagnosticPointers(doc, definitions.targetsScope);
    for (const problems of [doc.diagnostics, cross]) {
      for (const problem of problems) {
        if (pointers === null || pointers.has(problem.pointer)) diagnostics.push(problem);
      }
    }
  }
  diagnostics.sort(compareDiagnostics);
  const warnings = candidates.filter((warning) =>
    nowMs !== undefined &&
    (scope === null || warning.feature === scope) &&
    isRevisitAtDue(warning.revisitAt, nowMs),
  ).sort((a, b) => compareCodeUnit(a.path, b.path));
  return { docs, result: { scope, checked, diagnostics, warnings } };
}

export function evaluateWorkspace(
  scan: WorkspaceScan,
  files: readonly FileFacts[],
  options: Inspection,
): CheckResult {
  return inspect(scan, files, options).result;
}

export async function checkWorkspace(
  reader: ArtifactReader,
  options: CheckOptions = {},
): Promise<CheckResult> {
  const scope = checkScope(options.scope);
  const nowMs = options.now === undefined ? undefined : clockTime(options);
  const scan = await scanWorkspace(reader);
  return evaluateWorkspace(scan, scan.files.map(extractFile), { scope, nowMs });
}

function gateStatus(recorded: RecordedDecisionCounts): GateStatus {
  return { recorded, validity: recorded.approved === 0 ? 'none' : 'unverified' };
}

export function summarizeWorkspace(
  scan: WorkspaceScan,
  files: readonly FileFacts[],
  nowMs: number,
): WorkspaceStatus {
  const {
    docs,
    result: { diagnostics, warnings },
  } = inspect(scan, files, { scope: null, nowMs });
  const project: ProjectFileStatus = diagnostics.some((item) => item.code === 'project_missing')
    ? 'missing'
    : diagnostics.some(({ path }) => path.toLowerCase() === PROJECT_FILE)
      ? 'invalid'
      : 'valid';
  const unparsedFiles = diagnostics.filter(
    ({ code }) =>
      code === 'unexpected_file' || code === 'yaml_syntax' || code === 'unsupported_schema_version',
  ).length;

  const risks = { High: 0, Medium: 0, Low: 0 };
  let openQuestions = 0;
  const features: FeatureStatus[] = [];
  const counts = new Map<
    string,
    {
      feature: NonNullable<FileMetadata['feature']>;
      path: string;
      openQuestions: number;
      decisions: Record<GateKind, { approved: number; rejected: number }>;
    }
  >();
  for (const { path, ownerFeatureId: owner, metadata } of docs) {
    const { feature, decision } = metadata;
    if (metadata.openQuestion) openQuestions++;
    if (owner === null) continue;
    const key = normalizeId(owner);
    if (feature) {
      if (counts.has(key)) continue;
      counts.set(key, {
        feature,
        path,
        openQuestions: 0,
        decisions: {
          gate1: { approved: 0, rejected: 0 },
          gate2: { approved: 0, rejected: 0 },
          'gate1+2': { approved: 0, rejected: 0 },
        },
      });
      risks.High += feature.risks.High;
      risks.Medium += feature.risks.Medium;
      risks.Low += feature.risks.Low;
      continue;
    }
    // 機能の重複は大小文字を無視するが、質問・決裁の参照は完全一致だけを数える。
    const count = counts.get(key);
    if (count?.feature.featureId !== owner) continue;
    if (metadata.openQuestion) count.openQuestions++;
    if (decision) count.decisions[decision.gate][decision.outcome]++;
  }
  for (const { feature, path, openQuestions, decisions } of counts.values()) {
    features.push({
      ...feature,
      path,
      openQuestions,
      decisions: {
        gate1: gateStatus(decisions.gate1),
        gate2: gateStatus(decisions.gate2),
        'gate1+2': gateStatus(decisions['gate1+2']),
      },
    });
  }
  features.sort((a, b) => compareCodeUnit(a.featureId, b.featureId));
  return {
    project,
    diagnosticsCount: diagnostics.length,
    unparsedFiles,
    risks,
    openQuestions,
    features,
    warnings,
  };
}
