import { calculateReview, OperationError, readReviewInput, type ReviewResult } from '@veridia/core';
import { GATE_KINDS, isValidId, parseDecisionAudit } from '@veridia/schema';
import { defineCommand, type CliContext } from './command.ts';
import { sanitizeTextField } from './format-output.ts';
import { readJsonInput } from './json-input.ts';

async function readAudit(context: CliContext, source: string | undefined) {
  if (source === undefined) return;
  const input = source.trimStart().startsWith('{') ? { inline: source } : { file: source };
  const parsed = parseDecisionAudit(await readJsonInput(context, input, { strictInteger: true }));
  if (!parsed.ok) {
    const problems = parsed.problems.map(({ pointer, message }) => `${pointer} ${message}`).join('、');
    throw new OperationError('USAGE', `--audit-summary が不正です。${sanitizeTextField(problems)}`);
  }
  return parsed.value;
}

const sections: Record<keyof ReviewResult, string> = {
  featureId: '機能 ID',
  gate: '対象ゲート',
  issues: '承認を妨げる理由',
  diagnostics: '正本の診断',
  warnings: '注意',
  guidance: '確認の目安',
  plan: '計画・要求・リスク',
  questions: '質問・回答と現在の版',
  incompleteness: '保証範囲外と再検討期限',
  design: '設計',
  charters: '探索チャーター',
  formalTargets: '形式化対象と保証方針',
  defeaterRequirements: '反証の検討が必要な要求',
  combinedAllowed: '一括承認の可否',
  proofRequired: '証明の要否',
  proof: '証明',
  evidence: '明記と解釈・計算過程・代替案・反例',
  auditRequired: '監査の要否',
  audit: '監査要約',
  watch: 'コードの比較方式・監視範囲・識別値',
  prerequisiteDecisionId: '前提決裁 ID',
  previous: '前回の決裁と有効性',
  previousPlans: '過去の計画承認',
  comparison: '前回との比較',
  project: 'プロジェクト設定',
  inputHashes: '入力の識別値',
  version: 'レビュー形式',
  reviewHash: '承認用ハッシュ',
};

export function formatReview(data: ReviewResult) {
  const summary = [
    `承認前レビュー　${data.featureId}　${data.gate}　承認用ハッシュ${data.reviewHash ? '発行済み' : '未発行'}`,
    `承認を妨げる理由 ${data.issues.length} 件　正本の診断 ${data.diagnostics.length} 件　注意 ${data.warnings.length} 件`,
  ];
  function appendIssue(label: string, { code, id }: ReviewResult['issues'][number]) {
    summary.push(id ? `${label}　${code}　${id}` : `${label}　${code}`);
  }
  for (const [label, entries] of [['要確認', data.issues], ['注意', data.warnings]] as const) {
    for (const issue of entries) appendIssue(label, issue);
  }
  if (data.proof) {
    const status = { not_required: '不要', disconnected: '未接続', incomplete: '不完全', valid: '有効' };
    summary.push(`証明　${status[data.proof.status]}`);
  }
  if (data.watch?.ok) {
    summary.push(`コードの比較　${data.watch.baseline.method === 'git' ? 'Git 保存形式' : '非 Git の生バイト'}`);
  }
  for (const { id, source } of data.plan?.requirements ?? []) {
    summary.push(`${id}　原文　${JSON.stringify(source?.text) ?? '未記録'}`);
  }
  for (const question of data.questions) {
    const answer = question.status === 'answered'
      ? `回答　${JSON.stringify(question.answer)}　根拠　${JSON.stringify(question.rationale)}` : '未裁定';
    summary.push(`${question.id}　${JSON.stringify(question.question)}　${answer}`);
  }
  if (data.previous) {
    const status = { none: '前回なし', valid: '有効', unverified: '未確認', invalid: '無効', stale: '失効' };
    for (const [gate, result] of Object.entries(data.previous)) {
      summary.push(`前回の${gate}　${status[result.validity]}`);
      for (const issue of result.issues) appendIssue(`前回の${gate}`, issue);
    }
  }
  if (data.comparison) {
    const inputs = { none: '前回なし', match: '入力識別値が一致', conflict: '決裁競合', unavailable: '旧正本の内容は比較不能' };
    summary.push(`前回との比較　${inputs[data.comparison.inputs]}`);
    for (const { decisionId, changes } of data.comparison.policies) {
      if (changes === 'unavailable') summary.push(`${decisionId}　旧方針は比較不能`);
    }
  }
  for (const guide of data.guidance) {
    const threshold = guide === 'few_anchors' ? 'Anchor の目安は2点以上' : 'MR の目安は3本以上';
    summary.push(threshold + 'です。不足の理由と残るリスクを確認してください。');
  }
  const labels = { explicit: '明記', interpretation: '解釈', unverified: '未確認', not_recorded: '未記録' };
  const links = data.evidence?.links;
  if (links && typeof links !== 'string') {
    for (const { kind, id, basis } of links) summary.push(`${kind}　${id}　${labels[basis]}`);
  }
  if (data.evidence) {
    const fields = { links: '対応', calculations: '計算', assumptions: '仮定', omissions: '原文にない点', counterexamples: '反例' };
    for (const [key, label] of Object.entries(fields)) {
      const value = data.evidence[key as keyof typeof fields];
      if (typeof value === 'string') summary.push(`${label}　${labels[value]}`);
    }
  }
  const parts = [summary.map(sanitizeTextField).join('\n')];
  for (const [key, label] of Object.entries(sections)) {
    const value = data[key as keyof ReviewResult];
    if (value === undefined) continue;
    const text = JSON.stringify(value, null, 2).split('\n').map(sanitizeTextField).join('\n');
    parts.push(`【${label}】${key}\n${text}`);
  }
  return parts.join('\n\n');
}

export const reviewCommand = defineCommand({
  name: 'review',
  positional: 'required',
  access: 'read',
  options: {
    gate: { type: 'string', required: true },
    'audit-summary': { type: 'string' },
  },
  async prepare(context, { positional: featureId, options }) {
    if (!isValidId(featureId, 'feature')) {
      throw new OperationError('USAGE', '機能 ID には有効な FEAT-* の ID を指定してください。');
    }
    const gate = GATE_KINDS.find((name) => name === options.gate);
    if (!gate) throw new OperationError('USAGE', `--gate には ${GATE_KINDS.join(' / ')} を指定してください。`);
    const audit = await readAudit(context, options['audit-summary']);
    return async (reader) => {
      const { cwd, env, now } = context;
      const input = await readReviewInput(reader, { cwd, env, featureId, gate });
      const data = calculateReview(input, now().getTime(), audit);
      return { exitCode: data.reviewHash === undefined ? 1 : 0, data, text: formatReview(data) };
    };
  },
});
