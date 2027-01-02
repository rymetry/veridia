import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { openArtifactReader, type ReviewResult } from '@veridia/core';
import { formatReview } from '../src/review-command.ts';
import { runCli } from '../src/index.ts';
import { contextFor, emptyWorkspace, parseLine, snapshot } from './streams.ts';

vi.mock('@veridia/core', async original => {
  const core = await original<typeof import('@veridia/core')>();
  return { ...core, openArtifactReader: vi.fn(core.openArtifactReader) };
});

const featureId = 'FEAT-order';
const plan = [featureId, '--gate', 'gate1'];
const project = {
  schemaVersion: 1, valueProfile: { impact: { 1: '軽微', 2: '小', 3: '中', 4: '大', 5: '重大' } },
  commonAssumptions: [], allowedEnvironments: [], exitCriteria: [],
};
const feature = {
  schemaVersion: 1, featureId, title: '注文', tailoring: 'light-brief', watchPaths: ['src/**'],
  requirements: [{ id: 'REQ-order', summary: '注文を受け付ける', risk: { impact: 1, probability: 2 } }],
};

async function workspace() {
  const cwd = await emptyWorkspace();
  await mkdir(join(cwd, 'qa/features'), { recursive: true });
  await writeFile(join(cwd, 'qa/project.yaml'), JSON.stringify(project));
  await writeFile(join(cwd, 'qa/features/order.yaml'), JSON.stringify(feature));
  return cwd;
}

async function run(cwd: string, ...args: string[]) {
  const context = contextFor(cwd);
  const code = await runCli(['review', ...args], context);
  expect(context.stderr.text).toBe('');
  return { code, stdout: context.stdout.text };
}

test.each([
  [['--gate=gate1'], /使い方/],
  [[...plan, 'extra'], /使い方/],
  [['REQ-order', '--gate=gate1'], /FEAT-/],
  [[featureId], /^--gate を指定してください。$/],
  [[featureId, '--gate=gate3'], /--gate には gate1 \/ gate2 \/ gate1\+2/],
  [[...plan, '--gate=gate2'], /--gate.*一度だけ/],
  [[...plan, '--audit-summary='], /入力ファイル/],
  [[...plan, '--audit-summary={'], /UTF-8 の JSON/],
  [[...plan, '--audit-summary={}'], /--audit-summary.*role.*、\/iterationCount/],
  [[...plan, '--audit-summary=a.json', '--audit-summary=b.json'], /--audit-summary.*一度だけ/],
  [[...plan, '--scope=FEAT-order'], /Unknown option '--scope'/],
])('rejects invalid review arguments before opening the workspace %j', async (args, message) => {
  const cwd = await emptyWorkspace();
  const { code, stdout } = await run(cwd, ...args, '--json');
  expect({ code, report: parseLine(stdout) }).toStrictEqual({
    code: 2,
    report: {
      ok: false, command: null,
      error: { code: 'USAGE', message: expect.stringMatching(message), details: {} },
    },
  });
  expect(await snapshot(cwd)).toStrictEqual({});
});

test('a missing audit file is an I/O failure', async () => {
  const cwd = await emptyWorkspace();
  const { code, stdout } = await run(cwd, ...plan, '--audit-summary=missing.json', '--json');
  expect({ code, report: parseLine(stdout) }).toStrictEqual({
    code: 3,
    report: {
      ok: false, command: 'review',
      error: { code: 'READ_FAILED', message: '入力ファイルが見つかりません。', details: {} },
    },
  });
  expect(await snapshot(cwd)).toStrictEqual({});
});

