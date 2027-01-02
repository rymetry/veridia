import {
  checkTailoringConstraints,
  classifyId,
  computeRiskLevel,
  DESIGN_MODES,
  evaluateRisk,
  isNonBlankString,
  isRevisitAt,
  isRiskLevel,
  isRiskScore,
  isValidDecisionIdForGate,
  isValidId,
  joinPointer,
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
  type DecisionOutcome,
  type DesignMode,
  type DiagnosticCode,
  type GateKind,
  type IdKind,
  type Parsed,
  type SchemaProblem,
  type TailoringProfile,
} from '@veridia/schema';
import type { FileSnapshot } from './artifact-store.ts';
import type { ManagedPath } from './managed-path.ts';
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

export type RevisitAtWarning = {
  readonly code: 'revisit_at_due';
  readonly id: string;
  readonly feature: string;
  readonly status: 'approved' | 'proposed';
  readonly revisitAt: string;
  readonly path: string;
  readonly line: number;
  readonly pointer: '/revisitAt';
  readonly message: string;
};

export type WorkspaceWarning = RevisitAtWarning;

export type RiskCounts = {
  readonly High: number;
  readonly Medium: number;
  readonly Low: number;
};

export type IndexedArtifactHash = {
  readonly path: ManagedPath;
  readonly tier: 1 | 2;
  readonly category: string;
  readonly sha256: string;
};

export const TIER2_CATEGORIES = ['proofs', 'briefs', 'specs'] as const;

export type FileCategory =
  | { readonly tier: 1; readonly category: Category }
  | { readonly tier: 2; readonly category: (typeof TIER2_CATEGORIES)[number] };

export type FileInput = Pick<IndexedArtifactHash, 'path' | 'sha256'> & FileCategory & {
  readonly categoryRank: number;
  readonly bytes: Uint8Array;
};

type Definition = {
  readonly id: string;
  readonly kind: DefinitionKind;
  readonly featureId: string | null;
  readonly line: number;
  readonly pointer: string;
};

type TraceEdge = {
  readonly sourceId: string | null;
  readonly sourceFeatureId: string | null;
  readonly relation: string;
  readonly targetId: string;
  readonly expectedKind: ReferenceKind;
  readonly checkCrossRef: boolean;
  readonly line: number;
  readonly pointer: string;
};

export type FileFacts = IndexedArtifactHash & {
  readonly categoryRank: number;
  readonly ownerFeatureId: string | null;
  readonly metadata: FileMetadata;
  readonly diagnostics: readonly Diagnostic[];
  readonly definitions: readonly Definition[];
  readonly edges: readonly TraceEdge[];
};

export type FileMetadata = {
  feature?: {
    readonly featureId: string;
    readonly title: string | null;
    readonly tailoring: TailoringProfile | null;
    readonly risks: RiskCounts;
  };
  openQuestion?: boolean;
  decision?: { readonly gate: GateKind; readonly outcome: DecisionOutcome };
  revisit?: RevisitAtWarning;
  externalCharters?: string[];
  onResolved?: { readonly pointers: readonly string[]; readonly diagnostic: Diagnostic }[];
};

type Raw = Readonly<Record<string, unknown>>;
type Category = keyof FileCounts;
type DecisionKind = 'decisionGate1' | 'decisionGate2' | 'decisionGate12';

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
  | DecisionKind
  | 'decisionOther'
  | 'defect';

type ReferenceKind =
  | 'feature'
  | 'externalSession'
  | 'requirement'
  | 'risk'
  | 'defeater'
  | DecisionKind
  | 'question'
  | 'incompleteness';

const SINGLE_PARSERS: Readonly<
  Record<Exclude<Category, 'features'>, (raw: unknown) => Parsed<unknown>>
