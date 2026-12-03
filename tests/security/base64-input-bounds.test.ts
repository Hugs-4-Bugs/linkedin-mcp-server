import { describe, expect, it } from 'vitest';
import { validateBase64Encoding, validateBase64PayloadLength } from '../../src/auth/linkedin/mediaProvider.js';

describe('encoded media input bounds', () => {
  it('accepts the maximum base64 length for a configured decoded-byte ceiling', () => {
    const maxBytes = 10 * 1024 * 1024;
    const maxEncodedLength = Math.ceil(maxBytes / 3) * 4;
    expect(validateBase64PayloadLength(maxEncodedLength, maxBytes)).toEqual({ ok: true });
  });

  it('rejects oversized encoded input before Buffer allocation', () => {
    const maxBytes = 10 * 1024 * 1024;
    const maxEncodedLength = Math.ceil(maxBytes / 3) * 4;
    expect(validateBase64PayloadLength(maxEncodedLength + 4, maxBytes).ok).toBe(false);
    expect(validateBase64PayloadLength(Number.MAX_SAFE_INTEGER, maxBytes).ok).toBe(false);
  });

  it('rejects invalid limits and malformed base64 alphabet/padding', () => {
    expect(validateBase64PayloadLength(4, 0).ok).toBe(false);
    expect(validateBase64PayloadLength(3.5, 10).ok).toBe(false);
    expect(validateBase64Encoding('aGVsbG8=')).toBe(true);
    expect(validateBase64Encoding('aGVsbG8!')).toBe(false);
    expect(validateBase64Encoding('aGVsbG8===')).toBe(false);
  });
});