async function review(cwd: string, exit: 0 | 1, ...args: string[]) {
  const before = await snapshot(cwd);
  const json = await run(cwd, ...args, '--json');
  const text = await run(cwd, ...args);
  expect([json.code, text.code]).toEqual([exit, exit]);
  expect(json.stdout.split('\n')).toEqual([expect.any(String), '']);
  const report = JSON.parse(json.stdout);
  expect(report).toStrictEqual({ command: 'review', ok: exit === 0, data: expect.any(Object) });
  expect(text.stdout).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/);
  const [summary, ...sections] = text.stdout.trimEnd().split('\n\n');
  expect(summary).toContain(`承認前レビュー　${featureId}　${report.data.gate}　承認用ハッシュ${exit ? '未発行' : '発行済み'}`);
  expect(sections).toHaveLength(Object.keys(report.data).length);
  const materials = Object.fromEntries(sections.map((section) => {
    const [heading, ...lines] = section.split('\n');
    expect(heading).toMatch(/^【[^】]+】\w+$/);
    const content = lines.join('\n');
    const value = JSON.parse(content);
    if (Array.isArray(value) && value.length) expect(content).toMatch(/^\[\n  /);
    return [heading!.split('】')[1], value];
  }));
  expect(materials).toStrictEqual(report.data);
  if (exit === 0) expect(materials.reviewHash).toMatch(/^[a-f0-9]{64}$/);
  else expect(materials).not.toHaveProperty('reviewHash');
  expect(await snapshot(cwd)).toStrictEqual(before);
  return { data: materials, summary };
}

test('reviews a plan with both audit formats and binds independent expectations and rationale', async () => {
  const cwd = await workspace();
  const { data, summary } = await review(cwd, 0, ...plan);
  expect(data).toMatchObject({
    version: 'review-v1', featureId, gate: 'gate1', plan: feature, issues: [], diagnostics: [],
    warnings: [{ code: 'source_incomplete', id: 'REQ-order' }],
  });
  expect(data).not.toHaveProperty('audit');
  expect(summary).toContain('承認を妨げる理由 0 件　正本の診断 0 件　注意 1 件\n注意　source_incomplete　REQ-order');
  expect(summary).toContain('前回との比較　前回なし');
  expect(summary).toContain('証明　不要\nREQ-order　原文　未記録');

  const legacy = {
    inputHashes: data.inputHashes, role: 'redteam-auditor', iterationCount: 2,
    unresolvedFindings: { P0: 0, P1: 0, minor: 1 },
  };
  const extended = {
    ...legacy, independentExpectations: ['注文は1回限り'], rationale: ['規約第2項'],
    discrepancies: ['例外規定なし'], unverified: ['海外発送'],
  };
  const hashes = new Set([data.reviewHash]);
  for (const audit of [
    legacy, extended, { ...extended, independentExpectations: ['2回まで'] }, { ...extended, rationale: ['規約第3項'] },
  ]) {
    const inline = await review(cwd, 0, ...plan, '--audit-summary', '  ' + JSON.stringify(audit));
    expect(inline.data.audit).toStrictEqual(audit);
    hashes.add(inline.data.reviewHash);
    await writeFile(join(cwd, 'audit.json'), JSON.stringify(audit));
    const file = await run(cwd, ...plan, '--audit-summary=audit.json', '--json');
    expect(file.code).toBe(0);
    expect(parseLine(file.stdout).data).toStrictEqual(inline.data);
  }
  expect(hashes.size).toBe(5);
});

