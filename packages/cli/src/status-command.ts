import {
  queryWorkspaceStatus,
  type FeatureStatus,
  type GateStatus,
  type RiskCounts,
} from '@veridia/core';
import type { Command } from './command.ts';
import { formatWarning, sanitizeTextField } from './format-output.ts';

function formatRisks({ High, Medium, Low }: RiskCounts): string {
  return `high=${High} medium=${Medium} low=${Low}`;
}

function formatGate({ validity, recorded: { approved, rejected } }: GateStatus): string {
  return `${validity}(approved=${approved},rejected=${rejected})`;
}

function formatFeature(feature: FeatureStatus): string {
  const { featureId, path, title, tailoring, risks, openQuestions, decisions } = feature;
  return [
    '機能',
    featureId,
    path,
    `title=${title ?? '-'}`,
    `tailoring=${tailoring ?? '-'}`,
    formatRisks(risks),
    `openQuestions=${openQuestions}`,
    `gate1=${formatGate(decisions.gate1)} gate2=${formatGate(decisions.gate2)} gate1+2=${formatGate(decisions['gate1+2'])}`,
  ].map(sanitizeTextField).join('\t');
}

export const statusCommand: Command = async ({ cwd, env, now }) => {
  const data = await queryWorkspaceStatus(cwd, { now: now(), env });
  const { project, features, diagnosticsCount, unparsedFiles, risks, openQuestions, warnings } = data;
  const summary =
    `project=${project} features=${features.length} diagnostics=${diagnosticsCount} unparsed=${unparsedFiles} ` +
    `${formatRisks(risks)} openQuestions=${openQuestions} warnings=${warnings.length}`;
  return {
    exitCode: 0,
    data,
    text: [
      `集計\t${sanitizeTextField(summary)}`,
      ...features.map(formatFeature),
      ...warnings.map(formatWarning),
    ].join('\n'),
  };
};
