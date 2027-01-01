import {
  normalizeId, parseDecision, parseDesign, parseExternalCharter, parseIncompleteness,
  parsePlan, parseProject, parseQuestion, SCHEMA_VERSION,
  type DecisionRecord, type GateKind, type Parsed,
} from '@veridia/schema';
import type { ArtifactReader } from './artifact-store.ts';
import { scanSources, type Diagnostic } from './check-workspace.ts';
import type { GateInputs } from './gate-inputs.ts';
import type { Environment } from './git-settings.ts';
import { OperationError } from './operation-error.ts';
import { extractFeatureIds } from './requirement-lifecycle.ts';
import type { ReviewInput } from './review.ts';
import { readWatchSnapshot } from './review-watch.ts';
import { isPlainRecord, parseArtifact } from './workspace-facts.ts';

export interface ReviewRequest {
  readonly cwd: string;
  readonly env: Environment;
  readonly featureId: string;
  readonly gate: GateKind;
}

/** 決裁時も排他区間内で正本と監視コードを読み直し、この結果を calculateReview に渡す。 */
export async function readReviewInput(
  reader: ArtifactReader, { cwd, env, featureId, gate }: ReviewRequest,
): Promise<ReviewInput> {
  const planOnly = gate === 'gate1';
  const { files, walkDiagnostics } = await scanSources(reader, planOnly ? 'plan' : 'review');
  const diagnostics: Diagnostic[] = [...walkDiagnostics];
  const questions: GateInputs['questions'][number][] = [];
  const incompleteness: GateInputs['incompleteness'][number][] = [];
  const charters: GateInputs['charters'][number][] = [];
  const decisions: DecisionRecord[] = [];
  let project: GateInputs['project'] | undefined;
  let feature: GateInputs['feature'] | undefined;
  let found = false;
  const foreignIds = new Map<string, string>();

  for (const { path, category, bytes } of files) {
    const yaml = parseArtifact(category, bytes);
    if (!yaml.ok) {
      diagnostics.push({ code: 'yaml_syntax', path, pointer: '', line: yaml.line, message: yaml.message });
      continue;
    }
    const { value: raw, lines } = yaml.document;
    const owner = category !== 'project' && isPlainRecord(raw) && (category === 'features' ? raw.featureId : raw.feature);
    const related = typeof owner !== 'string' || owner === featureId;
    const designOnly = (category === 'questions' || category === 'incompleteness') &&
      isPlainRecord(raw) && raw.scope === 'design';

    function validated<T>(parsed: Parsed<T>) {
      if (parsed.ok) return parsed.value;
      if (related && !(planOnly && designOnly)) {
        for (const problem of parsed.problems) {
          diagnostics.push({ ...problem, path, line: lines.get(problem.pointer) ?? null });
        }
      }
    }

    switch (category) {
      case 'project':
        project = validated(parseProject(raw));
        break;
      case 'features': {
        if (typeof owner === 'string' && normalizeId(owner) === normalizeId(featureId)) {
          if (found) diagnostics.push({
            code: 'duplicate_id', path, line: lines.get('/featureId') ?? null, pointer: '/featureId',
            message: `機能 ID ${owner} が重複しています`,
          });
          found = true;
        }
        const plan = validated(parsePlan(raw));
        if (!plan) break;
        const parsed = parseDesign(raw);
        const design = planOnly && !parsed.ok ? { schemaVersion: SCHEMA_VERSION } as const : validated(parsed);
        if (related) {
          if (design) feature = { path, bytes, plan, design };
        } else {
          const { definitions } = extractFeatureIds(plan, planOnly ? undefined : design);
          for (const { id } of definitions) foreignIds.set(normalizeId(id), path);
        }
        break;
      }
      case 'questions': {
        const value = validated(parseQuestion(raw));
        if (value) questions.push({ path, bytes, value });
        break;
      }
      case 'incompleteness': {
        const value = validated(parseIncompleteness(raw));
        if (value) incompleteness.push({ path, bytes, value });
        break;
      }
      case 'exploratory': {
        const value = validated(parseExternalCharter(raw));
        if (value) charters.push({ path, bytes, value });
        break;
      }
      case 'decisions': {
        const value = validated(parseDecision(raw));
        if (value) decisions.push(value);
        break;
      }
    }
  }

  if (!feature && !diagnostics.length) {
    const orphan = questions.find(({ value }) => value.feature === featureId);
    const message = `機能 ${featureId} が見つかりません`;
    if (!orphan) throw new OperationError('FEATURE_NOT_FOUND', message);
    diagnostics.push({ code: 'undefined_reference', path: orphan.path, pointer: '/feature', line: null, message });
  }
  const request = { gate, featureId, diagnostics };
  if (!project || !feature) return { ...request, snapshot: undefined, questions };
  const owned = charters.map(c => c.value).filter(c => c.feature === featureId);
  const { definitions } = extractFeatureIds(feature.plan, planOnly ? undefined : feature.design, owned);
  for (const { id, kind } of definitions) {
    if (kind === 'risk' || kind === 'feature') continue;
    const path = foreignIds.get(normalizeId(id));
    if (path) diagnostics.push({
      code: 'duplicate_id', path, line: null, pointer: '', message: `識別子 ${id} は ${feature.path} と重複しています`,
    });
  }
  const sources = { project, feature, questions, incompleteness, charters, decisions };
  const watch = planOnly
    ? { environment: { kind: 'unknown' }, files: [] } as const
    : await readWatchSnapshot(cwd, env, sources);
  return { ...request, snapshot: { ...sources, watch } };
}