test('shows the current answer version on refusal, including legacy answers and history', async () => {
  const cwd = await workspace();
  await mkdir(join(cwd, 'qa/questions'));
  const open = {
    schemaVersion: 1, id: 'Q-pending', feature: featureId, scope: 'plan',
    source: 'undefined_spec', question: '複数購入できるか', status: 'open',
  };
  await writeFile(join(cwd, 'qa/questions/Q-pending.yaml'), JSON.stringify(open));
  const answer = {
    answer: 'はい\n\u001b[31m\u009b\u2028\u2029', rationale: '規約\t第2項',
    decidedBy: '担当者', answeredAt: '2026-02-21T01:02:03Z',
  };
  const answered = { ...open, id: 'Q-limit', question: '上限はあるか', status: 'answered', ...answer };
  const path = 'qa/questions/Q-limit.yaml';
  const digest = (operationId: string | null) => createHash('sha256').update(JSON.stringify([
    'answer-v1', 'Q-limit', answer.answer, answer.rationale, answer.decidedBy, answer.answeredAt, operationId,
  ])).digest('hex');
  const history = [{ ...answer, answerHash: digest(null) }];
  for (const current of [answered, { ...answered, operationId: 'op-new', history }]) {
    await writeFile(join(cwd, path), JSON.stringify(current));
    const { data, summary } = await review(cwd, 1, ...plan);
    expect(data.issues).toStrictEqual([{ code: 'open_question', id: 'Q-pending' }]);
    expect(summary).toContain('要確認　open_question　Q-pending');
    expect(data.questions).toStrictEqual([
      { ...current, path, answerHash: digest('operationId' in current ? current.operationId : null) },
      { ...open, path: 'qa/questions/Q-pending.yaml' },
    ]);
    expect(summary).toContain('Q-limit　"上限はあるか"　回答　"はい\\n\\u001b[31m\\u009b\\u2028\\u2029"　根拠　"規約\\t第2項"');
    expect(summary).toContain('Q-pending　"複数購入できるか"　未裁定');
  }
  await writeFile(join(cwd, 'qa/features/order.yaml'), JSON.stringify({ ...feature, title: '' }));
  const { data } = await review(cwd, 1, ...plan);
  expect(data.diagnostics).toMatchObject([{ code: 'invalid_value', pointer: '/title' }]);
  expect(data).not.toHaveProperty('plan');
  expect(data.questions[0]).toStrictEqual({
    ...answered, path, operationId: 'op-new', history, answerHash: digest('op-new'),
  });
});

test('shows the prerequisite, original wording and non-Git comparison for a design review', async () => {
  const cwd = await workspace();
  const source = { ref: '注文規約', version: 'v2', text: '一度に3点まで注文できる' };
  await writeFile(join(cwd, 'qa/features/order.yaml'), JSON.stringify({
    ...feature, requirements: [{ ...feature.requirements[0], source }],
  }));
  const { data } = await review(cwd, 0, ...plan);
  const design = [featureId, '--gate=gate2'];
  const missing = await review(cwd, 1, ...design);
  expect(missing.data.issues).toStrictEqual([{ code: 'gate1_required' }]);
  expect(missing.summary).toContain('要確認　gate1_required\n');
  await mkdir(join(cwd, 'qa/decisions'));
  const decision = {
    schemaVersion: 1, id: 'GATE1-order', gate: 'gate1', feature: featureId, outcome: 'approved',
    decidedBy: '責任者', decidedAt: '2026-03-01T00:00:00Z', inputHashes: data.inputHashes, formalTargets: [],
  };
  await writeFile(join(cwd, 'qa/decisions/GATE1-order.yaml'), JSON.stringify(decision));
  const ready = await review(cwd, 0, ...design);
  expect(ready.data).toMatchObject({
    gate: 'gate2', prerequisiteDecisionId: decision.id, previous: { gate1: { validity: 'valid', decision } },
    watch: { ok: true, matches: [], baseline: { method: 'raw', previousPaths: [], currentPaths: ['src/**'] } },
    evidence: { calculations: 'unverified', assumptions: 'not_recorded' },
  });
  expect(ready.summary).toContain('対応　未記録\n計算　未確認\n仮定　未記録\n原文にない点　未確認\n反例　未確認');
  expect(ready.summary).toContain('コードの比較　非 Git の生バイト\nREQ-order　原文　"一度に3点まで注文できる"');
});

