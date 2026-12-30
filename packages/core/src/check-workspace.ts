import {
  checkTailoringConstraints,
  classifyId,
  DESIGN_MODES,
  isValidId,
  joinPointer,
  normalizeId,
  parseDecision,
  parseDefect,
  parseDesign,
  parseExternalCharter,
  parseIncompleteness,
  parsePlan,
  parseProject,
  parseQuestion,
  riskIdFor,
  SCHEMA_VERSION,
  TAILORING_PROFILES,
  type DesignMode,
  type DiagnosticCode,
  type IdKind,
  type Parsed,
  type SchemaProblem,
} from '@veridia/schema';
import type { ArtifactReader, FileSnapshot } from './artifact-store.ts';
import { PROJECT_FILE, type ArtifactDirectory } from './layout.ts';
import { managedPath } from './managed-path.ts';
import { OperationError } from './operation-error.ts';
import { parseFrontmatterBytes, parseYamlBytes } from './yaml-parser.ts';

export type FileCounts = {
  readonly project: number;
  readonly features: number;
  readonly exploratory: number;
  readonly questions: number;
  readonly defects: number;
  readonly incompleteness: number;
  readonly decisions: number;
};

export type Diagnostic = {
  readonly code: DiagnosticCode;
  readonly path: string;
  readonly line: number | null;
  readonly pointer: string;
  readonly message: string;
};

export type CheckResult = {
  readonly checked: FileCounts;
  readonly diagnostics: readonly Diagnostic[];
};

type DirectoryCategory = Exclude<keyof FileCounts, 'project'>;

type DirectorySpec = {
  readonly category: DirectoryCategory;
  readonly directory: ArtifactDirectory;
  readonly pattern: RegExp;
  readonly format: 'yaml' | 'frontmatter';
};

type ParsedDocument = {
  readonly path: string;
  readonly raw: Readonly<Record<string, unknown>>;
  readonly lines: ReadonlyMap<string, number>;
};

type LoadedWorkspace = {
  project: ParsedDocument | undefined;
  readonly features: ParsedDocument[];
  readonly exploratory: ParsedDocument[];
  readonly questions: ParsedDocument[];
  readonly incompleteness: ParsedDocument[];
  readonly decisions: ParsedDocument[];
  readonly defects: ParsedDocument[];
};

type DefinitionKind =
  | 'exitCriterion'
  | 'feature'
  | 'requirement'
  | 'risk'
  | 'model'
  | 'inlineSession'
  | 'externalSession'
  | 'defeater'
  | 'question'
  | 'incompleteness'
  | 'decisionGate1'
  | 'decisionOther'
  | 'defect';

type Definition = {
  readonly id: string;
  readonly kind: DefinitionKind;
  readonly featureId: string | undefined;
  readonly path: string;
  readonly line: number;
  readonly pointer: string;
};

type DefinitionIndex = {
  readonly byLower: Map<string, Definition>;
  readonly byExact: Map<string, Definition>;
};

const TIER1_DIRECTORIES: readonly DirectorySpec[] = [
  { category: 'features', directory: 'qa/features', pattern: /\.yaml$/, format: 'yaml' },
  {
    category: 'exploratory',
    directory: 'qa/exploratory',
    pattern: /\.md$/,
    format: 'frontmatter',
  },
  { category: 'questions', directory: 'qa/questions', pattern: /^Q-.*\.yaml$/, format: 'yaml' },
  { category: 'defects', directory: 'qa/defects', pattern: /^BUG-.*\.yaml$/, format: 'yaml' },
  {
    category: 'incompleteness',
    directory: 'qa/incompleteness',
    pattern: /^INC-.*\.yaml$/,
    format: 'yaml',
  },
  { category: 'decisions', directory: 'qa/decisions', pattern: /^GATE.*\.yaml$/, format: 'yaml' },
];

const SINGLE_PARSERS: Readonly<
  Record<Exclude<DirectoryCategory, 'features'>, (raw: unknown) => Parsed<unknown>>
> = {
  exploratory: parseExternalCharter,
  questions: parseQuestion,
  defects: parseDefect,
  incompleteness: parseIncompleteness,
  decisions: parseDecision,
};

const DESIGN_MODE_SET: ReadonlySet<unknown> = new Set<string>(DESIGN_MODES);

