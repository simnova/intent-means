import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const stylesPath = join(dirname(fileURLToPath(import.meta.url)), '../src/styles.css');
const css = readFileSync(stylesPath, 'utf8');

function getFocusRuleBody(selector: string): string {
  const rulePattern = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of css.matchAll(rulePattern)) {
    const selectors = (match[1] ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (selectors.includes(selector)) {
      return match[2] ?? '';
    }
  }
  throw new Error(`No rule found containing selector: ${selector}`);
}

function getDeclaration(body: string, property: string): string {
  const pattern = new RegExp(
    `(?:^|;)\\s*${property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*([^;]+);`,
  );
  const match = pattern.exec(body);
  expect(match, `rule should declare ${property}`).not.toBeNull();
  return match?.[1]?.trim() ?? '';
}

describe('form field focus-visible rings', () => {
  it.each(['input:focus-visible', 'select:focus-visible', 'textarea:focus-visible'])(
    '%s receives the visible orange outline and offset',
    (selector) => {
      const body = getFocusRuleBody(selector);
      expect(getDeclaration(body, 'outline')).toBe('2px solid var(--fi-orange)');
      expect(getDeclaration(body, 'outline-offset')).toBe('2px');
    },
  );

  it('preserves existing interactive controls in the same focus ring rule', () => {
    for (const selector of [
      '.switch:focus-visible',
      'a:focus-visible',
      'button:focus-visible',
      'summary:focus-visible',
    ]) {
      const body = getFocusRuleBody(selector);
      expect(getDeclaration(body, 'outline')).toBe('2px solid var(--fi-orange)');
      expect(getDeclaration(body, 'outline-offset')).toBe('2px');
    }
  });
});
