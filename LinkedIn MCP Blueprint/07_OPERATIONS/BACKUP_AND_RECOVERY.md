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
BACKUP_AGE_RECIPIENT='age1...' BACKUP_S3_URI='s3://your-bucket/linkedin-mcp' bash ./backup-postgres.sh
```

The script:
- streams `pg_dump -Fc` directly into age encryption (no plaintext dump file);
- uses the private Compose database by default, or a managed PostgreSQL URL
  supplied through `BACKUP_DATABASE_URL` with a temporary mode-0600 libpq
  password file and an official PostgreSQL client image when that variable is set;
- writes a mode-0600 `.dump.age` artifact and SHA-256 sidecar;
- rotates this script's artifacts older than `BACKUP_RETENTION_DAYS`
  (default 30 days).

Optional settings: `BACKUP_DIR` and `BACKUP_RETENTION_DAYS`. For managed
PostgreSQL, inject `BACKUP_DATABASE_URL` into the backup process environment
from your secret manager and set `BACKUP_DATABASE_SSL=true`; the script uses
`BACKUP_PG_DUMP_IMAGE` (default `postgres:17-alpine`) for a version-matched
`pg_dump`. The URL is not written to disk or passed as a process argument.
Copy completed backup and checksum files to an access-controlled off-host
destination. For AWS S3, set `BACKUP_S3_URI=s3://bucket/prefix`; the script uses server-side
SSE-KMS encryption, uploads the checksum sidecar, and verifies the remote
object length. It requires AWS CLI plus an instance/task IAM role (or another
short-lived credential provider). Configure an S3 lifecycle policy separately;
local retention does not delete remote objects. The script does not configure
cron, alerting or bucket lifecycle policies.

Example nightly cron entry (replace the recipient and absolute repository path;
ensure cron has a restricted environment and the Docker daemon permissions it
needs):

```cron
17 2 * * * cd /opt/linkedin-mcp-server/deploy && BACKUP_AGE_RECIPIENT='age1...' BACKUP_RETENTION_DAYS=30 bash ./backup-postgres.sh >> /var/log/linkedin-mcp-backup.log 2>&1
```

Monitor the exit status and verify that a new artifact and checksum arrive at
the off-host destination every day. Do not treat a log line alone as proof of
a recoverable backup.

## Optional daily schedule (systemd)

Backups are **not** run on deploy, application startup, CI, or every migration.
The script is an explicit one-shot operation. For a Linux production host, an
operator may opt into the supplied systemd timer, which runs at most once per
day at 02:00 host-local time plus up to 30 minutes of jitter. Missed runs are
started after the host returns because the timer is persistent.

Install once (adjust the deployment root if it is not `/opt/linkedin-mcp`):

```sh
sudo install -d -m 0700 /etc/linkedin-mcp
sudo install -m 0600 /dev/null /etc/linkedin-mcp/backup.env
sudoedit /etc/linkedin-mcp/backup.env
# Set BACKUP_AGE_RECIPIENT, BACKUP_DIR, BACKUP_RETENTION_DAYS and,
# for managed PostgreSQL, BACKUP_DATABASE_URL + BACKUP_DATABASE_SSL=true.
# For off-host S3 replication, also set BACKUP_S3_URI and configure the
# host's short-lived AWS identity / IAM role. Never put static AWS keys here.
sudo install -m 0644 systemd/linkedin-mcp-backup.service /etc/systemd/system/
sudo install -m 0644 systemd/linkedin-mcp-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now linkedin-mcp-backup.timer
systemctl list-timers linkedin-mcp-backup.timer
```

The service intentionally uses an explicit secret file and does not run a
backup as part of deployment. To run a one-time backup manually, invoke
`./backup-postgres.sh` with the required environment. To disable scheduled
backups, run `sudo systemctl disable --now linkedin-mcp-backup.timer`.
The timer does not perform restore drills; restores remain a separate,
operator-confirmed operation against a separately provisioned empty database.

## Restore drill / recovery

Restore only into a **new or otherwise empty database**. Do not point this
procedure at the active application database. The restore script deliberately
refuses a non-empty target and never drops a database.

1. Provision a replacement PostgreSQL service and an empty database owned by
   the configured application role.
2. If the backup is in S3, copy both the `.dump.age` object and its `.sha256`
   sidecar to a protected local directory using `aws s3 cp`. Retrieve the age
   identity from its separate secure escrow. For local backups, retrieve the
   encrypted file, checksum sidecar and age identity from their separate
   secure locations.
3. Stop application traffic to the target environment or keep the replacement
   application offline.
4. For a managed PostgreSQL target, inject `RESTORE_DATABASE_URL` from the
   secret manager, pointing to the already-created empty restore database;
   set `RESTORE_DATABASE_SSL=true`. The URL's database name must match
   `RESTORE_DATABASE`. Then run the restore with explicit target and confirmation:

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

For managed PostgreSQL, also set `RESTORE_DATABASE_URL`,
`RESTORE_DATABASE_SSL=true`, and optionally `RESTORE_PG_DUMP_IMAGE` (default
`postgres:17-alpine`). The URL is kept out of process arguments and written
only into temporary mode-0600 libpq files. The restore script validates the
encrypted artifact checksum, asks PostgreSQL to parse the archive before
restore, and requires an empty target database. The restore runs in a single
transaction and never drops the database.
It does not provision infrastructure, restore secret-manager contents, rotate
credentials, or switch DNS/traffic.

## Database and key rotation

- Back up before any schema migration or key change.
- Migrations are additive and run at startup. A rollback is an application
  rollback, not a destructive schema downgrade.
- Token ciphertext carries a key id (migration 15). Keep the current key in
  `TOKEN_VAULT_KEY` and, during rotation, supply previous keys as a JSON object
  in `TOKEN_VAULT_PREVIOUS_KEYS`, keyed by the first 16 hex characters of
  SHA-256 of each decoded 32-byte key.
- To rotate: create a new 32-byte base64 key; compute the old key id with
  `node -e "const c=require('crypto');const k=Buffer.from(process.env.OLD_KEY,'base64');console.log(c.createHash('sha256').update(k).digest('hex').slice(0,16))"`;
  set the new key as `TOKEN_VAULT_KEY`, add the old key id/key pair to
  `TOKEN_VAULT_PREVIOUS_KEYS`, deploy the new configuration, and run
  `npm run build && npm run rotate:vault-keys` against the target database.
  Verify the command reports `remaining=0` and exercise `linkedin_status` before
  removing the previous key from the secret manager. If any rows remain, keep
  every previous key configured, drain old writers, and rerun the command. The command uses
  compare-and-swap updates so concurrent token refreshes are not overwritten.
- Back up the database and both key versions before rotating. The keyring only
  supports LinkedIn token ciphertext; changing the draft cursor HMAC secret
  invalidates previously issued pagination cursors, which clients should renew.
- For managed PostgreSQL, set `DATABASE_SSL=true` to require certificate
  verification against the host trust store. The bundled Compose database is
  on a private bridge network and keeps TLS disabled there.
- Test the new key and backup identity through a restore drill before retiring
  any old key material.

## Failure handling

A failed backup, missing checksum, unavailable off-host copy, or untested
restore is an operational incident. Preserve the last known-good backup,
investigate the failure, and do not delete the previous recovery point.