const PROJECT_YAML_OPTIONS = {
  strictInteger: (pointer: string) => pointer === '/schemaVersion',
} as const;

const STRICT_INTEGER_YAML_OPTIONS = {
  strictInteger: () => true,
} as const;

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDesignMode(value: unknown): value is DesignMode {
  return DESIGN_MODE_SET.has(value);
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
  return (
    compareCodeUnit(a.path, b.path) ||
    (a.line ?? -1) - (b.line ?? -1) ||
    compareCodeUnit(a.pointer, b.pointer) ||
    compareCodeUnit(a.code, b.code)
  );
}

function resolveLine(lines: ReadonlyMap<string, number>, pointer: string): number {
  const segments = pointer.split('/');
  for (const offset of segments.keys()) {
    const line = lines.get(segments.slice(0, segments.length - offset).join('/'));
    if (line !== undefined) return line;
  }
  return 1;
}

function pushSchemaProblem(
  diagnostics: Diagnostic[],
  path: string,
  lines: ReadonlyMap<string, number>,
  problem: SchemaProblem,
): void {
  diagnostics.push({
    code: problem.code,
    path,
    line: resolveLine(lines, problem.pointer),
    pointer: problem.pointer,
    message: problem.message,
  });
}

function pushDiagnostic(
  diagnostics: Diagnostic[],
  code: DiagnosticCode,
  doc: ParsedDocument,
  pointer: string,
  message: string,
): void {
  diagnostics.push({
    code,
    path: doc.path,
    line: resolveLine(doc.lines, pointer),
    pointer,
    message,
  });
}

function ownerFeatureIdOf(raw: Readonly<Record<string, unknown>>): string | undefined {
  return typeof raw.feature === 'string' && isValidId(raw.feature, 'feature')
    ? raw.feature
    : undefined;
}

function isVersionedRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return isPlainRecord(value) && value.schemaVersion === SCHEMA_VERSION;
}

async function readAndValidateFiles(
  reader: ArtifactReader,
  diagnostics: Diagnostic[],
): Promise<{ readonly checked: FileCounts; readonly loaded: LoadedWorkspace }> {
  const counts: Record<keyof FileCounts, number> = {
    project: 0,
    features: 0,
    exploratory: 0,
    questions: 0,
    defects: 0,
    incompleteness: 0,
    decisions: 0,
  };
  const loaded: LoadedWorkspace = {
    project: undefined,
    features: [],
    exploratory: [],
    questions: [],
    incompleteness: [],
    decisions: [],
    defects: [],
  };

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
      counts.project = 1;
      const yaml = parseYamlBytes(projectSnapshot.bytes, PROJECT_YAML_OPTIONS);
      if (!yaml.ok) {
        diagnostics.push({
          code: 'yaml_syntax',
          path: PROJECT_FILE,
          line: yaml.line,
          pointer: '',
          message: yaml.message,
        });
      } else {
        const parsed = parseProject(yaml.document.value);
        if (!parsed.ok) {
          for (const problem of parsed.problems) {
            pushSchemaProblem(diagnostics, PROJECT_FILE, yaml.document.lines, problem);
          }
        }
        if (isVersionedRecord(yaml.document.value)) {
          loaded.project = {
            path: PROJECT_FILE,
            raw: yaml.document.value,
            lines: yaml.document.lines,
          };
        }
      }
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

  for (const spec of TIER1_DIRECTORIES) {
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
    const seenLower = new Set<string>();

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

      // mutator-disable-next-line MethodExpression: 大文字にそろえても、重複の判定は同じになる。
      const lower = file.toLowerCase();
      if (seenLower.has(lower)) {
        diagnostics.push({
          code: 'unexpected_file',
          path: file,
          line: null,
          pointer: '',
          message: '大文字と小文字だけが違う重複ファイル名です',
        });
        continue;
      }
      seenLower.add(lower);

      const fileSnapshot = await reader.read(file);
      if (fileSnapshot.bytes === undefined) continue;
      counts[spec.category] += 1;

      const yaml =
        spec.format === 'frontmatter'
          ? parseFrontmatterBytes(fileSnapshot.bytes, STRICT_INTEGER_YAML_OPTIONS)
          : parseYamlBytes(fileSnapshot.bytes, STRICT_INTEGER_YAML_OPTIONS);
      if (!yaml.ok) {
        diagnostics.push({
          code: 'yaml_syntax',
          path: file,
          line: yaml.line,
          pointer: '',
          message: yaml.message,
        });
        continue;
      }

      if (spec.category === 'features') {
        const plan = parsePlan(yaml.document.value);
        const design = parseDesign(yaml.document.value);
        const planProblemKeys = new Set<string>();
        if (!plan.ok) {
          for (const problem of plan.problems) {
            planProblemKeys.add(`${problem.code}\0${problem.pointer}`);
            pushSchemaProblem(diagnostics, file, yaml.document.lines, problem);
          }
        }
        if (!design.ok) {
          for (const problem of design.problems) {
            if (planProblemKeys.has(`${problem.code}\0${problem.pointer}`)) continue;
            pushSchemaProblem(diagnostics, file, yaml.document.lines, problem);
          }
        }
      } else {
        const parsed = SINGLE_PARSERS[spec.category](yaml.document.value);
        if (!parsed.ok) {
          for (const problem of parsed.problems) {
            pushSchemaProblem(diagnostics, file, yaml.document.lines, problem);
          }
        }
      }

      if (isVersionedRecord(yaml.document.value)) {
        loaded[spec.category].push({
          path: file,
          raw: yaml.document.value,
          lines: yaml.document.lines,
        });
      }
    }
  }

  return { checked: counts, loaded };
}

