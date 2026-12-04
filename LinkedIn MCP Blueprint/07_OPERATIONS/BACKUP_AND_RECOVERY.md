# Backup and Recovery

This runbook applies to the Docker Compose PostgreSQL deployment in `deploy/`.
It is an operator procedure, not an automatic hosted backup service. No live
backup schedule or restore drill is claimed until an operator configures and
runs it.

## Recovery objectives and responsibilities

For the private-pilot deployment, adopt these initial operational targets:

- **RPO:** 24 hours maximum, provided the encrypted nightly backup completes
  and is copied off-host.
- **RTO:** 4 hours target for a tested restore to a healthy replacement host.
- **Backup retention:** 30 days by default; set a longer period only after
  reviewing applicable privacy and data-retention requirements.
- **Restore drill:** at least quarterly and after material schema/storage changes.
- **Ownership:** the deployment operator is responsible for scheduling,
  monitoring, off-host replication, key custody and restore drills.

These are proposed operating targets, not measured guarantees. A single-host
backup stored only on that same host does not protect against host loss.

## What must be backed up

1. PostgreSQL logical backup of the application database.
2. The `TOKEN_VAULT_KEY` master key, separately, in an approved secrets manager
   or offline secure key escrow. The database backup alone cannot decrypt
   LinkedIn OAuth tokens.
3. Deployment configuration and migration/version metadata, excluding secret
   values. Keep secrets in the secret manager, not in the backup directory.
4. The age identity/private key needed to decrypt backups, separately from the
   encrypted backup files.

Never put the age identity, vault key, LinkedIn client secret, database
password, or plaintext database dump in Git or in the backup destination.

## Create an encrypted backup

Install Docker Compose v2 and [age](https://age-encryption.org/) on the
operator host. Generate an age recipient/identity pair and store the identity
securely outside the server and outside the backup directory. Supply only the
public recipient to the backup job.

From the repository:

```sh
cd deploy
BACKUP_AGE_RECIPIENT='age1...' bash ./backup-postgres.sh
```

The script:
- streams `pg_dump -Fc` directly into age encryption (no plaintext dump file);
- writes a mode-0600 `.dump.age` artifact and SHA-256 sidecar;
- rotates this script's artifacts older than `BACKUP_RETENTION_DAYS`
  (default 30 days).

Optional settings: `BACKUP_DIR` and `BACKUP_RETENTION_DAYS`. Copy completed
backup and checksum files to an access-controlled off-host destination. The
script does not configure cron, cloud storage, alerting or off-site replication.

Example nightly cron entry (replace the recipient and absolute repository path;
ensure cron has a restricted environment and the Docker daemon permissions it
needs):

```cron
17 2 * * * cd /opt/linkedin-mcp-server/deploy && BACKUP_AGE_RECIPIENT='age1...' BACKUP_RETENTION_DAYS=30 ./backup-postgres.sh >> /var/log/linkedin-mcp-backup.log 2>&1
```

Monitor the exit status and verify that a new artifact and checksum arrive at
the off-host destination every day. Do not treat a log line alone as proof of
a recoverable backup.

## Restore drill / recovery

Restore only into a **new or otherwise empty database**. Do not point this
procedure at the active application database. The restore script deliberately
refuses a non-empty target and never drops a database.

1. Provision a replacement PostgreSQL service and an empty database owned by
   the configured application role.
2. Retrieve the encrypted backup, its `.sha256` sidecar and the age identity
   from their separate secure locations.
3. Stop application traffic to the target environment or keep the replacement
   application offline.
4. Run the restore with explicit target and confirmation:

```sh
cd deploy
BACKUP_FILE=/secure/backups/linkedin-mcp-YYYYMMDDTHHMMSSZ.dump.age \
BACKUP_AGE_IDENTITY_FILE=/secure/keys/backup-age-identity.txt \
RESTORE_DATABASE=linkedin_mcp_restore \
RESTORE_CONFIRM=RESTORE:linkedin_mcp_restore \
bash ./restore-postgres.sh
```

5. Restore the matching `TOKEN_VAULT_KEY` from the secret manager. Do not
   generate a replacement key if existing encrypted LinkedIn tokens must remain
   usable; a different key makes those tokens undecryptable.
6. Start the application against the restored database while it remains
   isolated. Run `node dist/scripts/preflight.js`, inspect migration status,
   then run the deployment smoke checks and verify admin login, tenant
   separation, token decryption and representative MCP reads.
7. Only after the owner accepts the drill should traffic be switched to the
   replacement environment.

The restore script validates the encrypted artifact checksum, asks PostgreSQL
to parse the archive before restore, and requires an empty target database.
It does not provision infrastructure, restore secret-manager contents, rotate
credentials, or switch DNS/traffic.

## Database and key rotation

- Back up before any schema migration or key change.
- Migrations are additive and run at startup. A rollback is an application
  rollback, not a destructive schema downgrade.
- Treat `TOKEN_VAULT_KEY` as long-lived key material. A key rotation requires
  an explicit re-encryption migration/workflow; replacing the env value alone
  will make existing token ciphertext unreadable.
- Test the new key and backup identity through a restore drill before retiring
  any old key material.

## Failure handling

A failed backup, missing checksum, unavailable off-host copy, or untested
restore is an operational incident. Preserve the last known-good backup,
investigate the failure, and do not delete the previous recovery point.
