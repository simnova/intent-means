import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const stylesPath = join(dirname(fileURLToPath(import.meta.url)), '../src/styles.css');
const css = readFileSync(stylesPath, 'utf8');

function parseTokens(source: string): Map<string, string> {
  const rootMatch = /:root\s*\{([^}]*)\}/.exec(source);
  expect(rootMatch, 'styles.css should define tokens under :root').not.toBeNull();
  const body = rootMatch?.[1] ?? '';
  const tokens = new Map<string, string>();
  for (const match of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) {
    const name = match[1];
    const value = match[2]?.trim();
    if (name && value) {
      tokens.set(`--${name}`, value);
    }
  }
  return tokens;
}

const tokens = parseTokens(css);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getRuleBody(selector: string): string {
  // Anchor at a rule boundary so `.kicker` does not match `.card.carbon .kicker`.
  const pattern = new RegExp(`(?:^|[}\\n])\\s*${escapeRegExp(selector)}\\s*\\{([^{}]*)\\}`);
  const match = pattern.exec(css);
  expect(match, `styles.css should define a rule for ${selector}`).not.toBeNull();
  return match?.[1] ?? '';
}

function getDeclaration(body: string, property: string): string {
  const pattern = new RegExp(`(?:^|;)\\s*${escapeRegExp(property)}\\s*:\\s*([^;]+);`);
  const match = pattern.exec(body);
  expect(match, `rule should declare ${property}`).not.toBeNull();
  return match?.[1]?.trim() ?? '';
}

function resolveColor(value: string): string {
  const varMatch = /^var\((--[\w-]+)\)$/.exec(value.trim());
  if (varMatch) {
    const tokenName = varMatch[1];
    expect(tokenName).toBeDefined();
    const resolved = tokens.get(tokenName ?? '');
    expect(resolved, `token ${tokenName} should be defined in :root`).toBeDefined();
    return normalizeHex(resolved ?? '');
  }
  return normalizeHex(value.trim());
}

function normalizeHex(value: string): string {
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(value.trim());
  expect(match, `${value} should be a hex color`).not.toBeNull();
  const hex = (match?.[1] ?? '').toLowerCase();
  if (hex.length === 3) {
    return `#${[...hex].map((char) => char + char).join('')}`;
  }
  return `#${hex}`;
}

function relativeLuminance(hex: string): number {
  const normalized = normalizeHex(hex);
  const channels = [1, 3, 5].map((start) =>
    Number.parseInt(normalized.slice(start, start + 2), 16),
  );
  const linear = channels.map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  const [red = 0, green = 0, blue = 0] = linear;
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastRatio(foreground: string, background: string): number {
  const fgLuminance = relativeLuminance(foreground);
  const bgLuminance = relativeLuminance(background);
  const lighter = Math.max(fgLuminance, bgLuminance);
  const darker = Math.min(fgLuminance, bgLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

function carbonBackground(): string {
  const body = getRuleBody('.card.carbon');
  const background = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+);/.exec(body)?.[1]?.trim() ?? '';
  expect(background, '.card.carbon should declare a background').not.toBe('');
  return resolveColor(background);
}

describe('carbon card contrast (WCAG AA)', () => {
  it('paragraph text inside .card.carbon reaches at least 4.5:1', () => {
    const body = getRuleBody('.card.carbon p');
    const colorValue = getDeclaration(body, 'color');
    const ratio = contrastRatio(resolveColor(colorValue), carbonBackground());
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });

  it('kicker text inside .card.carbon reaches at least 4.5:1', () => {
    const body = getRuleBody('.card.carbon .kicker');
    const colorValue = getDeclaration(body, 'color');
    const ratio = contrastRatio(resolveColor(colorValue), carbonBackground());
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });

  it('carbon rules use existing tokens only, with no green, gradient, or shadows', () => {
    for (const selector of ['.card.carbon p', '.card.carbon .kicker']) {
      const body = getRuleBody(selector);
      const colorValue = getDeclaration(body, 'color');
      expect(colorValue).toMatch(/^var\(--[\w-]+\)$/);
      expect(body).not.toContain('--fi-green');
      expect(body).not.toMatch(/gradient|box-shadow|text-shadow|drop-shadow/);
    }
  });

  it('light-card paragraph and kicker colors are unchanged', () => {
    expect(getDeclaration(getRuleBody('p'), 'color')).toBe('var(--fi-graphite)');
    expect(getDeclaration(getRuleBody('.kicker'), 'color')).toBe('var(--fi-orange-ink)');
  });
});

describe('environment tier label', () => {
  it('exists as a plain mono label separated from the badge that wraps', () => {
    const body = getRuleBody('.environment-tier-label');
    expect(body).toMatch(/font-family:[^;]*monospace/);
    expect(body).toMatch(/margin-left:\s*(?!0(?:px|em|rem)?\s*[;}])[^;]+;/);
    expect(body).toMatch(/overflow-wrap:\s*(anywhere|break-word)/);
    expect(body).not.toMatch(/\bborder\b|\bbackground\b/);
  });
});