function collectDefinitions(loaded: LoadedWorkspace, diagnostics: Diagnostic[]): DefinitionIndex {
  const byLower = new Map<string, Definition>();
  const byExact = new Map<string, Definition>();

  function register(
    id: string,
    kind: DefinitionKind,
    featureId: string | undefined,
    doc: ParsedDocument,
    pointer: string,
  ): void {
    const definition: Definition = {
      id,
      kind,
      featureId,
      path: doc.path,
      line: resolveLine(doc.lines, pointer),
      pointer,
    };
    const normalized = normalizeId(id);
    const existing = byLower.get(normalized);
    if (existing !== undefined) {
      pushDiagnostic(
        diagnostics,
        'duplicate_id',
        doc,
        pointer,
        `識別子 ${id} は ${existing.path} で既に定義されています`,
      );
    } else {
      byLower.set(normalized, definition);
    }
    if (!byExact.has(id)) {
      byExact.set(id, definition);
    }
  }

  if (loaded.project !== undefined && Array.isArray(loaded.project.raw.exitCriteria)) {
    const entries: readonly unknown[] = loaded.project.raw.exitCriteria;
    for (const [index, entry] of entries.entries()) {
      if (isPlainRecord(entry) && typeof entry.id === 'string' && isValidId(entry.id, 'exitCriterion')) {
        register(
          entry.id,
          'exitCriterion',
          undefined,
          loaded.project,
          joinPointer(['exitCriteria', index, 'id']),
        );
      }
    }
  }

  for (const doc of loaded.features) {
    const ownerFeatureId =
      typeof doc.raw.featureId === 'string' && isValidId(doc.raw.featureId, 'feature')
        ? doc.raw.featureId
        : undefined;
    if (ownerFeatureId !== undefined) {
      register(ownerFeatureId, 'feature', ownerFeatureId, doc, '/featureId');
    }

    if (Array.isArray(doc.raw.requirements)) {
      const entries: readonly unknown[] = doc.raw.requirements;
      for (const [index, entry] of entries.entries()) {
        if (isPlainRecord(entry) && typeof entry.id === 'string' && isValidId(entry.id, 'requirement')) {
          const pointer = joinPointer(['requirements', index, 'id']);
          register(entry.id, 'requirement', ownerFeatureId, doc, pointer);
          const derivedRiskId = riskIdFor(entry.id);
          if (!byExact.has(derivedRiskId)) {
            byExact.set(derivedRiskId, {
              id: derivedRiskId,
              kind: 'risk',
              featureId: ownerFeatureId,
              path: doc.path,
              line: resolveLine(doc.lines, pointer),
              pointer,
            });
          }
        }
      }
    }

    if (Array.isArray(doc.raw.designModes)) {
      const entries: readonly unknown[] = doc.raw.designModes;
      for (const [index, entry] of entries.entries()) {
        if (!isPlainRecord(entry)) continue;
        if (
          (entry.mode === 'formal-z3-mr' || entry.mode === 'structured-model') &&
          typeof entry.id === 'string' &&
          isValidId(entry.id, 'model')
        ) {
          register(entry.id, 'model', ownerFeatureId, doc, joinPointer(['designModes', index, 'id']));
        } else if (
          entry.mode === 'exploratory-sbtm' &&
          entry.externalCharter === undefined &&
          typeof entry.id === 'string' &&
          isValidId(entry.id, 'session')
        ) {
          register(
            entry.id,
            'inlineSession',
            ownerFeatureId,
            doc,
            joinPointer(['designModes', index, 'id']),
          );
        }
      }
    }

    if (Array.isArray(doc.raw.defeaters)) {
      const entries: readonly unknown[] = doc.raw.defeaters;
      for (const [index, entry] of entries.entries()) {
        if (isPlainRecord(entry) && typeof entry.id === 'string' && isValidId(entry.id, 'defeater')) {
          register(entry.id, 'defeater', ownerFeatureId, doc, joinPointer(['defeaters', index, 'id']));
        }
      }
    }
  }

  for (const doc of loaded.exploratory) {
    if (typeof doc.raw.id === 'string' && isValidId(doc.raw.id, 'session')) {
      register(doc.raw.id, 'externalSession', ownerFeatureIdOf(doc.raw), doc, '/id');
    }
  }

  for (const doc of loaded.questions) {
    if (typeof doc.raw.id === 'string' && isValidId(doc.raw.id, 'question')) {
      register(doc.raw.id, 'question', ownerFeatureIdOf(doc.raw), doc, '/id');
    }
  }

  for (const doc of loaded.incompleteness) {
    if (typeof doc.raw.id === 'string' && isValidId(doc.raw.id, 'incompleteness')) {
      register(doc.raw.id, 'incompleteness', ownerFeatureIdOf(doc.raw), doc, '/id');
    }
  }

  for (const doc of loaded.decisions) {
    if (typeof doc.raw.id === 'string') {
      const idKind = classifyId(doc.raw.id);
      if (idKind === 'decisionGate1' || idKind === 'decisionGate2' || idKind === 'decisionGate12') {
        const kind: DefinitionKind =
          doc.raw.gate === 'gate1' ? 'decisionGate1' : 'decisionOther';
        register(doc.raw.id, kind, ownerFeatureIdOf(doc.raw), doc, '/id');
      }
    }
  }

  for (const doc of loaded.defects) {
    if (typeof doc.raw.id === 'string' && isValidId(doc.raw.id, 'defect')) {
      register(doc.raw.id, 'defect', ownerFeatureIdOf(doc.raw), doc, '/id');
    }
  }

  return { byLower, byExact };
}

