import {
  parseDecision, parseDesign, parseExternalCharter, parseIncompleteness,
  parsePlan, parseProject, parseQuestion,
  type DecisionRecord, type GateKind, type Parsed, type SchemaProblem,
} from '@veridia/schema';
import type { ArtifactReader } from './artifact-store.ts';
import { reviewReferences, scanSources, type Diagnostic, type FileFacts } from './check-workspace.ts';
import type { UnparsedSource } from './gate-decisions.ts';
import type { GateInputs } from './gate-inputs.ts';
import type { Environment } from './git-settings.ts';
import { OperationError } from './operation-error.ts';
import type { ReviewInput } from './review.ts';
import { readReviewWorkspace } from './review-watch.ts';
import { documentFacts, featureProblems, isPlainRecord, parseArtifact, resolveLine } from './workspace-facts.ts';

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
  async function read<T>(path: string, action: () => Promise<T>) {
    try {
      return await action();
    } catch (cause) {
      if (cause instanceof OperationError) throw cause;
      throw new OperationError('READ_FAILED', `${path} を読み取れません。`, { path }, { cause });
    }
  }
  const { files, walkDiagnostics } = await scanSources({
    read: path => read(path, () => reader.read(path)),
    list: path => read(path, () => reader.list(path)),
    caseVariants: path => read(path, () => reader.caseVariants(path)),
  }, planOnly ? 'plan' : 'review');
  const diagnostics: Diagnostic[] = [...walkDiagnostics];
  const readWatch = await readReviewWorkspace(cwd, env, planOnly, files, diagnostics);
  const questions: GateInputs['questions'][number][] = [];
  const incompleteness: GateInputs['incompleteness'][number][] = [];
  const charters: GateInputs['charters'][number][] = [];
  const decisions: DecisionRecord[] = [];
  let project: GateInputs['project'] | undefined;
  let feature: GateInputs['feature'] | Pick<GateInputs['feature'], 'plan'> | undefined;
  const docs: (FileFacts & { ownerLine: number })[] = [];
  const draftReferences: { id: string; feature: string }[] = [];
  const unparsed: UnparsedSource[] = [];

  for (const input of files) {
    const { path, category, bytes, sha256 } = input;
    function remember(ownerFeatureId: string | null, scope?: unknown) {
      if (category === 'questions' || category === 'incompleteness' || category === 'exploratory') {
        unparsed.push({ path, sha256, category, ownerFeatureId, scope: scope === 'plan' || scope === 'design' ? scope : null });
      }
    }
    const yaml = parseArtifact(category, bytes);
    if (!yaml.ok) {
      remember(null);
      diagnostics.push({ code: 'yaml_syntax', path, pointer: '', line: yaml.line, message: yaml.message });
      continue;
    }
    const { value: raw, lines } = yaml.document;
    const facts = documentFacts(input, raw, lines, planOnly);
    const owner = facts.ownerFeatureId;
    const related = !owner || owner === featureId;
    const scope = isPlainRecord(raw) ? raw.scope : undefined;
    const designOnly = planOnly && (category === 'questions' || category === 'incompleteness') && scope === 'design';
    docs.push({ ...facts, ownerLine: resolveLine(lines, '/feature') });

    function report(problems: readonly SchemaProblem[]) {
      for (const problem of problems) {
        (related ? diagnostics : facts.diagnostics).push({ ...problem, path, line: resolveLine(lines, problem.pointer) });
      }
    }

    function validated<T>(parsed: Parsed<T>) {
      if (parsed.ok) return parsed.value;
      remember(owner, scope);
      if (designOnly && owner === featureId) {
        for (const { id } of facts.definitions) draftReferences.push({ id, feature: owner });
        return;
      }
      report(parsed.problems);
    }

    switch (category) {
      case 'project':
        project = validated(parseProject(raw));
        break;
      case 'features': {
        const planned = parsePlan(raw);
        if (!planned.ok) {
          report(planOnly ? planned.problems : featureProblems(planned, parseDesign(raw)));
          break;
        }
        const plan = planned.value;
        const parsed = parseDesign(raw);
        let design;
        if (planOnly && !parsed.ok) {
          if (!related) break;
          // 設計の別項目を編集中でも、決裁の参照先が削除されたとは限らない。
          for (const { id, kind } of documentFacts(input, raw, lines).definitions) {
            if (kind === 'defeater') draftReferences.push({ id, feature: featureId });
          }
          design = { schemaVersion: plan.schemaVersion };
        } else {
          design = validated(parsed);
        }
        if (related) feature = design ? { path, bytes, plan, design } : { plan };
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

  diagnostics.push(...reviewReferences(docs, featureId));
  if (diagnostics.some(d => d.code === 'duplicate_id' && d.pointer === '/featureId')) feature = undefined;
  if (!feature && !diagnostics.length) {
    const orphan = docs.find(d => d.ownerFeatureId === featureId);
    const message = `機能 ${featureId} が見つかりません`;
    if (!orphan) throw new OperationError('FEATURE_NOT_FOUND', message);
    diagnostics.push({ code: 'undefined_reference', path: orphan.path, pointer: '/feature', line: orphan.ownerLine, message });
  }
  const request = { gate, featureId, diagnostics };
  if (!project || !feature) return { ...request, snapshot: undefined, questions };
  if (!('design' in feature)) {
    return { ...request, snapshot: undefined, questions, partial: { plan: feature.plan, incompleteness } };
  }
  const sources = { project, feature, questions, incompleteness, charters, decisions, draftReferences };
  const { watch, previousWatch } = await readWatch(sources);
  return { ...request, snapshot: { ...sources, watch, unparsed }, previousWatch };
}
