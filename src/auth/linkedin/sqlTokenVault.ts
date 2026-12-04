/**
 * Persistent LinkedIn token vault with versioned AES-256-GCM keyring.
 * Existing rows without a key id are treated as legacy and are rewrapped
 * on read or by the explicit rotate:vault-keys operator command.
 */
import { createHash } from 'node:crypto';
import { parseVaultKey, seal, unseal, VaultKeyError } from './tokenVault.js';
import type { TokenSet, TokenVault, Sealed } from './tokenVault.js';
import type { TenantContext } from '../../identity/tenant.js';
import { tenantKey } from '../../identity/tenant.js';
import type { SqlExecutor } from '../../storage/sqlExecutor.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('auth:vault:db');
const LEGACY_KEY_ID = 'legacy';

export function vaultKeyId(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

interface VaultKeyring {
  activeId: string;
  activeKey: Buffer;
  keys: Map<string, Buffer>;
}

export function parseVaultKeyring(activeBase64: string, previousJson = ''): VaultKeyring {
  const activeKey = parseVaultKey(activeBase64);
  const activeId = vaultKeyId(activeKey);
  const keys = new Map<string, Buffer>([[activeId, activeKey]]);
  let previous: unknown;
  try {
    previous = previousJson.trim() === '' ? {} : JSON.parse(previousJson);
  } catch {
    throw new VaultKeyError('TOKEN_VAULT_PREVIOUS_KEYS must be a JSON object keyed by 16-character key ids');
  }
  if (previous === null || typeof previous !== 'object' || Array.isArray(previous)) {
    throw new VaultKeyError('TOKEN_VAULT_PREVIOUS_KEYS must be a JSON object keyed by 16-character key ids');
  }
  for (const [id, encoded] of Object.entries(previous as Record<string, unknown>)) {
    if (!/^[a-f0-9]{16}$/.test(id) || typeof encoded !== 'string') {
      throw new VaultKeyError('TOKEN_VAULT_PREVIOUS_KEYS contains an invalid key entry');
    }
    const key = parseVaultKey(encoded);
    if (vaultKeyId(key) !== id) {
      throw new VaultKeyError(`previous vault key id mismatch for ${id}`);
    }
    if (keys.has(id)) {
      throw new VaultKeyError(`duplicate vault key id ${id}`);
    }
    keys.set(id, key);
  }
  return { activeId, activeKey, keys };
}

interface VaultRow {
  tenant_id: unknown;
  ciphertext: unknown;
  iv: unknown;
  key_id: unknown;
}

interface DecryptedRow {
  plaintext: string;
  sourceKeyId: string;
  sealed: Sealed;
}

export class SqlTokenVault implements TokenVault {
  private readonly keyring: VaultKeyring;

  constructor(
    private readonly exec: SqlExecutor,
    activeKeyBase64: string,
    previousKeysJson = '',
  ) {
    this.keyring = parseVaultKeyring(activeKeyBase64, previousKeysJson);
  }

  async put(tenant: TenantContext, tokens: TokenSet): Promise<void> {
    const s = seal(this.keyring.activeKey, JSON.stringify(tokens));
    await this.exec.execute({
      sql: `INSERT INTO linkedin_tokens (tenant_id, ciphertext, iv, auth_tag, key_id, expires_at, scopes, member_sub, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT (tenant_id) DO UPDATE SET
              ciphertext = excluded.ciphertext,
              iv = excluded.iv,
              auth_tag = excluded.auth_tag,
              key_id = excluded.key_id,
              expires_at = excluded.expires_at,
              scopes = excluded.scopes,
              member_sub = excluded.member_sub,
              updated_at = excluded.updated_at`,
      params: [
        tenantKey(tenant),
        s.ct,
        s.iv,
        Buffer.from(s.ct, 'base64').subarray(-16).toString('base64'),
        this.keyring.activeId,
        tokens.expiresAt,
        tokens.scopes.join(' '),
        tokens.memberSub ?? null,
        new Date().toISOString(),
      ],
    });
    log.info('token set stored', { tenant: tenant.tenantId, scopes: tokens.scopes.join(' '), backend: this.exec.kind, keyId: this.keyring.activeId });
  }

  private decryptRow(row: VaultRow): DecryptedRow {
    const sealed: Sealed = { iv: String(row.iv), ct: String(row.ciphertext) };
    const storedKeyId = typeof row.key_id === 'string' && row.key_id !== '' ? row.key_id : LEGACY_KEY_ID;
    if (storedKeyId !== LEGACY_KEY_ID) {
      const key = this.keyring.keys.get(storedKeyId);
      if (key === undefined) throw new VaultKeyError(`vault key ${storedKeyId} is not configured; restore the matching previous key`);
      try {
        return { plaintext: unseal(key, sealed), sourceKeyId: storedKeyId, sealed };
      } catch {
        throw new VaultKeyError(`vault key ${storedKeyId} could not authenticate stored ciphertext`);
      }
    }

    // Migration compatibility: old rows predate key_id. Try the active key
    // first, then configured previous keys. Never silently discard a row.
    for (const [id, key] of this.keyring.keys) {
      try {
        return { plaintext: unseal(key, sealed), sourceKeyId: id, sealed };
      } catch {
        // Continue only across configured keys; plaintext is never exposed.
      }
    }
    throw new VaultKeyError('no configured vault key can decrypt a legacy token row');
  }

  private async rewrap(tenantId: string, row: VaultRow, decrypted: DecryptedRow): Promise<boolean> {
    if (decrypted.sourceKeyId === this.keyring.activeId && row.key_id === this.keyring.activeId) return false;
    const replacement = seal(this.keyring.activeKey, decrypted.plaintext);
    const previousKeyId = typeof row.key_id === 'string' && row.key_id !== '' ? row.key_id : LEGACY_KEY_ID;
    const changed = await this.exec.execute({
      sql: `UPDATE linkedin_tokens
            SET ciphertext = $1, iv = $2, auth_tag = $3, key_id = $4, updated_at = $5
            WHERE tenant_id = $6 AND ciphertext = $7 AND iv = $8 AND key_id = $9`,
      params: [
        replacement.ct,
        replacement.iv,
        Buffer.from(replacement.ct, 'base64').subarray(-16).toString('base64'),
        this.keyring.activeId,
        new Date().toISOString(),
        tenantId,
        decrypted.sealed.ct,
        decrypted.sealed.iv,
        previousKeyId,
      ],
    });
    return changed > 0;
  }

  async get(tenant: TenantContext): Promise<TokenSet | undefined> {
    const id = tenantKey(tenant);
    const rows = await this.exec.query({
      sql: `SELECT tenant_id, ciphertext, iv, key_id
            FROM linkedin_tokens WHERE tenant_id = $1`,
      params: [id],
    });
    const row = rows[0] as VaultRow | undefined;
    if (row === undefined) return undefined;
    const decrypted = this.decryptRow(row);
    const parsed = JSON.parse(decrypted.plaintext) as TokenSet;
    if (decrypted.sourceKeyId !== this.keyring.activeId || row.key_id !== this.keyring.activeId) {
      await this.rewrap(id, row, decrypted);
    }
    return parsed;
  }

  /**
   * Explicit migration pass. Rewraps every legacy/previous-key row to the
   * active key with compare-and-swap predicates so concurrent token updates
   * are never overwritten. Returns only aggregate counts, never token data.
   */
  async rotateAll(): Promise<{ scanned: number; rotated: number; remaining: number }> {
    const rows = await this.exec.query({
      sql: 'SELECT tenant_id, ciphertext, iv, key_id FROM linkedin_tokens ORDER BY tenant_id',
    }) as unknown as readonly VaultRow[];
    let rotated = 0;
    for (const row of rows) {
      const tenantId = String(row.tenant_id);
      const decrypted = this.decryptRow(row);
      if (decrypted.sourceKeyId === this.keyring.activeId && row.key_id === this.keyring.activeId) continue;
      if (await this.rewrap(tenantId, row, decrypted)) rotated += 1;
    }
    const remainingRows = await this.exec.query({
      sql: 'SELECT COUNT(*) AS count FROM linkedin_tokens WHERE key_id <> $1 OR key_id IS NULL',
      params: [this.keyring.activeId],
    });
    const remaining = Number((remainingRows[0] as { count?: unknown } | undefined)?.count ?? 0);
    log.info('vault key rotation pass completed', { backend: this.exec.kind, scanned: rows.length, rotated, remaining });
    return { scanned: rows.length, rotated, remaining };
  }

  async delete(tenant: TenantContext): Promise<void> {
    const n = await this.exec.execute({
      sql: 'DELETE FROM linkedin_tokens WHERE tenant_id = $1',
      params: [tenantKey(tenant)],
    });
    if (n > 0) log.info('token set deleted', { tenant: tenant.tenantId, backend: this.exec.kind });
  }
}
