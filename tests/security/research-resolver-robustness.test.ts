/**
 * Issue #44 Run 1 remediation — resolver-robustness tests.
 *
 * Narrowly scoped additions proving the transport's fail-closed
 * behavior against INVALID and UNEXPECTED resolver results (§4:
 * "invalid and unexpected resolver results"). These tests target the
 * dnsGuard boundary (resolveValidatedTarget / classifyIp) which is the
 * single point every research fetch passes through.
 *
 * Preservation note: existing suites (research-ssrf, research-tls) are
 * untouched; this file only ADDs coverage for a defect they did not
 * cover: a resolver answer whose `address` is not a string (null,
 * undefined, number, object, zone-id, or whitespace-padded text) must
 * be REFUSED with the typed 'non-public destination' verdict — never
 * crash with an escaping TypeError that bypasses the typed error path.
 */
import { describe, expect, it } from 'vitest';
import { resolveValidatedTarget } from '../../src/research/dnsGuard.js';

/** Resolver stub that returns exactly the (garbage) answers given. */
const answers = (list: unknown): ((host: string) => Promise<{ address: string; family: 4 | 6 }[]>) =>
  async () => { await Promise.resolve(); return list as { address: string; family: 4 | 6 }[]; };

describe('issue #44: invalid and unexpected resolver results fail closed (typed)', () => {
  it('a resolver answer with a null address is refused (no escaping TypeError)', async () => {
    const v = await resolveValidatedTarget('docs.example.org', { resolver: answers([{ address: null as unknown as string, family: 4 }]) });
    expect(v.ok).toBe(false);
    expect(v.target).toBeUndefined();
    expect(v.reason).toBe('host resolves to a non-public destination');
  });

  it('a resolver answer with an undefined address is refused', async () => {
    const v = await resolveValidatedTarget('docs.example.org', { resolver: answers([{ address: undefined as unknown as string, family: 4 }]) });
    expect(v.ok).toBe(false);
    expect(v.target).toBeUndefined();
  });

  it('a resolver answer with a numeric address is refused', async () => {
    const v = await resolveValidatedTarget('docs.example.org', { resolver: answers([{ address: 12345 as unknown as string, family: 4 }]) });
    expect(v.ok).toBe(false);
  });

  it('a resolver answer with an object address is refused', async () => {
    const v = await resolveValidatedTarget('docs.example.org', { resolver: answers([{ address: { evil: true } as unknown as string, family: 6 }]) });
    expect(v.ok).toBe(false);
  });

  it('a resolver answer that is itself not an object is refused', async () => {
    const v = await resolveValidatedTarget('docs.example.org', { resolver: answers([null as unknown as { address: string; family: 4 | 6 }]) });
    expect(v.ok).toBe(false);
  });

  it('whitespace-padded and empty-string addresses are refused', async () => {
    for (const bad of ['  8.8.8.8', '8.8.8.8 ', '', '\t1.2.3.4']) {
      const v = await resolveValidatedTarget('docs.example.org', { resolver: answers([{ address: bad, family: 4 }]) });
      expect(v.ok).toBe(false);
    }
  });

  it('a mixed set: one garbage answer + one valid public answer STILL fails closed', async () => {
    const v = await resolveValidatedTarget('docs.example.org', {
      resolver: answers([
        { address: null as unknown as string, family: 4 },
        { address: '93.184.216.34', family: 4 },
      ]),
    });
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('host resolves to a non-public destination');
  });

  it('a resolver that resolves to a non-array answer set is refused (resolver throws are already covered)', async () => {
    const v = await resolveValidatedTarget('docs.example.org', {
      resolver: async () => { await Promise.resolve(); return 'not-an-array' as unknown as { address: string; family: 4 | 6 }[]; },
    });
    // The answer set must be an array of usable answers; a non-array is
    // refused before iteration. The assertion is only fail-closed:
    // never ok:true with a target.
    expect(v.ok).toBe(false);
  });

  it('regression: valid public answers still pin correctly (existing behavior preserved)', async () => {
    const v = await resolveValidatedTarget('docs.example.org', { resolver: answers([{ address: '93.184.216.34', family: 4 }]) });
    expect(v.ok).toBe(true);
    expect(v.target?.address).toBe('93.184.216.34');
    expect(v.target?.family).toBe(4);
  });
});
