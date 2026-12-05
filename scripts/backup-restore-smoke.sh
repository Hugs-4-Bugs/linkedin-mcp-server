#!/usr/bin/env bash
# End-to-end smoke test for the encrypted PostgreSQL backup/restore scripts.
# Uses an isolated Compose project and destroys its database volume on exit.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DEPLOY_DIR="$ROOT_DIR/deploy"
TMP_DIR="$(mktemp -d)"
export COMPOSE_PROJECT_NAME="lkm-backup-smoke-$RANDOM"
export POSTGRES_PASSWORD="$(node -e "process.stdout.write(require('node:crypto').randomBytes(24).toString('base64url'))")"
export TOKEN_VAULT_KEY="$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))")"
export LINKEDIN_CLIENT_ID="backup-smoke-client"
export LINKEDIN_CLIENT_SECRET="backup-smoke-secret"
export LINKEDIN_REDIRECT_URI="https://mcp.example.test/linkedin/callback"
export MCP_OAUTH_ISSUER="https://mcp.example.test"
export DATABASE_URL="postgresql://lkm:unused@127.0.0.1:5432/ci"
export BACKUP_DIR="$TMP_DIR/backups"
export BACKUP_RETENTION_DAYS=1
export RESTORE_DATABASE="linkedin_mcp_restore_smoke"
export RESTORE_CONFIRM="RESTORE:$RESTORE_DATABASE"

compose() { docker compose -f "$DEPLOY_DIR/docker-compose.yml" "$@"; }
cleanup() {
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

command -v age >/dev/null 2>&1 || { echo "age is required" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || { echo "Docker is required" >&2; exit 1; }

age-keygen -o "$TMP_DIR/identity.txt" >/dev/null 2>&1
export BACKUP_AGE_RECIPIENT
BACKUP_AGE_RECIPIENT="$(age-keygen -y "$TMP_DIR/identity.txt")"
export BACKUP_AGE_IDENTITY_FILE="$TMP_DIR/identity.txt"

compose up -d --wait db
docker compose -f "$DEPLOY_DIR/docker-compose.yml" exec -T db \
  psql --username=lkm --dbname=linkedin_mcp --no-psqlrc --set=ON_ERROR_STOP=1 <<'SQL'
CREATE TABLE backup_smoke_probe (id integer PRIMARY KEY, marker text NOT NULL);
INSERT INTO backup_smoke_probe VALUES (1, 'encrypted-backup-round-trip');
SQL

bash "$DEPLOY_DIR/backup-postgres.sh"
backup_file="$(find "$BACKUP_DIR" -maxdepth 1 -type f -name 'linkedin-mcp-*.dump.age' -print -quit)"
[[ -n "$backup_file" && -s "$backup_file" ]] || { echo "backup artifact missing" >&2; exit 1; }
[[ -s "$backup_file.sha256" ]] || { echo "backup checksum missing" >&2; exit 1; }
(cd "$BACKUP_DIR" && sha256sum --check "$(basename "$backup_file").sha256")
if grep -a -q 'encrypted-backup-round-trip' "$backup_file"; then
  echo "backup contains plaintext marker" >&2
  exit 1
fi
age --decrypt --identity "$BACKUP_AGE_IDENTITY_FILE" "$backup_file" |
  docker compose -f "$DEPLOY_DIR/docker-compose.yml" exec -T db pg_restore --list >/dev/null

docker compose -f "$DEPLOY_DIR/docker-compose.yml" exec -T db \
  createdb --username=lkm "$RESTORE_DATABASE"
BACKUP_FILE="$backup_file" bash "$DEPLOY_DIR/restore-postgres.sh"
restored="$(docker compose -f "$DEPLOY_DIR/docker-compose.yml" exec -T db \
  psql --username=lkm --dbname="$RESTORE_DATABASE" --no-psqlrc --tuples-only --no-align \
  --command="SELECT marker FROM backup_smoke_probe WHERE id = 1")"
[[ "$restored" == "encrypted-backup-round-trip" ]] || {
  echo "restored data did not match the backup source" >&2
  exit 1
}

# A second restore into the now-populated target must be refused without
# changing the restored row.
if BACKUP_FILE="$backup_file" bash "$DEPLOY_DIR/restore-postgres.sh" >"$TMP_DIR/non-empty-restore.log" 2>&1; then
  echo "restore unexpectedly accepted a non-empty target" >&2
  exit 1
fi
grep -q 'target database is not empty' "$TMP_DIR/non-empty-restore.log"
restored_after_refusal="$(docker compose -f "$DEPLOY_DIR/docker-compose.yml" exec -T db \
  psql --username=lkm --dbname="$RESTORE_DATABASE" --no-psqlrc --tuples-only --no-align \
  --command="SELECT marker FROM backup_smoke_probe WHERE id = 1")"
[[ "$restored_after_refusal" == "$restored" ]] || {
  echo "refused restore modified existing target data" >&2
  exit 1
}

echo "Encrypted PostgreSQL backup/restore smoke test passed."