test('shows disconnected proof and recorded interpretation without issuing a hash', async () => {
  const cwd = await workspace();
  const source = { ref: '注文規約', version: 'v2', text: '一度に3点まで注文できる' };
  const requirements = ['REQ-order'];
  const allocation = { formalZ3Mr: true, shiftLeftTarget: 'pbt', systemVerification: ['contract'] };
  const rule = { id: 'RULE-order', requirements, basis: '解釈' };
  await writeFile(join(cwd, 'qa/features/order.yaml'), JSON.stringify({
    ...feature, requirements: [{ ...feature.requirements[0], source, allocation }],
    formalTargets: [{ modelId: 'MODEL-order', functionId: 'limit', requirements, policy: 'diagnostic' }],
    designModes: [{ mode: 'formal-z3-mr', id: 'MODEL-order', requirements, risks: ['RISK-REQ-order'] }],
    formalModel: { functions: { limit: { requirements, rules: [rule] } } },
  }));
  const { data, summary } = await review(cwd, 1, featureId, '--gate=gate1+2');
  expect(data.issues).toStrictEqual([{ code: 'proof_required' }]);
  expect(data.proof).toStrictEqual({ status: 'disconnected' });
  expect(data.evidence.links).toStrictEqual([{ ...rule, kind: 'rule', basis: 'interpretation', questions: 'not_recorded', function: { id: 'limit', requirements } }]);
  expect(summary).toContain('証明　未接続');
  expect(summary).toContain('rule　RULE-order　解釈');
  expect(summary!.indexOf('Anchor の目安')).toBeLessThan(summary!.indexOf('MR の目安'));
  expect(summary).toContain('Anchor の目安は2点以上です。不足の理由と残るリスクを確認してください。');
  expect(summary).toContain('MR の目安は3本以上です。不足の理由と残るリスクを確認してください。');
  expect(summary).toContain('計算　未確認\n仮定　未記録');
});

test('labels Git comparisons and distinguishes a valid proof from an incomplete proof', () => {
  const digest = '1'.repeat(64);
  const data: ReviewResult = {
    featureId, version: 'review-v1', gate: 'gate1+2', issues: [], warnings: [], guidance: [], diagnostics: [],
    watch: { ok: true, matches: [], baseline: { method: 'git', previousPaths: [], currentPaths: ['src/**'], digest: '2'.repeat(64) } },
    inputHashes: {}, questions: [], audit: undefined,
  };
  const complete = formatReview({ ...data, proof: { status: 'valid', digest } });
  expect(complete).toContain('証明　有効\nコードの比較　Git 保存形式');
  expect(complete).toContain(digest);
  expect(complete).toContain('2'.repeat(64));
  expect(formatReview({ ...data, proof: { status: 'incomplete' } })).toContain('証明　不完全\n');
});

test('keeps the error envelope for an unreadable decision after a readable answer', async () => {
  const cwd = await workspace();
  const path = 'qa/decisions/GATE1-old.yaml';
  await mkdir(join(cwd, 'qa/questions'));
  await mkdir(join(cwd, 'qa/decisions'));
  await writeFile(join(cwd, path), 'draft');
  await writeFile(join(cwd, 'qa/questions/Q-order.yaml'), JSON.stringify({
    schemaVersion: 1, id: 'Q-order', feature: featureId, scope: 'plan', source: 'undefined_spec', question: '受付可否',
    status: 'answered', answer: '可', rationale: '契約', decidedBy: '担当者', answeredAt: '2026-02-21T01:02:03Z',
  }));
  const before = await snapshot(cwd);
  const reader = await openArtifactReader(cwd);
  vi.mocked(openArtifactReader).mockResolvedValueOnce({
    ...reader,
    async read(file) {
      if (file === path) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return reader.read(file);
    },
  });
  const result = await run(cwd, ...plan, '--json');
  expect(result.code).toBe(3);
  expect(parseLine(result.stdout)).toStrictEqual({
    command: 'review', ok: false, error: { code: 'READ_FAILED', message: 'qa/decisions/GATE1-old.yaml を読み取れません。', details: { path } },
  });
  expect(await snapshot(cwd)).toStrictEqual(before);
});

