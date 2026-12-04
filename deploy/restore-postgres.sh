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
MANAGED_DATABASE_URL="${RESTORE_DATABASE_URL:-}"
PG_RESTORE_IMAGE="${RESTORE_PG_DUMP_IMAGE:-postgres:17-alpine}"
db_tmp=""

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
[[ -n "$BACKUP_FILE" && -f "$BACKUP_FILE" ]] || fail "set BACKUP_FILE to an existing encrypted .dump.age file"
[[ -n "$IDENTITY_FILE" && -f "$IDENTITY_FILE" ]] || fail "set BACKUP_AGE_IDENTITY_FILE to a readable age identity file"
[[ -n "$TARGET_DB" && "$TARGET_DB" =~ ^[A-Za-z0-9_-]{1,63}$ ]] || fail "set RESTORE_DATABASE to a valid database name"
[[ "$CONFIRM" == "RESTORE:$TARGET_DB" ]] || fail "set RESTORE_CONFIRM=RESTORE:$TARGET_DB to acknowledge the target"
command -v age >/dev/null 2>&1 || fail "age is required on the restore host"
command -v docker >/dev/null 2>&1 || fail "Docker is required"
if [[ -n "$MANAGED_DATABASE_URL" ]]; then command -v node >/dev/null 2>&1 || fail "node is required for managed PostgreSQL restore"; fi

BACKUP_FILE="$(cd "$(dirname "$BACKUP_FILE")" && pwd)/$(basename "$BACKUP_FILE")"
IDENTITY_FILE="$(cd "$(dirname "$IDENTITY_FILE")" && pwd)/$(basename "$IDENTITY_FILE")"
cleanup() { if [[ -n "$db_tmp" ]]; then rm -rf "$db_tmp"; fi; }
trap cleanup EXIT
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

# For managed PostgreSQL, prepare a temporary libpq service + password file.
# The connection URL is read from the environment, never written to disk or
# passed in process arguments. The target DB in the URL must match the explicit
# RESTORE_DATABASE confirmation value.
pg_container=()
if [[ -n "$MANAGED_DATABASE_URL" ]]; then
  db_tmp="$(mktemp -d)"
  chmod 700 "$db_tmp"
  export RESTORE_PG_DUMP_DIR="$db_tmp"
  node --input-type=module <<'NODE'
import { writeFileSync } from 'node:fs';
const raw = process.env.RESTORE_DATABASE_URL;
if (!raw) throw new Error('RESTORE_DATABASE_URL is not set');
const url = new URL(raw);
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || !url.pathname || url.pathname === '/') {
  throw new Error('RESTORE_DATABASE_URL must be a PostgreSQL URL with host, database and user');
}
const database = decodeURIComponent(url.pathname.slice(1));
if (database !== process.env.RESTORE_DATABASE) throw new Error('RESTORE_DATABASE must match the database in RESTORE_DATABASE_URL');
if (process.env.RESTORE_DATABASE_SSL !== 'true') throw new Error('RESTORE_DATABASE_SSL=true is required for managed PostgreSQL restores');
const quote = (value) => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";
const escapePass = (value) => value.replaceAll('\\', '\\\\').replaceAll(':', '\\:');
const sslmode = 'verify-full';
const host = url.hostname;
const port = url.port || '5432';
const user = decodeURIComponent(url.username);
const password = decodeURIComponent(url.password);
for (const [name, value] of Object.entries({ host, port, database, user, password })) {
  if (/[\\r\\n]/.test(value)) throw new Error(`RESTORE_DATABASE_URL ${name} contains a line break`);
}
const service = [
  '[restore]',
  'host=' + quote(host),
  'port=' + quote(port),
  'dbname=' + quote(database),
  'user=' + quote(user),
  'sslmode=' + quote(sslmode),
  ''
].join('\n');
const dir = process.env.RESTORE_PG_DUMP_DIR;
writeFileSync(dir + '/service.conf', service, { mode: 0o600 });
writeFileSync(dir + '/pgpass', [host, port, database, user, password].map(escapePass).join(':') + '\n', { mode: 0o600 });
NODE
  pg_container=(docker run --rm -i --network host --mount "type=bind,src=$db_tmp,dst=/run/pgrestore,readonly" -e PGSERVICEFILE=/run/pgrestore/service.conf -e PGPASSFILE=/run/pgrestore/pgpass "$PG_RESTORE_IMAGE")
fi

# Decrypt and ask PostgreSQL's pg_restore to parse the archive before mutation.
if [[ -n "$MANAGED_DATABASE_URL" ]]; then
  age --decrypt --identity "$IDENTITY_FILE" "$BACKUP_FILE" |
    "${pg_container[@]}" pg_restore --list >/dev/null
else
  age --decrypt --identity "$IDENTITY_FILE" "$BACKUP_FILE" |
    docker compose exec -T db pg_restore --list >/dev/null
fi

# The target must already exist and contain no user tables. No DROP DATABASE,
# --clean, or --if-exists is used by this restore path.
EMPTY_SQL="SELECT (SELECT COUNT(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')) + (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public') + (SELECT COUNT(*) FROM pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast', 'public'))"
if [[ -n "$MANAGED_DATABASE_URL" ]]; then
  table_count="$("${pg_container[@]}" psql --dbname="service=restore" --no-psqlrc --tuples-only --no-align --command "$EMPTY_SQL")"
else
  table_count="$(docker compose exec -T db psql --username=lkm --dbname="$TARGET_DB" --no-psqlrc --tuples-only --no-align --command "$EMPTY_SQL")"
fi
table_count="$(printf '%s' "$table_count" | tr -d '[:space:]')"
[[ "$table_count" == "0" ]] || fail "target database is not empty (user objects: $table_count)"

printf 'Restoring into empty database %s. This operation will create schema and data in that database.\n' "$TARGET_DB"
if [[ -n "$MANAGED_DATABASE_URL" ]]; then
  age --decrypt --identity "$IDENTITY_FILE" "$BACKUP_FILE" |
    "${pg_container[@]}" pg_restore --exit-on-error --single-transaction --no-owner --no-acl --dbname="service=restore"
else
  age --decrypt --identity "$IDENTITY_FILE" "$BACKUP_FILE" |
    docker compose exec -T db pg_restore --exit-on-error --single-transaction --no-owner --no-acl --username=lkm --dbname="$TARGET_DB"
fi

printf 'Restore completed into %s. Run application preflight and smoke tests before directing traffic.\n' "$TARGET_DB"
