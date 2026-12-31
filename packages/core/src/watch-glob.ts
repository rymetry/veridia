import { isNonBlankString } from '@veridia/schema';

type Step = '*' | '**' | (
  (item: string, index: number, next: Set<number>, input: readonly string[]) => void
);

function accepts(input: readonly string[], steps: readonly Step[]): boolean {
  let positions = new Set([0]);
  for (const step of steps) {
    if (typeof step === 'function') {
      const next = new Set<number>();
      for (const index of positions) {
        const item = input[index];
        if (item !== undefined) step(item, index, next, input);
      }
      positions = next;
    } else {
      for (const [index, item] of input.entries()) {
        if (positions.has(index) && (step === '*' || !item.startsWith('.'))) positions.add(index + 1);
      }
    }
  }
  return positions.has(input.length);
}

export function glob(pattern: string) {
  if (typeof pattern !== 'string' || !isNonBlankString(pattern) || pattern.includes('\0')) return;
  const parts = pattern.split('/');
  if (parts.at(-1) === '**') parts.push('*');
  const segments: Step[] = [];
  for (const part of parts) {
    if (part === '**') {
      segments.push(part);
      continue;
    }
    const chars: Step[] = [];
    const tokens = part.match(/\[[^\[\]\\]+\]|\{[^{}]*\}|@\([^()]*\)|[?*+!@]\(|./gsu);
    if (!tokens) return;
    // 選択肢は空文字を許さないため、相対要素になり得るのは最大2トークン。
    let singleDots = 0;
    const explicitDot = tokens[0]!.includes('.');
    for (const token of tokens) {
      if (token === '*') chars.push(token);
      else if (token === '?') chars.push((_, i, next) => next.add(i + 1));
      else if (token.startsWith('[')) {
        if (token === '[!]' || token === '[^]') return;
        let range: RegExp;
        try {
          range = new RegExp(token.replace('[!', '[^'), 'u');
        } catch {
          return;
        }
        if (explicitDot && range.test('.')) singleDots++;
        chars.push((char, i, next) => {
          if (range.test(char)) next.add(i + 1);
        });
      } else {
        const choices = token.startsWith('{') ? token.slice(1, -1).split(',')
          : token.startsWith('@(') ? token.slice(2, -1).split('|') : [token];
        if (token.startsWith('{') && choices.length < 2) return;
        if (token !== '(' && token !== ')' && choices.some((text) => !text || /[{}()\[\]\\*?]/.test(text))) return;
        if (tokens.length === 1 && choices.includes('..')) return;
        if (choices.includes('.')) singleDots++;
        const alternatives = choices.map((text) => [...text]);
        chars.push((_, i, next, name) => {
          for (const text of alternatives) {
            if (text.every((char, offset) => name[i + offset] === char)) next.add(i + text.length);
          }
        });
      }
    }
    if (tokens.length <= 2 && singleDots === tokens.length) return;
    segments.push((name, i, next) => {
      if (name.startsWith('.') && !explicitDot) return;
      if (accepts([...name], chars)) next.add(i + 1);
    });
  }
  return (path: string) => accepts(path.split('/'), segments);
}
