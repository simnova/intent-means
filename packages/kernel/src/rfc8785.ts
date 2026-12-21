import canonicalize from 'canonicalize';
import { IntentMeansError } from './errors';
import { sha256Hex } from './hash';

export function rfc8785(value: unknown): string {
  const encoded = canonicalize(value);
  if (encoded === undefined) {
    throw new IntentMeansError(
      'VALIDATION_ERROR',
      'Value cannot be canonicalized as RFC 8785 JSON',
    );
  }
  return encoded;
}

export function rfc8785Sha256(value: unknown): string {
  return sha256Hex(rfc8785(value));
}
