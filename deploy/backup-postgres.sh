#!/usr/bin/env bash
# Encrypted, verifiable PostgreSQL backup for the Compose deployment.
# Run from any directory; Docker Compose is invoked from deploy/.
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$SCRIPT_DIR/backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
RECIPIENT="${BACKUP_AGE_RECIPIENT:-}"
S3_URI="${BACKUP_S3_URI:-}"
S3_KMS_KEY_ID="${BACKUP_S3_KMS_KEY_ID:-}"
MANAGED_DATABASE_URL="${BACKUP_DATABASE_URL:-}"
PG_DUMP_IMAGE="${BACKUP_PG_DUMP_IMAGE:-postgres:17-alpine}"
db_tmp=""

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
[[ -n "$RECIPIENT" ]] || fail "set BACKUP_AGE_RECIPIENT to an age public recipient (age1...)"
command -v age >/dev/null 2>&1 || fail "age is required on the backup host"
command -v docker >/dev/null 2>&1 || fail "Docker is required"
[[ "$RETENTION_DAYS" =~ ^[1-9][0-9]{0,3}$ ]] || fail "BACKUP_RETENTION_DAYS must be an integer from 1 to 9999"

mkdir -p "$BACKUP_DIR"
BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)"
chmod 700 "$BACKUP_DIR"
cd "$SCRIPT_DIR"

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
final="$BACKUP_DIR/linkedin-mcp-$timestamp-$(date +%s%N).dump.age"
tmp="$(mktemp "$BACKUP_DIR/.linkedin-mcp-$timestamp.XXXXXX")"
cleanup() {
  if [[ -n "$tmp" ]]; then rm -f "$tmp"; fi
  if [[ -n "$db_tmp" ]]; then rm -rf "$db_tmp"; fi
}
trap cleanup EXIT

# pg_dump streams directly into age: plaintext is never written to disk.
# Local Compose uses its private db service. Managed PostgreSQL uses a
# temporary libpq service file + mode-0600 password file, mounted read-only
# into a matching official PostgreSQL client image. The connection URL itself
# is read from the environment and is never placed in a process argument.
if [[ -n "$MANAGED_DATABASE_URL" ]]; then
  command -v node >/dev/null 2>&1 || fail "node is required to prepare managed PostgreSQL credentials"
  db_tmp="$(mktemp -d "$BACKUP_DIR/.pgdump.XXXXXX")"
  chmod 700 "$db_tmp"
  export BACKUP_PG_DUMP_DIR="$db_tmp"
  node --input-type=module <<'NODE'
import { writeFileSync } from 'node:fs';
const raw = process.env.BACKUP_DATABASE_URL;
if (!raw) throw new Error('BACKUP_DATABASE_URL is not set');
const url = new URL(raw);
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || !url.pathname || url.pathname === '/') {
  throw new Error('BACKUP_DATABASE_URL must be a PostgreSQL URL with host, database and user');
}
if (process.env.BACKUP_DATABASE_SSL !== 'true') throw new Error('BACKUP_DATABASE_SSL=true is required for managed PostgreSQL backups');
const quote = (value) => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";
const escapePass = (value) => value.replaceAll('\\', '\\\\').replaceAll(':', '\\:');
const sslmode = 'verify-full';
const host = url.hostname;
const port = url.port || '5432';
const database = decodeURIComponent(url.pathname.slice(1));
const user = decodeURIComponent(url.username);
const password = decodeURIComponent(url.password);
for (const [name, value] of Object.entries({ host, port, database, user, password })) {
  if (/[\\r\\n]/.test(value)) throw new Error(`BACKUP_DATABASE_URL ${name} contains a line break`);
}
const service = [
  '[backup]',
  'host=' + quote(host),
  'port=' + quote(port),
  'dbname=' + quote(database),
  'user=' + quote(user),
  'sslmode=' + quote(sslmode),
  ''
].join('\n');
const dir = process.env.BACKUP_PG_DUMP_DIR;
writeFileSync(dir + '/service.conf', service, { mode: 0o600 });
writeFileSync(dir + '/pgpass', [host, port, database, user, password].map(escapePass).join(':') + '\n', { mode: 0o600 });
NODE
  docker run --rm --network host \
    --mount "type=bind,src=$db_tmp,dst=/run/pgbackup,readonly" \
    -e PGSERVICEFILE=/run/pgbackup/service.conf \
    -e PGPASSFILE=/run/pgbackup/pgpass \
    "$PG_DUMP_IMAGE" pg_dump --format=custom --no-owner --no-acl "service=backup" \
    | age --recipient "$RECIPIENT" --output "$tmp"
else
  docker compose exec -T db pg_dump --format=custom --no-owner --no-acl --username=lkm linkedin_mcp \
    | age --recipient "$RECIPIENT" --output "$tmp"
fi

[[ -s "$tmp" ]] || fail "backup stream produced an empty encrypted file"
mv "$tmp" "$final"
tmp=""
if [[ -n "$db_tmp" ]]; then rm -rf "$db_tmp"; db_tmp=""; fi
chmod 600 "$final"

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$BACKUP_DIR" && sha256sum "$(basename "$final")" > "$(basename "$final").sha256")
elif command -v shasum >/dev/null 2>&1; then
  (cd "$BACKUP_DIR" && shasum -a 256 "$(basename "$final")" > "$(basename "$final").sha256")
else
  rm -f "$final"
  fail "sha256sum or shasum is required"
fi
chmod 600 "$final.sha256"

# Rotate only this script's backup artifacts; never follow symlinks.
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'linkedin-mcp-*.dump.age' -mtime "+$RETENTION_DAYS" -print0 |
while IFS= read -r -d '' old; do
  rm -f -- "$old" "$old.sha256"
done

# Optional off-host S3 copy. Prefer an instance/task IAM role; never store static AWS keys here.
if [[ -n "$S3_URI" ]]; then
  command -v aws >/dev/null 2>&1 || fail "BACKUP_S3_URI is set but AWS CLI is not installed"
  [[ "$S3_URI" == s3://* && "$S3_URI" != *\?* ]] || fail "BACKUP_S3_URI must be an s3://bucket/prefix URI"
  s3_path="${S3_URI#s3://}"
  bucket="${s3_path%%/*}"
  prefix=""
  if [[ "$s3_path" == */* ]]; then prefix="${s3_path#*/}"; fi
  [[ "$bucket" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || fail "BACKUP_S3_URI contains an invalid bucket name"
  if [[ -n "$prefix" ]]; then prefix="${prefix%/}/"; fi
  key="${prefix}$(basename "$final")"
  sse_args=(--sse aws:kms)
  if [[ -n "$S3_KMS_KEY_ID" ]]; then sse_args+=(--sse-kms-key-id "$S3_KMS_KEY_ID"); fi
  aws s3 cp "$final" "s3://$bucket/$key" --only-show-errors "${sse_args[@]}"
  aws s3 cp "$final.sha256" "s3://$bucket/$key.sha256" --only-show-errors "${sse_args[@]}"
  remote_size="$(aws s3api head-object --bucket "$bucket" --key "$key" --query ContentLength --output text)"
  local_size="$(wc -c < "$final")"
  local_size="${local_size//[[:space:]]/}"
  [[ "$remote_size" == "$local_size" ]] || fail "remote S3 backup size does not match local artifact"
  printf "Off-host encrypted copy verified by size: s3://%s/%s\n" "$bucket" "$key"
fi

printf 'Encrypted PostgreSQL backup created: %s\n' "$final"
printf 'SHA-256 sidecar: %s.sha256\n' "$final"
printf 'Retention: %s days\n' "$RETENTION_DAYS"
