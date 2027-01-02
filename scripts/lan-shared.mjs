/**
 * Shared helpers for the standalone LAN CLI scripts in this directory.
 *
 * Several scripts need identical terminal-sanitization and TLS certificate
 * helpers. They live here once instead of being copy-pasted into every
 * script, which keeps the copies from drifting apart.
 */

import { createHash } from 'node:crypto';

// Patterns such as /\/+$/ rescan a long run of the character from every start
// position, so a crafted value can hold a script up. These read each character
// at most once. packages/kernel/src/trim-chars.ts has the same helpers.
export function trimEndChars(text, chars) {
  let end = text.length;
  while (end > 0 && chars.includes(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

export function trimChars(text, chars) {
  let start = 0;
  while (start < text.length && chars.includes(text.charAt(start))) start += 1;
  return trimEndChars(text.slice(start), chars);
}

// ---------------------------------------------------------------------------
// TLS certificate helpers (pure; exported for tests)
// ---------------------------------------------------------------------------

/** Decode compact base64url (no padding) into a Buffer. */
export function base64UrlToBuffer(input) {
  let normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  while (normalized.length % 4 !== 0) {
    normalized += '=';
  }
  return Buffer.from(normalized, 'base64');
}

/** Extract the DER bytes from a PEM certificate (whitespace tolerant). */
export function certPemToDer(pem) {
  const match = pem.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/);
  const body = match !== null ? match[1] : pem.replace(/-----[^-]*-----/g, '');
  return Buffer.from(body.replace(/\s+/g, ''), 'base64');
}

/** Wrap DER bytes as a canonical PEM certificate. */
export function derToCertPem(der) {
  const base64 = der.toString('base64');
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----`;
}

/** SHA-256 fingerprint of a PEM certificate, as `sha256:<64 hex>`. */
export function computeCertFingerprintSha256(pem) {
  return `sha256:${createHash('sha256').update(certPemToDer(pem)).digest('hex')}`;
}

// Strip ANSI escape sequences and replace terminal control characters
// (\r, \n, \t, \x00-\x1f, \x7f, C1 \x80-\x9f) with spaces so untrusted
// server-supplied strings (node/agent names, event kind/summary, ...)
// cannot forge extra terminal lines or smuggle escape sequences into
// human-readable output. Single-character CSI/OSC forms (U+009B/U+009D)
// are removed like their ESC [ / ESC ] forms, and bidirectional controls
// (U+202A-U+202E, U+2066-U+2069) are removed so they cannot visually
// reorder output lines.
export function sanitizeTerminal(value) {
  if (value === null || value === undefined) {
    return '';
  }
  const text = String(value);
  let result = '';
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x1b) {
      // Skip an ANSI escape sequence: CSI (ESC [ ... final byte), OSC
      // (ESC ] ... BEL or ESC \), or a short ESC sequence of intermediate
      // bytes (0x20-0x2f) followed by one final printable byte.
      const next = text[index + 1];
      if (next === '[') {
        index += 2;
        while (index < text.length) {
          const inner = text.charCodeAt(index);
          index += 1;
          if (inner >= 0x40 && inner <= 0x7e) {
            break;
          }
        }
        index -= 1;
      } else if (next === ']') {
        index += 2;
        while (index < text.length) {
          const inner = text.charCodeAt(index);
          index += 1;
          if (inner === 0x07 || (inner === 0x1b && text[index] === '\\')) {
            if (inner === 0x1b) {
              index += 1;
            }
            break;
          }
        }
        index -= 1;
      } else if (index + 1 < text.length) {
        let cursor = index + 1;
        while (cursor < text.length) {
          const inner = text.charCodeAt(cursor);
          if (inner >= 0x20 && inner <= 0x2f) {
            cursor += 1;
            continue;
          }
          if (inner >= 0x30 && inner <= 0x7e) {
            cursor += 1;
          }
          break;
        }
        index = cursor - 1;
      }
      continue;
    }
    if (code === 0x9b) {
      // Single-character CSI (U+009B), the one-char form of ESC [.
      index += 1;
      while (index < text.length) {
        const inner = text.charCodeAt(index);
        index += 1;
        if (inner >= 0x40 && inner <= 0x7e) {
          break;
        }
      }
      index -= 1;
      continue;
    }
    if (code === 0x9d) {
      // Single-character OSC (U+009D), the one-char form of ESC ].
      // Terminated by BEL, ESC \, or single-character ST (U+009C).
      index += 1;
      while (index < text.length) {
        const inner = text.charCodeAt(index);
        index += 1;
        if (inner === 0x07 || inner === 0x9c || (inner === 0x1b && text[index] === '\\')) {
          if (inner === 0x1b) {
            index += 1;
          }
          break;
        }
      }
      index -= 1;
      continue;
    }
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) {
      // Bidirectional controls can visually reorder surrounding text.
      continue;
    }
    result += code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f) ? ' ' : text[index];
  }
  return result;
}

/**
 * The LAN server address, checked before anything uses it. A secret in the
 * address would reach logs and proxies, and a query would be lost when request
 * paths are added, so both are refused. The path may be a reverse-proxy prefix;
 * it must not hold a secret. Errors never repeat the address.
 */
export function normalizeLanBaseUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value));
  } catch {
    throw new Error('Invalid LAN server URL in configuration');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('LAN server URL must use http or https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('LAN server URL must not contain credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('LAN server URL must not contain a query or fragment');
  }
  return `${parsed.origin}${trimEndChars(parsed.pathname, '/')}`;
}
