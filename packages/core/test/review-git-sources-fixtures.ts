import { question } from './gate-fixtures.ts';

export const code = { 'src/a.ts': 'a', 'src/b.ts': 'b' };
export const openQuestion = JSON.stringify({
  schemaVersion: 1, id: 'Q-open', feature: question.feature, scope: 'plan',
  source: 'undefined_spec', question: '注文を中止できるか', status: 'open',
});
export const separate = (path: string) => ({
  code: 'unexpected_file', path, pointer: '', line: null, message: '別の Git リポジトリにある正本は確認できません',
});
export const unknown = {
  code: 'unexpected_file', path: 'qa', pointer: '', line: null, message: 'Git の追跡状態を確認できません',
};
