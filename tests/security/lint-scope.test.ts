/**
 * Governance regression: the lint scope must cover the repo's own code
 * roots and ONLY those — the previous `eslint .` invocation crawled every
 * directory on disk (including gitignored workspace-local tooling under
 * skills/), producing 12 parse errors on a fresh checkout-with-workspace
 * while CI stayed green (CI never sees those directories). A developer
 * following CONTRIBUTING.md locally hit a red lint with zero code changes.
 *
 * This test pins the eslint config to the repo code roots so the failure
 * cannot silently regress.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';


describe('lint scope governance (workspace/CI equivalence)', () => {
  it('package.json lint script targets the repo code roots (not `eslint .`)', () => {
    const pkg = readFileSync('package.json', 'utf8');
    const m = /"lint":\s*"(.+)"/.exec(pkg);
    expect(m).toBeDefined();
    const script = m?.[1] ?? '';
    // Roots pinned explicitly — the crawler must not scan on-disk extras.
    for (const root of ['src', 'tests', 'eslint.config.ts', 'vitest.config.ts']) {
      expect(script).toContain(root);
    }
    expect(script).not.toBe('eslint .');
  });

  it('npm run lint exits 0 from the repository root as-is (the exact CI command)', () => {
    // The same command ci.yml runs. If a new file pattern escapes the
    // scope, this catches it in any environment.
    const out = execFileSync('npm', ['run', '--silent', 'lint'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 240_000,
    });
    expect(out).not.toMatch(/\berror\b/);
  });
});
