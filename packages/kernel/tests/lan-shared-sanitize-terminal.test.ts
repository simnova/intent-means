import { describe, expect, it } from 'vitest';
// @ts-expect-error root .mjs script has no declaration file
import { sanitizeTerminal } from '../../../scripts/lan-shared.mjs';

describe('sanitizeTerminal (scripts/lan-shared.mjs)', () => {
  it('returns an empty string for null and undefined', () => {
    expect(sanitizeTerminal(null)).toBe('');
    expect(sanitizeTerminal(undefined)).toBe('');
  });

  it('preserves normal text, accents, CJK, and emoji', () => {
    expect(sanitizeTerminal('plain node name')).toBe('plain node name');
    expect(sanitizeTerminal('café — 中文日本語 🎉')).toBe('café — 中文日本語 🎉');
    expect(sanitizeTerminal('\u{1f468}\u200d\u{1f469}\u200d\u{1f467}')).toBe(
      '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}',
    );
  });

  it('replaces C0 controls (except ESC) and DEL with spaces', () => {
    for (let code = 0x00; code <= 0x1f; code += 1) {
      if (code === 0x1b) continue;
      expect(sanitizeTerminal(`a${String.fromCharCode(code)}b`), `U+${code.toString(16)}`).toBe(
        'a b',
      );
    }
    expect(sanitizeTerminal('a\u007fb')).toBe('a b');
  });

  it('removes ESC CSI, OSC, and short escape sequences', () => {
    expect(sanitizeTerminal('a\u001b[2Jb')).toBe('ab');
    expect(sanitizeTerminal('a\u001b[1;31mRED\u001b[0mb')).toBe('aREDb');
    expect(sanitizeTerminal('a\u001b]0;title\u0007b')).toBe('ab');
    expect(sanitizeTerminal('a\u001b]0;title\u001b\\b')).toBe('ab');
    expect(sanitizeTerminal('a\u001b(Bb')).toBe('ab');
    expect(sanitizeTerminal('a\u001b[31')).toBe('a');
  });

  it('removes single-character CSI (U+009B) sequences like ESC [ forms', () => {
    expect(sanitizeTerminal('a\u009b2Jb')).toBe('ab');
    expect(sanitizeTerminal('a\u009b31mb')).toBe('ab');
    expect(sanitizeTerminal('a\u009b?25lb')).toBe('ab');
    expect(sanitizeTerminal('a\u009bJb')).toBe('ab');
    expect(sanitizeTerminal('a\u009b')).toBe('a');
    expect(sanitizeTerminal('a\u009b2')).toBe('a');
  });

  it('removes single-character OSC (U+009D) sequences ended by BEL, ESC \\, or U+009C', () => {
    expect(sanitizeTerminal('a\u009d0;title\u0007b')).toBe('ab');
    expect(sanitizeTerminal('a\u009d8;;https://example.com\u001b\\b')).toBe('ab');
    expect(sanitizeTerminal('a\u009d0;title\u009cb')).toBe('ab');
    expect(sanitizeTerminal('a\u009d0;title')).toBe('a');
  });

  it('replaces other C1 controls (U+0080-U+009F) with a space', () => {
    for (let code = 0x80; code <= 0x9f; code += 1) {
      if (code === 0x9b || code === 0x9d) continue;
      expect(sanitizeTerminal(`a${String.fromCharCode(code)}b`), `U+${code.toString(16)}`).toBe(
        'a b',
      );
    }
  });

  it('removes bidirectional controls U+202A-U+202E and U+2066-U+2069', () => {
    const bidi = [
      '\u202a',
      '\u202b',
      '\u202c',
      '\u202d',
      '\u202e',
      '\u2066',
      '\u2067',
      '\u2068',
      '\u2069',
    ];
    for (const ch of bidi) {
      expect(sanitizeTerminal(`a${ch}b`), `U+${ch.charCodeAt(0).toString(16)}`).toBe('ab');
    }
    expect(sanitizeTerminal('evil\u202e\u009b31mname\u2066')).toBe('evilname');
  });
});
