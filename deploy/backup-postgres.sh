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
trap 'rm -f "$tmp"' EXIT

# pg_dump streams directly into age: plaintext is never written to disk.
docker compose exec -T db pg_dump --format=custom --no-owner --no-acl --username=lkm linkedin_mcp \
  | age --recipient "$RECIPIENT" --output "$tmp"

[[ -s "$tmp" ]] || fail "backup stream produced an empty encrypted file"
mv "$tmp" "$final"
trap - EXIT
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