test('displays the full pricing evidence, fixed status labels and previous issues', () => {
  const evidence = {
    links: [{ kind: 'rule', id: 'RULE-fee', basis: 'explicit', questions: [], requirements: ['REQ-order'] }],
    calculations: [{
      functionId: 'fee', input: ['101'], expansion: 'floor(101 × 0.95)',
      intermediateValues: [{ expression: '101 × 0.95', value: '95.95' }],
      rounding: [{ at: '95.95', target: '残額', order: '送料加算前', direction: '切り捨て' }],
      result: '95', alternatives: [{ assumption: '切り上げ', result: '96', difference: '1' }],
    }],
    assumptions: ['割引率は5%'], omissions: ['丸め方向の指定なし'], counterexamples: ['端数あり'],
  } as const;
  const result: ReviewResult = {
    featureId, version: 'review-v1', gate: 'gate1+2', issues: [], warnings: [], guidance: [], diagnostics: [],
    inputHashes: {}, questions: [], audit: undefined, evidence,
    previous: { gate1: { validity: 'stale', issues: [
      { code: 'inputs_changed' }, { code: 'undefined_reference', id: 'Q-past' },
    ] } },
    comparison: { inputs: 'unavailable', policies: [{ decisionId: 'GATE1-a', changes: 'unavailable' }] },
  };
  const text = formatReview(result);
  expect(text).toContain(JSON.stringify(evidence, null, 2));
  expect(text).toContain('rule　RULE-fee　明記');
  expect(text).toContain('前回のgate1　失効\n前回のgate1　inputs_changed\n前回のgate1　undefined_reference　Q-past\n');
  expect(text).toContain('前回との比較　旧正本の内容は比較不能\nGATE1-a　旧方針は比較不能');
  expect(formatReview({ ...result, comparison: { inputs: 'conflict', policies: [] } })).toContain('前回との比較　決裁競合');
});

test.each([
  ['valid', '有効'], ['none', '前回なし'], ['invalid', '無効'], ['unverified', '未確認'],
] as const)('labels a previous %s decision without claiming a known policy is unavailable', (validity, label) => {
  const data: ReviewResult = {
    featureId, version: 'review-v1', gate: 'gate1', issues: [], warnings: [], guidance: [], diagnostics: [],
    inputHashes: {}, questions: [], audit: undefined,
    previous: { gate1: { validity, issues: [] } },
    comparison: { inputs: 'match', policies: [{ decisionId: 'GATE1-past', changes: [] }] },
  };
  const text = formatReview(data);
  expect(text).toContain('前回のgate1　' + label);
  expect(text).toContain('前回との比較　入力識別値が一致');
  expect(text).not.toContain('旧方針は比較不能');
});

test.each([
  ['P0', '"P0":1e-324', '/unresolvedFindings/P0'],
  ['P1', '"P1":1e-324', '/unresolvedFindings/P1'],
  ['minor', '"minor":2.00000000000000001', '/unresolvedFindings/minor'],
  ['iterationCount', '"iterationCount":2.00000000000000001', '/iterationCount'],
] as const)('rejects non-integer %s rounded by JSON.parse in inline and file --audit-summary', async (field, entry, pointer) => {
  const cwd = await workspace();
  const { data } = await review(cwd, 0, ...plan);
  const json = `{"role":"redteam-auditor","iterationCount":2,"inputHashes":${JSON.stringify(data.inputHashes)},"unresolvedFindings":{"P0":0,"P1":0,"minor":0}}`
    .replace(field === 'iterationCount' ? '"iterationCount":2' : `"${field}":0`, entry);
  const inline = await run(cwd, ...plan, '--audit-summary', json, '--json');
  expect({ code: inline.code, report: parseLine(inline.stdout) }).toStrictEqual({
    code: 2,
    report: {
      ok: false, command: null,
      error: { code: 'USAGE', message: expect.stringContaining(pointer), details: {} },
    },
  });
  await writeFile(join(cwd, 'audit.json'), json);
  const fromFile = await run(cwd, ...plan, '--audit-summary=audit.json', '--json');
  expect({ code: fromFile.code, report: parseLine(fromFile.stdout) }).toStrictEqual({
    code: 2,
    report: {
      ok: false, command: null,
      error: { code: 'USAGE', message: expect.stringContaining(pointer), details: {} },
    },
  });
});

test('accepts exact integer representations in --audit-summary', async () => {
  const cwd = await workspace();
  const { data } = await review(cwd, 0, ...plan);
  const exact = `{"role":"redteam-auditor","iterationCount":2e0,"inputHashes":${JSON.stringify(data.inputHashes)},"unresolvedFindings":{"P0":0.0,"P1":0,"minor":1e1}}`;
  const inline = await review(cwd, 0, ...plan, '--audit-summary', exact);
  expect(inline.data.audit).toStrictEqual({
    role: 'redteam-auditor', iterationCount: 2, inputHashes: data.inputHashes,
    unresolvedFindings: { P0: 0, P1: 0, minor: 10 },
  });
});