> = {
  project: parseProject,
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

export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function isDesignMode(value: unknown): value is DesignMode {
  return DESIGN_MODE_SET.has(value);
}

export function resolveLine(lines: ReadonlyMap<string, number>, pointer: string): number {
  const segments = pointer.split('/');
  for (const offset of segments.keys()) {
    const line = lines.get(segments.slice(0, segments.length - offset).join('/'));
    if (line !== undefined) return line;
  }
  return 1;
}

function validId(value: unknown, kind: IdKind): string | null {
  return typeof value === 'string' && isValidId(value, kind) ? value : null;
}

function schemaProblems(category: Category, value: unknown): readonly SchemaProblem[] {
  if (category !== 'features') {
    const result = SINGLE_PARSERS[category](value);
    return result.ok ? [] : result.problems;
  }

  return featureProblems(parsePlan(value), parseDesign(value));
}

export function featureProblems(plan: Parsed<unknown>, design: Parsed<unknown>): readonly SchemaProblem[] {
  const problems = plan.ok ? [] : plan.problems;
  if (design.ok) return problems;
  const seen = new Set(problems.map(({ code, pointer }) => `${code}\0${pointer}`));
  return [
    ...problems,
    ...design.problems.filter(({ code, pointer }) => !seen.has(`${code}\0${pointer}`)),
  ];
}

function* records(value: unknown): Iterable<readonly [number, Raw]> {
  if (!Array.isArray(value)) return;
  for (const [index, entry] of value.entries()) {
    if (isPlainRecord(entry)) yield [index, entry];
  }
}

function countRisks(requirements: unknown): RiskCounts {
  const risks = { High: 0, Medium: 0, Low: 0 };
  for (const [, item] of records(requirements)) {
    if (!isPlainRecord(item.risk)) continue;
    const { impact, probability, level } = item.risk;
    if (!isRiskScore(impact) || !isRiskScore(probability)) continue;
    const result = isRiskLevel(level) ? evaluateRisk(impact, probability, level) : undefined;
    risks[result?.ok ? result.value.effectiveLevel : computeRiskLevel(impact, probability)]++;
  }
  return risks;
}

export function parseArtifact(category: Category, bytes: Uint8Array) {
  return category === 'exploratory'
    ? parseFrontmatterBytes(bytes, STRICT_INTEGER_YAML_OPTIONS)
    : parseYamlBytes(bytes, category === 'project' ? PROJECT_YAML_OPTIONS : STRICT_INTEGER_YAML_OPTIONS);
}

export function extractFile(input: FileInput): FileFacts {
  const { bytes, ...hash } = input;
  const diagnostics: Diagnostic[] = [];
  if (input.tier === 1) {
    const yaml = parseArtifact(input.category, bytes);
    if (yaml.ok) {
      const { value, lines } = yaml.document;
      const facts = documentFacts(input, value, lines);
      const problems = schemaProblems(input.category, value).map(problem => ({
        ...problem, path: input.path, line: resolveLine(lines, problem.pointer),
      }));
      return { ...facts, diagnostics: [...problems, ...facts.diagnostics] };
    }
    diagnostics.push({ code: 'yaml_syntax', path: input.path, line: yaml.line, pointer: '', message: yaml.message });
  }
  return { ...hash, ownerFeatureId: null, metadata: {}, diagnostics, definitions: [], edges: [] };
}

type Document = {
  path: string;
  category: Category;
  raw: Raw;
  lines: ReadonlyMap<string, number>;
  owner: string | null;
  diagnostics: Diagnostic[];
  definitions: Definition[];
  edges: TraceEdge[];
  metadata: FileMetadata;
};

export function extractDuplicateWarning({ path, bytes }: FileSnapshot): RevisitAtWarning | undefined {
  if (bytes === undefined) return;
  const yaml = parseYamlBytes(bytes, STRICT_INTEGER_YAML_OPTIONS);
  if (!yaml.ok) return;
  const { value: raw, lines } = yaml.document;
  if (!isPlainRecord(raw) || raw.schemaVersion !== SCHEMA_VERSION) return;
  return revisitWarning(
    { path, raw, lines, owner: validId(raw.feature, 'feature') },
    validId(raw.id, 'incompleteness'),
  );
}

function revisitWarning(
  { path, raw, lines, owner }: Pick<Document, 'path' | 'raw' | 'lines' | 'owner'>,
  id: string | null,
): RevisitAtWarning | undefined {
  const { status, revisitAt } = raw;
  if (
    id === null ||
    owner === null ||
    (status !== 'approved' && status !== 'proposed') ||
    typeof revisitAt !== 'string' ||
    !isRevisitAt(revisitAt)
  ) return;
  return {
    code: 'revisit_at_due',
    id,
    feature: owner,
    status,
    revisitAt,
    path,
    line: resolveLine(lines, '/revisitAt'),
    pointer: '/revisitAt',
    message: '再評価期限に達しました',
  };
}

/** 設計途中でも識別できる定義と参照を、スキーマ検証の成否から独立して拾う。 */
export function documentFacts(
  input: FileInput & { tier: 1 }, value: unknown, lines: ReadonlyMap<string, number>, planOnly?: boolean,
) {
  const { bytes: _, ...hash } = input;
  const { path, category } = input;
  const definitions: Definition[] = [];
  const edges: TraceEdge[] = [];
  const diagnostics: Diagnostic[] = [];
  const metadata: FileMetadata = {};
  const raw = isPlainRecord(value) ? value : {};
  const owner = category === 'project' ? null : validId(category === 'features' ? raw.featureId : raw.feature, 'feature');
  if (raw.schemaVersion === SCHEMA_VERSION) {
    collect({ path, category, raw, lines, owner, diagnostics, definitions, edges, metadata }, planOnly);
  }
  return { ...hash, ownerFeatureId: owner, metadata, diagnostics, definitions, edges };
}

function collect(doc: Document, planOnly?: boolean): void {
  const { path, category, raw, lines, owner, definitions, edges, diagnostics, metadata } = doc;
  function diagnostic(code: DiagnosticCode, pointer: string, message: string): Diagnostic {
    return { code, path, line: resolveLine(lines, pointer), pointer, message };
  }

  function define(id: string | null, kind: DefinitionKind, pointer: string): void {
    if (id !== null) {
      definitions.push({ id, kind, featureId: owner, line: resolveLine(lines, pointer), pointer });
    }
  }

  // 誤った型や禁止位置の参照も、別機能からの被参照診断をスコープ検査で残すために使う。
  function reference(
    sourceId: string | null,
    value: unknown,
    base: string,
    relation: string,
    expected: ReferenceKind | readonly [DecisionKind, DecisionKind],
    enabled = true,
  ): void {
    const scalar =
      expected === 'feature' ||
      expected === 'externalSession' ||
      relation === 'prerequisiteDecisionId' ||
      relation === 'previousDecisionId';
    const array = Array.isArray(value);
    const values: readonly unknown[] = array ? value : [value];
    for (const [index, targetId] of values.entries()) {
      if (typeof targetId !== 'string' || !targetId) continue;
      const expectedKind = typeof expected === 'string' ? expected
        : isValidId(targetId, expected[0]) ? expected[0] : expected[1];
      const kind = expectedKind === 'externalSession' ? 'session' : expectedKind;
      const pointer = `${base}/${relation}${array ? `/${index}` : ''}`;
      edges.push({
        sourceId,
        sourceFeatureId: owner,
        relation,
        targetId,
        expectedKind,
        checkCrossRef: enabled && scalar !== array && isValidId(targetId, kind),
        line: resolveLine(lines, pointer),
        pointer,
      });
    }
  }

  function policyReferences(source: string | null) {
    const review = raw.policyReview;
    if (!isPlainRecord(review)) return;
    const gates = ['decisionGate1', 'decisionGate12'] as const;
    reference(source, review.previousDecisionId, '/policyReview', 'previousDecisionId', gates);
    reference(source, review.additionalDecisionIds, '/policyReview', 'additionalDecisionIds', gates);
  }

  function whenResolved(pointers: readonly string[], diagnostic: Diagnostic): void {
    metadata.onResolved ??= [];
    metadata.onResolved.push({ pointers, diagnostic });
  }

  function envelope(source: string | null, record: Raw, base: string, enabled: boolean): void {
    const offset = edges.length;
    reference(source, record.requirements, base, 'requirements', 'requirement', enabled);
    reference(source, record.risks, base, 'risks', 'risk', enabled);
    if (!enabled) return;
    const { requirements, risks } = record;
    if (!Array.isArray(requirements) || !Array.isArray(risks)) return;
    if (!requirements.length || !risks.length) return;
    const refs = edges.slice(offset);
    // 空文字・非文字列は辺を持たない。その他の不正参照は解決時に除外する。
    if (refs.length !== requirements.length + risks.length) return;
    const expected = new Set(requirements.map(riskIdFor));
    const actual = new Set(risks);
    if (expected.size !== actual.size || [...expected].some((risk) => !actual.has(risk))) {
      whenResolved(
        refs.map((edge) => edge.pointer),
        diagnostic(
          'traceability_bypass',
          `${base}/risks`,
          'risks は requirements に対応するリスク識別子を過不足なく含める必要があります',
        ),
      );
    }
  }

  if (category === 'project') {
    for (const [index, entry] of records(raw.exitCriteria)) {
      define(validId(entry.id, 'exitCriterion'), 'exitCriterion', `/exitCriteria/${index}/id`);
    }
    return;
  }

  if (category === 'features') {
    const tailoring = TAILORING_PROFILES.find((profile) => profile === raw.tailoring);
    if (owner !== null) {
      define(owner, 'feature', '/featureId');
      metadata.feature = {
        featureId: owner,
        title: typeof raw.title === 'string' && isNonBlankString(raw.title) ? raw.title : null,
        tailoring: tailoring ?? null,
        risks: countRisks(raw.requirements),
      };
    }
    for (const [index, entry] of records(raw.requirements)) {
      define(validId(entry.id, 'requirement'), 'requirement', `/requirements/${index}/id`);
    }
    policyReferences(owner);

    // レビューでは未完成の計画でも、廃止済みの識別子と計画上のモデル名を予約する。
    const planned = new Map<string, string>();
    if (planOnly !== undefined) {
      if (isPlainRecord(raw.lightBrief)) {
        reference(owner, raw.lightBrief.requirements, '/lightBrief', 'requirements', 'requirement');
      }
      for (const [index, entry] of records(raw.formalTargets)) {
        const id = validId(entry.modelId, 'model');
        reference(id, entry.requirements, `/formalTargets/${index}`, 'requirements', 'requirement');
        if (id) planned.set(id, `/formalTargets/${index}/modelId`);
      }
      if (isPlainRecord(raw.retired)) {
        for (const [field, kind] of [
          ['requirements', 'requirement'], ['models', 'model'], ['defeaters', 'defeater'], ['sessions', 'session'],
        ] as const) {
          const ids = raw.retired[field];
          if (!Array.isArray(ids)) continue;
          for (const [index, id] of ids.entries()) {
            define(validId(id, kind), kind === 'session' ? 'inlineSession' : kind, `/retired/${field}/${index}`);
          }
        }
      }
    }
    function reserveModels() {
      for (const [id, pointer] of planned) define(id, 'model', pointer);
    }
    if (planOnly) return reserveModels();
    const modes = new Set<DesignMode>();
    const inlineCharters = new Set<string>();
    for (const [index, entry] of records(raw.designModes)) {
      const { mode, externalCharter } = entry;
      const base = `/designModes/${index}`;
      const modePointer = `${base}/mode`;
      const exploratory = mode === 'exploratory-sbtm';
      const external = exploratory && externalCharter !== undefined;
      const id = validId(entry.id, exploratory ? 'session' : 'model');
      const source = external ? owner : id;
      reference(source, externalCharter, base, 'externalCharter', 'externalSession', external);
      envelope(source, entry, base, isDesignMode(mode) && !external);
      if (!isDesignMode(mode)) continue;
      modes.add(mode);
      if (external) {
        const charter = validId(externalCharter, 'session');
        if (charter === null) continue;
        metadata.externalCharters ??= [];
        metadata.externalCharters.push(charter);
        whenResolved(
          [`${base}/externalCharter`],
          diagnostic(
            'design_mode_unimplemented',
            modePointer,
            '設計モード exploratory-sbtm はまだ実装されていません',
          ),
        );
        continue;
      }
      if (id && mode === 'formal-z3-mr') planned.delete(id);
      define(id, exploratory ? 'inlineSession' : 'model', `${base}/id`);
      let body: unknown;
      if (exploratory) {
        if (id === null) continue;
        inlineCharters.add(id);
        body = isPlainRecord(raw.exploratoryCharters) ? raw.exploratoryCharters[id] : undefined;
      } else {
        body = mode === 'formal-z3-mr' ? raw.formalModel : raw.structuredModel;
      }
      diagnostics.push(
        body === undefined || body === null
          ? diagnostic(
              'design_model_missing',
              modePointer,
              exploratory
                ? `exploratory-sbtm（${id}）に対応するチャーター本体がありません`
                : `${mode} に対応するモデル本体がありません`,
            )
          : diagnostic(
              'design_mode_unimplemented',
              modePointer,
              `設計モード ${mode} はまだ実装されていません`,
            ),
      );
    }
    reserveModels();
    if (
      tailoring !== undefined &&
      checkTailoringConstraints({
        tailoring,
        designModes: modes,
        requirements: [],
      }).includes('required_design_mode_missing')
    ) {
      diagnostics.push(
        diagnostic(
          'required_design_mode_missing',
          '/tailoring',
          `tailoring（${tailoring}）に必須の設計モードが宣言されていません`,
        ),
      );
    }
    if (raw.formalModel !== undefined && !modes.has('formal-z3-mr')) {
      diagnostics.push(
        diagnostic(
          'undeclared_design_model',
          '/formalModel',
          'designModes に formal-z3-mr の宣言がないため formalModel を配置できません',
        ),
      );
    }
    if (raw.structuredModel !== undefined && !modes.has('structured-model')) {
      diagnostics.push(
        diagnostic(
          'undeclared_design_model',
          '/structuredModel',
          'designModes に structured-model の宣言がないため structuredModel を配置できません',
        ),
      );
    }
    if (isPlainRecord(raw.exploratoryCharters)) {
      for (const key of Object.keys(raw.exploratoryCharters)) {
        if (!inlineCharters.has(key)) {
          diagnostics.push(
            diagnostic(
              'undeclared_design_model',
              joinPointer(['exploratoryCharters', key]),
              `designModes にインライン宣言のない探索チャーター ${key} です`,
            ),
          );
        }
      }
    }

    for (const [index, entry] of records(raw.defeaters)) {
      const id = validId(entry.id, 'defeater');
      const base = `/defeaters/${index}`;
      define(id, 'defeater', `${base}/id`);
      reference(id, entry.requirements, base, 'requirements', 'requirement');
    }
    return;
  }

  let id: string | null = null;
  if (category === 'decisions') {
    const { gate, outcome } = raw;
    if (typeof raw.id === 'string') {
      const kind = classifyId(raw.id);
      if (kind === 'decisionGate1' || kind === 'decisionGate2' || kind === 'decisionGate12') {
        id = raw.id;
        const matchesGate = (gate === 'gate1' || gate === 'gate2' || gate === 'gate1+2') &&
          isValidDecisionIdForGate(id, gate);
        define(id, matchesGate ? kind : 'decisionOther', '/id');
        if (matchesGate && (outcome === 'approved' || outcome === 'rejected')) {
          metadata.decision = { gate, outcome };
        }
      }
    }
    reference(id, raw.feature, '', 'feature', 'feature');
    policyReferences(id);
    if (isPlainRecord(raw.baseline)) {
      reference(id, raw.baseline.reconfirmedDecisionIds, '/baseline', 'reconfirmedDecisionIds',
        ['decisionGate2', 'decisionGate12']);
    }
    reference(
      id,
      raw.prerequisiteDecisionId,
      '',
      'prerequisiteDecisionId',
      'decisionGate1',
      gate !== 'gate1' && gate !== 'gate1+2',
    );
    reference(id, raw.questions, '', 'questions', 'question');
    reference(id, raw.defeaters, '', 'defeaters', 'defeater');
    reference(id, raw.incompleteness, '', 'incompleteness', 'incompleteness');
    return;
  }

  if (category === 'exploratory') {
    id = validId(raw.id, 'session');
    define(id, 'externalSession', '/id');
    reference(id, raw.feature, '', 'feature', 'feature');
    envelope(id, raw, '', true);
    return;
  }

  const kind = {
    questions: 'question',
    incompleteness: 'incompleteness',
    defects: 'defect',
  } as const;
  id = validId(raw.id, kind[category]);
  define(id, kind[category], '/id');
  reference(id, raw.feature, '', 'feature', 'feature');
  reference(id, raw.requirements, '', 'requirements', 'requirement');
  if (category === 'questions' && raw.status === 'open') metadata.openQuestion = true;
  if (category === 'incompleteness') {
    reference(id, raw.defeaters, '', 'defeaters', 'defeater', raw.scope !== 'plan');
    metadata.revisit = revisitWarning(doc, id);
  }
}
