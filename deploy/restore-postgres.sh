#!/usr/bin/env bash
# Restore an encrypted backup into an EXISTING EMPTY PostgreSQL database.
# This script never drops databases or overwrites non-empty schemas.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_FILE="${BACKUP_FILE:-}"
IDENTITY_FILE="${BACKUP_AGE_IDENTITY_FILE:-}"
TARGET_DB="${RESTORE_DATABASE:-}"
CONFIRM="${RESTORE_CONFIRM:-}"

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
[[ -n "$BACKUP_FILE" && -f "$BACKUP_FILE" ]] || fail "set BACKUP_FILE to an existing encrypted .dump.age file"
[[ -n "$IDENTITY_FILE" && -f "$IDENTITY_FILE" ]] || fail "set BACKUP_AGE_IDENTITY_FILE to a readable age identity file"
[[ -n "$TARGET_DB" && "$TARGET_DB" =~ ^[A-Za-z0-9_]{1,63}$ ]] || fail "set RESTORE_DATABASE to a valid database name"
[[ "$CONFIRM" == "RESTORE:$TARGET_DB" ]] || fail "set RESTORE_CONFIRM=RESTORE:$TARGET_DB to acknowledge the target"
command -v age >/dev/null 2>&1 || fail "age is required on the restore host"
command -v docker >/dev/null 2>&1 || fail "Docker is required"

BACKUP_FILE="$(cd "$(dirname "$BACKUP_FILE")" && pwd)/$(basename "$BACKUP_FILE")"
IDENTITY_FILE="$(cd "$(dirname "$IDENTITY_FILE")" && pwd)/$(basename "$IDENTITY_FILE")"
BACKUP_FILE="$(cd "$(dirname "$BACKUP_FILE")" && pwd)/$(basename "$BACKUP_FILE")"
IDENTITY_FILE="$(cd "$(dirname "$IDENTITY_FILE")" && pwd)/$(basename "$IDENTITY_FILE")"
cd "$SCRIPT_DIR"

# Verify ciphertext integrity when the backup sidecar is present.
if [[ -f "$BACKUP_FILE.sha256" ]]; then
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$(dirname "$BACKUP_FILE")" && sha256sum --check "$(basename "$BACKUP_FILE").sha256")
  elif command -v shasum >/dev/null 2>&1; then
    expected="$(awk '{print $1}' "$BACKUP_FILE.sha256")"
    actual="$(shasum -a 256 "$BACKUP_FILE" | awk '{print $1}')"
    [[ "$expected" == "$actual" ]] || fail "backup checksum mismatch"
  else
    fail "sha256sum or shasum is required to verify the backup"
  fi
else
  fail "backup checksum sidecar is missing; refusing restore"
fi

# Decrypt and ask PostgreSQL's pg_restore to parse the archive before mutation.
age --decrypt --identity "$IDENTITY_FILE" "$BACKUP_FILE" |
  docker compose exec -T db pg_restore --list >/dev/null

# The target must already exist and contain no user tables. No DROP DATABASE,
# --clean, or --if-exists is used by this restore path.
table_count="$(docker compose exec -T db psql --username=lkm --dbname="$TARGET_DB" --no-psqlrc --tuples-only --no-align \
  --command "SELECT (SELECT COUNT(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')) + (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public') + (SELECT COUNT(*) FROM pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast', 'public'))")"
table_count="$(printf '%s' "$table_count" | tr -d '[:space:]')"
[[ "$table_count" == "0" ]] || fail "target database is not empty (user tables: $table_count)"

printf 'Restoring into empty database %s. This operation will create schema and data in that database.\n' "$TARGET_DB"
age --decrypt --identity "$IDENTITY_FILE" "$BACKUP_FILE" |
  docker compose exec -T db pg_restore --exit-on-error --no-owner --no-acl --username=lkm --dbname="$TARGET_DB"

printf 'Restore completed into %s. Run application preflight and smoke tests before directing traffic.\n' "$TARGET_DB"
