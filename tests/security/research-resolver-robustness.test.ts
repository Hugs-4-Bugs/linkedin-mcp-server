/**
 * Issue #44 remediation — resolver-robustness tests.
 *
 * Narrowly scoped additions proving the transport's fail-closed
 * behavior against INVALID and UNEXPECTED resolver results (§4:
 * "invalid and unexpected resolver results"). These tests target the
 * dnsGuard boundary (resolveValidatedTarget / classifyIp) which is the
 * single point every research fetch passes through.
 *
 * Preservation note: existing suites (research-ssrf, research-tls) are
 * untouched; this file only ADDs coverage. Run 1 covered non-string
 * addresses / non-object records; Run 2 adds the adversarial record
 * taxonomy: array-shaped records (including one that smuggles real
 * address/family properties onto an Array — typeof lies that it is an
 * 'object'), missing/invalid family, declared family disagreeing with
 * the actual IP version in BOTH directions, and mixed malformed+valid
 * sets. All malformed inputs must reject the WHOLE answer set.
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

  it('regression: valid public IPv6 answer still pins with family 6 (existing behavior preserved)', async () => {
    const v = await resolveValidatedTarget('docs.example.org', { resolver: answers([{ address: '2606:4700::1111', family: 6 }]) });
    expect(v.ok).toBe(true);
    expect(v.target?.address).toBe('2606:4700::1111');
    expect(v.target?.family).toBe(6);
  });

  it('regression: an all-public A+AAAA mixed-family set still passes (first answer pinned)', async () => {
    const v = await resolveValidatedTarget('docs.example.org', {
      resolver: answers([
        { address: '93.184.216.34', family: 4 },
        { address: '2606:4700::1111', family: 6 },
      ]),
    });
    expect(v.ok).toBe(true);
    expect(v.target?.address).toBe('93.184.216.34');
    expect(v.target?.family).toBe(4);
  });
});

describe('issue #44 (Run 2): adversarial record taxonomy — shape, family, and version consistency', () => {
  it('an ARRAY-shaped answer record is refused (typeof lies that arrays are objects)', async () => {
    for (const bad of [
      [],
      ['93.184.216.34'],
      ['2606:4700::1111', '2001:4860:4860::8888'],
    ]) {
      const v = await resolveValidatedTarget('docs.example.org', {
        resolver: answers([bad as unknown as { address: string; family: 4 | 6 }]),
      });
      expect(v.ok).toBe(false);
      expect(v.target).toBeUndefined();
      expect(v.reason).toBe('host resolves to a non-public destination');
    }
  });

  it('an ARRAY record smuggling real address/family properties is refused (the worst-case typeof lie)', async () => {
    // An Array with .address/.family attached: typeof says 'object', a
    // truthiness/object check would wave it through, and the properties
    // look perfectly valid. The record must still be rejected because it
    // is array-shaped — not a plain answer object.
    const smuggled = Object.assign(['evil'], { address: '93.184.216.34', family: 4 }) as unknown as { address: string; family: 4 | 6 };
    const v = await resolveValidatedTarget('docs.example.org', { resolver: answers([smuggled]) });
    expect(v.ok).toBe(false);
    expect(v.target).toBeUndefined();
    expect(v.reason).toBe('host resolves to a non-public destination');
  });

  it('null and undefined answer records are refused', async () => {
    for (const bad of [null, undefined]) {
      const v = await resolveValidatedTarget('docs.example.org', {
        resolver: answers([bad as unknown as { address: string; family: 4 | 6 }]),
      });
      expect(v.ok).toBe(false);
      expect(v.target).toBeUndefined();
    }
  });

  it('a MISSING family is refused (a valid public address is not enough)', async () => {
    for (const bad of [
      { address: '93.184.216.34' },
      { address: '2606:4700::1111' },
      { address: '93.184.216.34', family: undefined },
    ]) {
      const v = await resolveValidatedTarget('docs.example.org', {
        resolver: answers([bad as unknown as { address: string; family: 4 | 6 }]),
      });
      expect(v.ok).toBe(false);
      expect(v.target).toBeUndefined();
      expect(v.reason).toBe('host resolves to a non-public destination');
    }
  });

  it('INVALID family values are refused (not 4, not 6 — even on a public address)', async () => {
    // (4.0 is deliberately NOT in this list: 4.0 === 4 in JS — there is
    // no distinct '4.0' number, so it is exactly family 4 and passes.)
    for (const family of [0, 1, 5, '4', '6', 4.5, null, {}, true, -4, NaN]) {
      const v = await resolveValidatedTarget('docs.example.org', {
        resolver: answers([{ address: '93.184.216.34', family: family as unknown as 4 | 6 }]),
      });
      expect(v.ok).toBe(false);
      expect(v.target).toBeUndefined();
    }
  });

  it('an IPv4 address DECLARED as IPv6 is refused (family/address version mismatch)', async () => {
    const v = await resolveValidatedTarget('docs.example.org', {
      resolver: answers([{ address: '93.184.216.34', family: 6 }]),
    });
    expect(v.ok).toBe(false);
    expect(v.target).toBeUndefined();
    expect(v.reason).toBe('host resolves to a non-public destination');
  });

  it('an IPv6 address DECLARED as IPv4 is refused (family/address version mismatch)', async () => {
    const v = await resolveValidatedTarget('docs.example.org', {
      resolver: answers([{ address: '2606:4700::1111', family: 4 }]),
    });
    expect(v.ok).toBe(false);
    expect(v.target).toBeUndefined();
    expect(v.reason).toBe('host resolves to a non-public destination');
  });

  it('a valid non-literal textual address (not an IP at all) is refused', async () => {
    for (const bad of ['example.org', '8.8.8.8.example.org', '999.1.1.1', '::gg::', '2606:4700:::1111']) {
      const v = await resolveValidatedTarget('docs.example.org', {
        resolver: answers([{ address: bad, family: bad.includes(':') ? 6 : 4 }]),
      });
      expect(v.ok).toBe(false);
      expect(v.target).toBeUndefined();
    }
  });

  it('mixed malformed + valid answers reject the ENTIRE set (fail-closed on shape too)', async () => {
    for (const malformed of [
      Object.assign(['evil'], { address: '93.184.216.34', family: 4 }), // smuggled array record
      { address: '93.184.216.34' },                                     // missing family
      { address: '2606:4700::1111', family: 4 },                       // lying family
      null,                                                              // null record
    ]) {
      const v = await resolveValidatedTarget('docs.example.org', {
        resolver: answers([
          malformed as unknown as { address: string; family: 4 | 6 },
          { address: '2606:4700::1111', family: 6 },
          { address: '93.184.216.34', family: 4 },
        ]),
      });
      expect(v.ok).toBe(false);
      expect(v.target).toBeUndefined();
      expect(v.reason).toBe('host resolves to a non-public destination');
    }
  });

  it('the first VALID answer is pinned when the whole set is clean (order + family preserved)', async () => {
    const v = await resolveValidatedTarget('docs.example.org', {
      resolver: answers([
        { address: '2606:4700::1111', family: 6 },
        { address: '93.184.216.34', family: 4 },
      ]),
    });
    expect(v.ok).toBe(true);
    expect(v.target?.address).toBe('2606:4700::1111');
    expect(v.target?.family).toBe(6);
  });
});