function judgeCrossReferences(
  loaded: LoadedWorkspace,
  definitions: DefinitionIndex,
  diagnostics: Diagnostic[],
): void {
  function checkRef(
    refId: string,
    expectedKind: DefinitionKind,
    ownerFeatureId: string | undefined,
    doc: ParsedDocument,
    pointer: string,
  ): boolean {
    const target = definitions.byExact.get(refId);
    if (target === undefined) {
      pushDiagnostic(
        diagnostics,
        'undefined_reference',
        doc,
        pointer,
        `参照先 ${refId} が定義されていません`,
      );
      return false;
    }
    if (target.kind !== expectedKind) {
      pushDiagnostic(
        diagnostics,
        'traceability_bypass',
        doc,
        pointer,
        `参照先 ${refId} の種類が期待される種類と一致しません`,
      );
      return false;
    }
    if (
      ownerFeatureId !== undefined &&
      target.featureId !== undefined &&
      target.featureId !== ownerFeatureId
    ) {
      pushDiagnostic(
        diagnostics,
        'foreign_reference',
        doc,
        pointer,
        `参照先 ${refId} は別の機能（${target.featureId}）に属しています`,
      );
      return false;
    }
    return true;
  }

  function checkScalarRef(
    value: unknown,
    baseKind: IdKind,
    expectedKind: DefinitionKind,
    ownerFeatureId: string | undefined,
    doc: ParsedDocument,
    pointer: string,
  ): boolean {
    if (typeof value !== 'string' || !isValidId(value, baseKind)) return false;
    return checkRef(value, expectedKind, ownerFeatureId, doc, pointer);
  }

  function checkArrayRef(
    value: unknown,
    baseKind: IdKind,
    expectedKind: DefinitionKind,
    ownerFeatureId: string | undefined,
    doc: ParsedDocument,
    basePath: readonly (string | number)[],
  ): void {
    if (!Array.isArray(value)) return;
    const entries: readonly unknown[] = value;
    for (const [index, entry] of entries.entries()) {
      if (typeof entry === 'string' && isValidId(entry, baseKind)) {
        checkRef(entry, expectedKind, ownerFeatureId, doc, joinPointer([...basePath, index]));
      }
    }
  }

  function checkEnvelope(
    rawRequirements: unknown,
    rawRisks: unknown,
    reqBasePath: readonly (string | number)[],
    riskBasePath: readonly (string | number)[],
    ownerFeatureId: string | undefined,
    doc: ParsedDocument,
  ): void {
    let allRequirementsValid = Array.isArray(rawRequirements) && rawRequirements.length > 0;
    const validRequirements: string[] = [];
    if (Array.isArray(rawRequirements)) {
      const entries: readonly unknown[] = rawRequirements;
      for (const [index, entry] of entries.entries()) {
        if (typeof entry !== 'string' || !isValidId(entry, 'requirement')) {
          allRequirementsValid = false;
          continue;
        }
        if (
          checkRef(
            entry,
            'requirement',
            ownerFeatureId,
            doc,
            joinPointer([...reqBasePath, index]),
          )
        ) {
          validRequirements.push(entry);
        } else {
          allRequirementsValid = false;
        }
      }
    }

    let allRisksValid = Array.isArray(rawRisks) && rawRisks.length > 0;
    const validRisks: string[] = [];
    if (Array.isArray(rawRisks)) {
      const entries: readonly unknown[] = rawRisks;
      for (const [index, entry] of entries.entries()) {
        if (typeof entry !== 'string' || !isValidId(entry, 'risk')) {
          allRisksValid = false;
          continue;
        }
        if (checkRef(entry, 'risk', ownerFeatureId, doc, joinPointer([...riskBasePath, index]))) {
          validRisks.push(entry);
        } else {
          allRisksValid = false;
        }
      }
    }

    if (!allRequirementsValid || !allRisksValid) return;

    const expectedRisks = new Set(validRequirements.map(riskIdFor));
    const actualRisks = new Set(validRisks);
    const hasMismatch =
      [...expectedRisks].some((riskId) => !actualRisks.has(riskId)) ||
      [...actualRisks].some((riskId) => !expectedRisks.has(riskId));
    if (hasMismatch) {
      pushDiagnostic(
        diagnostics,
        'traceability_bypass',
        doc,
        joinPointer(riskBasePath),
        'risks は requirements に対応するリスク識別子を過不足なく含める必要があります',
      );
    }
  }

  function checkSingletonModelBody(
    body: unknown,
    mode: 'formal-z3-mr' | 'structured-model',
    doc: ParsedDocument,
    modePointer: string,
  ): void {
    if (body === undefined || body === null) {
      pushDiagnostic(
        diagnostics,
        'design_model_missing',
        doc,
        modePointer,
        `${mode} に対応するモデル本体がありません`,
      );
    } else {
      pushDiagnostic(
        diagnostics,
        'design_mode_unimplemented',
        doc,
        modePointer,
        `設計モード ${mode} はまだ実装されていません`,
      );
    }
  }

  const declaredExternalChartersByFeature = new Map<string, Set<string>>();

  function recordDeclaredExternalCharter(featureId: string, charterId: string): void {
    let set = declaredExternalChartersByFeature.get(featureId);
    if (set === undefined) {
      set = new Set<string>();
      declaredExternalChartersByFeature.set(featureId, set);
    }
    set.add(charterId);
  }

  for (const doc of loaded.features) {
    const ownerFeatureId =
      typeof doc.raw.featureId === 'string' && isValidId(doc.raw.featureId, 'feature')
        ? doc.raw.featureId
        : undefined;

    const validModes: DesignMode[] = [];
    if (Array.isArray(doc.raw.designModes)) {
      const entries: readonly unknown[] = doc.raw.designModes;
      for (const entry of entries) {
        if (isPlainRecord(entry) && isDesignMode(entry.mode)) {
          validModes.push(entry.mode);
        }
      }
    }

    const tailoring = TAILORING_PROFILES.find((profile) => profile === doc.raw.tailoring);
    if (tailoring !== undefined) {
      const violations = checkTailoringConstraints({
        tailoring,
        designModes: validModes,
        requirements: [],
      });
      if (violations.includes('required_design_mode_missing')) {
        pushDiagnostic(
          diagnostics,
          'required_design_mode_missing',
          doc,
          '/tailoring',
          `tailoring（${tailoring}）に必須の設計モードが宣言されていません`,
        );
      }
    }

    const declaredSingletonModes = new Set<'formal-z3-mr' | 'structured-model'>();
    const declaredInlineCharters = new Set<string>();

    if (Array.isArray(doc.raw.designModes)) {
      const entries: readonly unknown[] = doc.raw.designModes;
      for (const [index, entry] of entries.entries()) {
        if (!isPlainRecord(entry) || !isDesignMode(entry.mode)) continue;
        const modePointer = joinPointer(['designModes', index, 'mode']);

        if (entry.mode === 'formal-z3-mr' || entry.mode === 'structured-model') {
          declaredSingletonModes.add(entry.mode);
          checkEnvelope(
            entry.requirements,
            entry.risks,
            ['designModes', index, 'requirements'],
            ['designModes', index, 'risks'],
            ownerFeatureId,
            doc,
          );
          const body =
            entry.mode === 'formal-z3-mr' ? doc.raw.formalModel : doc.raw.structuredModel;
          checkSingletonModelBody(body, entry.mode, doc, modePointer);
          continue;
        }

        if (entry.externalCharter !== undefined) {
          const validExternalRef = checkScalarRef(
            entry.externalCharter,
            'session',
            'externalSession',
            ownerFeatureId,
            doc,
            joinPointer(['designModes', index, 'externalCharter']),
          );
          if (validExternalRef) {
            if (ownerFeatureId !== undefined) {
              recordDeclaredExternalCharter(ownerFeatureId, entry.externalCharter as string);
            }
            pushDiagnostic(
              diagnostics,
              'design_mode_unimplemented',
              doc,
              modePointer,
              '設計モード exploratory-sbtm はまだ実装されていません',
            );
          }
          continue;
        }

        checkEnvelope(
          entry.requirements,
          entry.risks,
          ['designModes', index, 'requirements'],
          ['designModes', index, 'risks'],
          ownerFeatureId,
          doc,
        );
        if (typeof entry.id === 'string' && isValidId(entry.id, 'session')) {
          declaredInlineCharters.add(entry.id);
          const body = isPlainRecord(doc.raw.exploratoryCharters)
            ? doc.raw.exploratoryCharters[entry.id]
            : undefined;
          if (body === undefined || body === null) {
            pushDiagnostic(
              diagnostics,
              'design_model_missing',
              doc,
              modePointer,
              `exploratory-sbtm（${entry.id}）に対応するチャーター本体がありません`,
            );
          } else {
            pushDiagnostic(
              diagnostics,
              'design_mode_unimplemented',
              doc,
              modePointer,
              '設計モード exploratory-sbtm はまだ実装されていません',
            );
          }
        }
      }
    }

    if (doc.raw.formalModel !== undefined && !declaredSingletonModes.has('formal-z3-mr')) {
      pushDiagnostic(
        diagnostics,
        'undeclared_design_model',
        doc,
        '/formalModel',
        'designModes に formal-z3-mr の宣言がないため formalModel を配置できません',
      );
    }
    if (doc.raw.structuredModel !== undefined && !declaredSingletonModes.has('structured-model')) {
      pushDiagnostic(
        diagnostics,
        'undeclared_design_model',
        doc,
        '/structuredModel',
        'designModes に structured-model の宣言がないため structuredModel を配置できません',
      );
    }
    if (isPlainRecord(doc.raw.exploratoryCharters)) {
      const keys = Object.keys(doc.raw.exploratoryCharters);
      if (keys.length === 0 && declaredInlineCharters.size === 0) {
        pushDiagnostic(
          diagnostics,
          'undeclared_design_model',
          doc,
          '/exploratoryCharters',
          'designModes にインライン exploratory-sbtm の宣言がないため exploratoryCharters を配置できません',
        );
      }
      for (const key of keys) {
        if (!declaredInlineCharters.has(key)) {
          pushDiagnostic(
            diagnostics,
            'undeclared_design_model',
            doc,
            joinPointer(['exploratoryCharters', key]),
            `designModes にインライン宣言のない探索チャーター ${key} です`,
          );
        }
      }
    }

    if (Array.isArray(doc.raw.defeaters)) {
      const entries: readonly unknown[] = doc.raw.defeaters;
      for (const [index, entry] of entries.entries()) {
        if (!isPlainRecord(entry)) continue;
        checkArrayRef(entry.requirements, 'requirement', 'requirement', ownerFeatureId, doc, [
          'defeaters',
          index,
          'requirements',
        ]);
      }
    }
  }

  for (const doc of loaded.exploratory) {
    const ownerFeatureId = ownerFeatureIdOf(doc.raw);
    checkScalarRef(doc.raw.feature, 'feature', 'feature', undefined, doc, '/feature');
    checkEnvelope(
      doc.raw.requirements,
      doc.raw.risks,
      ['requirements'],
      ['risks'],
      ownerFeatureId,
      doc,
    );
    if (
      typeof doc.raw.id === 'string' &&
      isValidId(doc.raw.id, 'session') &&
      ownerFeatureId !== undefined &&
      definitions.byExact.get(ownerFeatureId)?.kind === 'feature' &&
      !declaredExternalChartersByFeature.get(ownerFeatureId)?.has(doc.raw.id)
    ) {
      pushDiagnostic(
        diagnostics,
        'undeclared_design_model',
        doc,
        '/id',
        `機能 ${ownerFeatureId} の designModes に externalCharter として宣言されていない外部チャーターです`,
      );
    }
  }

  for (const doc of loaded.questions) {
    const ownerFeatureId = ownerFeatureIdOf(doc.raw);
    checkScalarRef(doc.raw.feature, 'feature', 'feature', undefined, doc, '/feature');
    checkArrayRef(doc.raw.requirements, 'requirement', 'requirement', ownerFeatureId, doc, [
      'requirements',
    ]);
  }

  for (const doc of loaded.incompleteness) {
    const ownerFeatureId = ownerFeatureIdOf(doc.raw);
    checkScalarRef(doc.raw.feature, 'feature', 'feature', undefined, doc, '/feature');
    checkArrayRef(doc.raw.requirements, 'requirement', 'requirement', ownerFeatureId, doc, [
      'requirements',
    ]);
    if (doc.raw.scope !== 'plan') {
      checkArrayRef(doc.raw.defeaters, 'defeater', 'defeater', ownerFeatureId, doc, ['defeaters']);
    }
  }

  for (const doc of loaded.decisions) {
    const ownerFeatureId = ownerFeatureIdOf(doc.raw);
    checkScalarRef(doc.raw.feature, 'feature', 'feature', undefined, doc, '/feature');
    if (doc.raw.gate === 'gate2') {
      checkScalarRef(
        doc.raw.prerequisiteDecisionId,
        'decisionGate1',
        'decisionGate1',
        ownerFeatureId,
        doc,
        '/prerequisiteDecisionId',
      );
    }
    checkArrayRef(doc.raw.questions, 'question', 'question', ownerFeatureId, doc, ['questions']);
    checkArrayRef(doc.raw.defeaters, 'defeater', 'defeater', ownerFeatureId, doc, ['defeaters']);
    checkArrayRef(doc.raw.incompleteness, 'incompleteness', 'incompleteness', ownerFeatureId, doc, [
      'incompleteness',
    ]);
  }

  for (const doc of loaded.defects) {
    const ownerFeatureId = ownerFeatureIdOf(doc.raw);
    checkScalarRef(doc.raw.feature, 'feature', 'feature', undefined, doc, '/feature');
    checkArrayRef(doc.raw.requirements, 'requirement', 'requirement', ownerFeatureId, doc, [
      'requirements',
    ]);
  }
}

export async function checkWorkspace(reader: ArtifactReader): Promise<CheckResult> {
  const diagnostics: Diagnostic[] = [];
  const { checked, loaded } = await readAndValidateFiles(reader, diagnostics);
  const definitions = collectDefinitions(loaded, diagnostics);
  judgeCrossReferences(loaded, definitions, diagnostics);
  diagnostics.sort(compareDiagnostics);
  return { checked, diagnostics };
}
