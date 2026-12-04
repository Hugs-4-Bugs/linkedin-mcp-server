import { describe, expect, it } from 'vitest';
import { parseVaultKeyring, vaultKeyId } from '../../src/auth/linkedin/sqlTokenVault.js';
import { generateVaultKey, VaultKeyError } from '../../src/auth/linkedin/tokenVault.js';

describe('persistent token vault keyring configuration', () => {
  it('accepts an active key with an explicitly identified previous key', () => {
    const active = generateVaultKey();
    const previous = generateVaultKey();
    const previousId = vaultKeyId(Buffer.from(previous, 'base64'));
    const ring = parseVaultKeyring(active, JSON.stringify({ [previousId]: previous }));
    expect(ring.activeId).toBe(vaultKeyId(Buffer.from(active, 'base64')));
    expect(ring.keys.size).toBe(2);
  });

  it('rejects malformed previous-key JSON and non-object values', () => {
    const active = generateVaultKey();
    expect(() => parseVaultKeyring(active, '{broken')).toThrow(VaultKeyError);
    expect(() => parseVaultKeyring(active, '[]')).toThrow(VaultKeyError);
  });

  it('rejects a previous key whose declared id does not match its key material', () => {
    const active = generateVaultKey();
    const previous = generateVaultKey();
    expect(() => parseVaultKeyring(active, JSON.stringify({ '0123456789abcdef': previous }))).toThrow(/key id mismatch/);
  });
});
