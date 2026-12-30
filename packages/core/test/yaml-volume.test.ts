import { expect, test } from 'vitest';
import { parseFrontmatterBytes, parseYamlBytes } from '../src/yaml-parser.ts';

const blankLines = '\n'.repeat(130_000);

test('preserves a YAML document with many trailing blank lines', () => {
  const result = parseYamlBytes(Buffer.from(`title: demo\n${blankLines}`));

  expect(result).toEqual({
    ok: true,
    document: {
      value: { title: 'demo' },
      lines: new Map([['', 1], ['/title', 1]]),
    },
  });
});

test('counts blank lines between frontmatter entries from the start of the file', () => {
  const markdown = `---\ntitle: demo\n${blankLines}active: true\n---\nBody\n`;
  const result = parseFrontmatterBytes(Buffer.from(markdown));

  expect(result).toEqual({
    ok: true,
    document: {
      value: { title: 'demo', active: true },
      lines: new Map([['', 2], ['/title', 2], ['/active', 130_003]]),
    },
  });
});

test('reports the first unexpected comma when a sequence has many syntax errors', () => {
  const yaml = `title: demo\nitems: [1,,\n  ${','.repeat(130_000)}]\n`;

  expect(parseYamlBytes(Buffer.from(yaml))).toEqual({
    ok: false,
    line: 2,
    message: 'YAML 構文エラー（UNEXPECTED_TOKEN）',
  });
});

test('preserves nested sequences and source lines across 66 alias expansions', () => {
  const depth = 450;
  const anchors = Array.from({ length: 12 }, (_, i) => {
    const item = i === 0 ? '7' : `*a${i - 1}`;
    return `k${i}: &a${i} ${'['.repeat(depth)}${item}${']'.repeat(depth)}`;
  });
  const result = parseYamlBytes(Buffer.from(anchors.join('\n')));
  expect(result.ok).toBe(true);
  if (!result.ok) return;

  let value = (result.document.value as Record<string, unknown>).k11;
  let levels = 0;
  while (Array.isArray(value) && value.length === 1) {
    value = value[0];
    levels++;
  }
  expect(levels).toBe(12 * depth);
  expect(value).toBe(7);
  const alias = `/k11${'/0'.repeat(depth)}`;
  expect(result.document.lines.get(alias)).toBe(12);
  expect(result.document.lines.get(`${alias}/0`)).toBe(11);
  expect(result.document.lines.get(`/k11${'/0'.repeat(12 * depth)}`)).toBe(1);
});
