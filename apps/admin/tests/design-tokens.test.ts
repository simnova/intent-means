import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const stylesCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../src/styles.css'),
  'utf8',
);

type CssDeclaration = {
  property: string;
  value: string;
};

type CssRule = {
  selectors: string[];
  declarations: CssDeclaration[];
};

const SIGNAL_GREEN_ALLOWLIST = ['.card.green', '.stamp', '.swatch.green'] as const;

const SIGNAL_GREEN_VAR = /var\(\s*--fi-green(?:-wash)?\s*(?:,|\))/i;

const RAW_SIGNAL_GREEN = [
  { token: '--fi-green', value: '#0e7a4b' },
  { token: '--fi-green-wash', value: '#e2f3eb' },
] as const;

function stripCssComments(css: string): string {
  let result = '';
  let quote: string | null = null;
  let escaped = false;
  for (let index = 0; index < css.length; index += 1) {
    const char = css.charAt(index);
    if (quote !== null) {
      result += char;
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      result += char;
      continue;
    }
    if (char === '/' && css.charAt(index + 1) === '*') {
      const end = css.indexOf('*/', index + 2);
      result += ' ';
      if (end === -1) {
        break;
      }
      index = end + 1;
      continue;
    }
    result += char;
  }
  return result;
}

function findMatchingBrace(css: string, openIndex: number): number {
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let index = openIndex; index < css.length; index += 1) {
    const char = css.charAt(index);
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote: string | null = null;
  let escaped = false;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '(') {
      parenDepth += 1;
    } else if (char === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
    } else if (char === '[') {
      bracketDepth += 1;
    } else if (char === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (char === separator && parenDepth === 0 && bracketDepth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function normalizeSelector(selector: string): string {
  return selector.replace(/\s+/g, ' ').trim();
}

function parseDeclarations(body: string): CssDeclaration[] {
  const declarations: CssDeclaration[] = [];
  for (const part of splitTopLevel(body, ';')) {
    const colon = part.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    const property = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim();
    if (property !== '' && value !== '') {
      declarations.push({ property, value });
    }
  }
  return declarations;
}

function parseRuleList(css: string): CssRule[] {
  const rules: CssRule[] = [];
  let index = 0;
  while (index < css.length) {
    while (index < css.length && /[\s;]/.test(css.charAt(index))) {
      index += 1;
    }
    if (index >= css.length) {
      break;
    }

    const preludeStart = index;
    let quote: string | null = null;
    let escaped = false;
    let parenDepth = 0;
    let braceIndex = -1;
    let semicolonIndex = -1;
    for (let cursor = index; cursor < css.length; cursor += 1) {
      const char = css.charAt(cursor);
      if (quote !== null) {
        if (escaped) {
          escaped = false;
        } else if (char === '\\') {
          escaped = true;
        } else if (char === quote) {
          quote = null;
        }
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '(') {
        parenDepth += 1;
      } else if (char === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (parenDepth === 0 && char === '{') {
        braceIndex = cursor;
        break;
      } else if (parenDepth === 0 && char === ';') {
        semicolonIndex = cursor;
        break;
      }
    }
    if (semicolonIndex !== -1) {
      index = semicolonIndex + 1;
      continue;
    }
    if (braceIndex === -1) {
      break;
    }

    const prelude = css.slice(preludeStart, braceIndex).trim();
    const closeIndex = findMatchingBrace(css, braceIndex);
    if (closeIndex === -1) {
      break;
    }
    const body = css.slice(braceIndex + 1, closeIndex);
    index = closeIndex + 1;
    if (prelude === '') {
      continue;
    }

    if (prelude.startsWith('@')) {
      // Grouping at-rules such as @media contain nested style rules, which
      // must be checked like top-level rules. Other block at-rules either
      // nest rules or hold declarations.
      if (body.includes('{')) {
        rules.push(...parseRuleList(body));
      } else {
        rules.push({
          selectors: [normalizeSelector(prelude)],
          declarations: parseDeclarations(body),
        });
      }
      continue;
    }

    rules.push({
      selectors: splitTopLevel(prelude, ',').map(normalizeSelector).filter(Boolean),
      declarations: parseDeclarations(body),
    });
  }
  return rules;
}

function parseCssRules(css: string): CssRule[] {
  return parseRuleList(stripCssComments(css));
}

function signalGreenViolations(css: string): string[] {
  const found = new Set<string>();
  for (const rule of parseCssRules(css)) {
    if (!rule.declarations.some((declaration) => SIGNAL_GREEN_VAR.test(declaration.value))) {
      continue;
    }
    for (const selector of rule.selectors) {
      found.add(selector);
    }
  }

  const violations: string[] = [];
  const allowlist: readonly string[] = SIGNAL_GREEN_ALLOWLIST;
  for (const selector of found) {
    if (!allowlist.includes(selector)) {
      violations.push(`Unexpected Signal Green selector: ${selector}`);
    }
  }
  for (const selector of SIGNAL_GREEN_ALLOWLIST) {
    if (!found.has(selector)) {
      violations.push(`Missing expected Signal Green selector: ${selector}`);
    }
  }
  return violations;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rawSignalGreenViolations(css: string): string[] {
  const violations: string[] = [];
  for (const rule of parseCssRules(css)) {
    for (const declaration of rule.declarations) {
      for (const { token, value } of RAW_SIGNAL_GREEN) {
        if (!new RegExp(escapeRegExp(value), 'i').test(declaration.value)) {
          continue;
        }
        const inRootTokenDefinition =
          rule.selectors.includes(':root') && declaration.property === token;
        if (inRootTokenDefinition) {
          continue;
        }
        for (const selector of rule.selectors) {
          violations.push(
            `Raw Signal Green value ${value} in ${selector} (${declaration.property}); ` +
              `use var(${token})`,
          );
        }
      }
    }
  }
  return [...new Set(violations)];
}

function unsealedViolations(css: string): string[] {
  const rules = parseCssRules(css).filter((rule) => rule.selectors.includes('.unsealed'));
  if (rules.length === 0) {
    return ['.unsealed rule is missing'];
  }

  const violations: string[] = [];
  let hasDashedBorder = false;
  let hasTransparentBackground = false;
  for (const rule of rules) {
    for (const declaration of rule.declarations) {
      const { property, value } = declaration;
      if (
        property === 'border' ||
        property === 'border-style' ||
        /^border-(?:top|right|bottom|left)-style$/.test(property)
      ) {
        hasDashedBorder = /\bdashed\b/i.test(value);
      }
      if (property === 'background' || property === 'background-color') {
        hasTransparentBackground = /\btransparent\b/i.test(value);
      }
      if (SIGNAL_GREEN_VAR.test(value) || /#0e7a4b|#e2f3eb/i.test(value)) {
        violations.push('.unsealed uses Signal Green');
      }
    }
  }
  if (!hasDashedBorder) {
    violations.push('.unsealed does not have a dashed border');
  }
  if (!hasTransparentBackground) {
    violations.push('.unsealed does not have a transparent background');
  }
  return [...new Set(violations)];
}

function antiSlopViolations(css: string): string[] {
  const violations: string[] = [];
  const gradientPattern =
    /(repeating-(?:linear|radial|conic)-gradient|(?:linear|radial|conic)-gradient)\s*\(/gi;
  for (const rule of parseCssRules(css)) {
    for (const selector of rule.selectors) {
      for (const declaration of rule.declarations) {
        gradientPattern.lastIndex = 0;
        let match: RegExpExecArray | null = gradientPattern.exec(declaration.value);
        while (match !== null) {
          const fn = (match[1] ?? '').toLowerCase();
          const isVernierTicks = fn === 'repeating-linear-gradient' && selector === '.vernier';
          if (!isVernierTicks) {
            violations.push(`Forbidden ${fn} in ${selector}`);
          }
          match = gradientPattern.exec(declaration.value);
        }
        if (
          declaration.property === 'backdrop-filter' ||
          declaration.property === '-webkit-backdrop-filter'
        ) {
          violations.push(`Forbidden backdrop-filter in ${selector}`);
        }
        if (/\bblur\s*\(/i.test(declaration.value)) {
          violations.push(`Forbidden blur() in ${selector}`);
        }
        if (
          declaration.property === 'box-shadow' ||
          declaration.property === '-webkit-box-shadow'
        ) {
          violations.push(`Forbidden box-shadow in ${selector}`);
        }
        if (declaration.property === 'text-shadow') {
          violations.push(`Forbidden text-shadow in ${selector}`);
        }
      }
    }
  }
  return [...new Set(violations)];
}

describe('admin design tokens', () => {
  it('uses Signal Green only in the allowlisted selectors', () => {
    expect(signalGreenViolations(stylesCss)).toEqual([]);
  });

  it('uses the raw Signal Green values only in their :root definitions', () => {
    expect(rawSignalGreenViolations(stylesCss)).toEqual([]);
  });

  it('keeps .unsealed dashed, transparent, and free of Signal Green', () => {
    expect(unsealedViolations(stylesCss)).toEqual([]);
  });

  it('has no decorative styling except the .vernier ruler ticks', () => {
    expect(antiSlopViolations(stylesCss)).toEqual([]);
  });
});

describe('design-token helpers fail on bad samples', () => {
  it('names an unexpected Signal Green selector', () => {
    const violations = signalGreenViolations('.banner { color: var(--fi-green); }');
    expect(violations.join('\n')).toContain('.banner');
  });

  it('catches Signal Green nested in @media', () => {
    const css = '@media (max-width: 600px) { .banner { background: var(--fi-green-wash); } }';
    expect(signalGreenViolations(css).join('\n')).toContain('.banner');
  });

  it('passes when Signal Green is used only by the allowlisted selectors', () => {
    const css = [
      '.card.green { border-color: var(--fi-green); }',
      '.stamp { color: var(--fi-green); background: var(--fi-green-wash); }',
      '.swatch.green { background: var(--fi-green); }',
    ].join('\n');
    expect(signalGreenViolations(css)).toEqual([]);
  });

  it('rejects Signal Green or green-wash on .review-surface-badge.headset-worn', () => {
    const green = signalGreenViolations(
      '.review-surface-badge.headset-worn { border: 2px solid var(--fi-green); color: var(--fi-green); }',
    );
    const greenWash = signalGreenViolations(
      '.review-surface-badge.headset-worn { background: var(--fi-green-wash); }',
    );
    expect(green.join('\n')).toContain('.review-surface-badge.headset-worn');
    expect(greenWash.join('\n')).toContain('.review-surface-badge.headset-worn');
  });

  it('fails when a raw Signal Green value bypasses the token', () => {
    const violations = rawSignalGreenViolations('.card { border-color: #0E7A4B; }');
    expect(violations.join('\n')).toContain('.card');
    expect(violations.join('\n')).toContain('#0e7a4b');
    expect(rawSignalGreenViolations('.card { background: #e2f3eb; }').join('\n')).toContain(
      '#e2f3eb',
    );
  });

  it('passes when raw values appear only in their :root definitions', () => {
    const css = ':root { --fi-green: #0e7a4b; --fi-green-wash: #E2F3EB; }';
    expect(rawSignalGreenViolations(css)).toEqual([]);
  });

  it('fails when .unsealed uses Signal Green', () => {
    const violations = unsealedViolations('.unsealed { color: var(--fi-green); }');
    expect(violations.join('\n')).toContain('.unsealed');
    expect(violations.join('\n')).toContain('Signal Green');
    expect(violations.join('\n')).toContain('dashed');
    expect(violations.join('\n')).toContain('transparent');
  });

  it('passes for a dashed, transparent .unsealed', () => {
    const css = '.unsealed { border: 1px dashed red; background: transparent; }';
    expect(unsealedViolations(css)).toEqual([]);
  });

  it('fails on box-shadow', () => {
    const violations = antiSlopViolations('.card { box-shadow: 0 0 8px red; }');
    expect(violations.join('\n')).toContain('.card');
    expect(violations.join('\n')).toContain('box-shadow');
  });

  it('fails on each forbidden decorative pattern', () => {
    const samples = [
      '.card { background: linear-gradient(red, blue); }',
      '.card { background: radial-gradient(red, blue); }',
      '.card { background: conic-gradient(red, blue); }',
      '.card { backdrop-filter: blur(4px); }',
      '.card { filter: blur(4px); }',
      '.card { text-shadow: 0 0 8px red; }',
    ];
    for (const sample of samples) {
      expect(antiSlopViolations(sample).join('\n'), sample).toContain('.card');
    }
  });

  it('allows only the .vernier repeating-linear-gradient ticks', () => {
    const ticks =
      '.vernier { background: repeating-linear-gradient(90deg, red 0 1px, transparent 1px 8px); }';
    expect(antiSlopViolations(ticks)).toEqual([]);
    expect(
      antiSlopViolations('.card { background: repeating-linear-gradient(90deg, red, blue); }').join(
        '\n',
      ),
    ).toContain('.card');
    expect(
      antiSlopViolations('.vernier { background: linear-gradient(red, blue); }').join('\n'),
    ).toContain('.vernier');
  });

  it('catches decorative styling nested in @media', () => {
    const css = '@media (max-width: 600px) { .card { box-shadow: 0 0 8px red; } }';
    expect(antiSlopViolations(css).join('\n')).toContain('.card');
  });

  it('ignores CSS comments', () => {
    const css = [
      '/* .banner { color: var(--fi-green); box-shadow: 0 0 8px red; } #0e7a4b */',
      '.card.green { border-color: var(--fi-green); }',
    ].join('\n');
    expect(signalGreenViolations(css).join('\n')).not.toContain('.banner');
    expect(rawSignalGreenViolations(css)).toEqual([]);
    expect(antiSlopViolations(css)).toEqual([]);
  });
});
