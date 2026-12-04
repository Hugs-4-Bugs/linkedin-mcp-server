#!/usr/bin/env bash
# Deployment verification (issues #52/#10 — ChatGPT Cloud connector).
# Probes a DEPLOYED base URL end-to-end exactly the way the ChatGPT
# connector will: liveness, readiness, OAuth discovery (RFC 9728/8414),
# dynamic client registration (RFC 7591), the authorization round-trip
# (PKCE S256) and a bearer-authenticated MCP initialize on /mcp.
#
# Usage:
#   ./verify-deployment.sh https://your-host.example.com
#   printf "Admin password: "; read -r -s VERIFY_PASSWORD; printf "\\n"
#   export VERIFY_PASSWORD; VERIFY_USERNAME=admin ./verify-deployment.sh https://your-host.example.com
#   unset VERIFY_PASSWORD
#
# - With VERIFY_USERNAME + VERIFY_PASSWORD: also drives authorize (inline
#   sign-in + consent) and token exchange against the live host. The password
#   is piped to curl on stdin; it is never a command-line argument.
# - Without: read-only probes only (healthz/ready/well-known/register).
#
# Exits non-zero if any check fails; prints one PASS/FAIL line
# per check. Secrets are never printed or passed in process arguments;
# transient bearer config is private and deleted automatically on exit.
set -u
umask 077

BASE="${1:?usage: verify-deployment.sh <base-url>}"
TMP_DIR="$(mktemp -d)"
AUTH_CONFIG="$TMP_DIR/auth.conf"
trap 'rm -rf "$TMP_DIR"' EXIT
if [ "${2:-}" != "" ] || [ "${3:-}" != "" ]; then
  echo "Do not pass credentials as command-line arguments; set VERIFY_USERNAME and VERIFY_PASSWORD in the environment." >&2
  exit 2
fi
USER_NAME="${VERIFY_USERNAME:-}"
USER_PASS="${VERIFY_PASSWORD:-}"
unset VERIFY_USERNAME VERIFY_PASSWORD
BASE="${BASE%/}"
case "$BASE" in
  https://*) ;;
  *) echo "base URL must use HTTPS for remote-client verification" >&2; exit 2 ;;
esac

PASS=0; FAIL=0
check() { # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "PASS  $1"; PASS=$((PASS+1));
  else echo "FAIL  $1 (expected $2, got $3)"; FAIL=$((FAIL+1)); fi
}

json_field() { # json_field <json> <key> — crude grep for "key":"value"
  printf '%s' "$1" | grep -o "\"$2\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" | head -1 | sed 's/.*"\([^"]*\)"$/\1/'
}

# --- liveness + readiness ---
check "healthz responds ok" "200" "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/healthz")"
check "ready responds ok"   "200" "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/ready")"

# --- OAuth discovery (RFC 9728 then 8414) ---
PR_JSON="$(curl -s "$BASE/.well-known/oauth-protected-resource")"
check "protected-resource metadata present" "1" "$(printf '%s' "$PR_JSON" | grep -c '"authorization_servers"')"
check "protected resource is the /mcp endpoint" "$BASE/mcp" "$(json_field "$PR_JSON" resource)"
# authorization_servers is a JSON ARRAY — take its first string element.
AS="$(printf '%s' "$PR_JSON" | grep -o '"authorization_servers"[[:space:]]*:[[:space:]]*\[[^]]*\]' | grep -o 'https\?://[^"]*' | head -1)"
check "authorization server is the deployment origin" "$BASE" "$AS"
AS_JSON="$(curl -s "$BASE/.well-known/oauth-authorization-server")"
check "AS metadata advertises authorize endpoint" "$BASE/oauth/authorize" "$(json_field "$AS_JSON" authorization_endpoint)"
check "AS metadata advertises token endpoint"       "$BASE/oauth/token"    "$(json_field "$AS_JSON" token_endpoint)"
check "AS metadata advertises registration endpoint" "$BASE/oauth/register" "$(json_field "$AS_JSON" registration_endpoint)"
check "AS metadata advertises PKCE S256" "1" "$(printf '%s' "$AS_JSON" | grep -c '"S256"')"

# --- dynamic client registration (RFC 7591) ---
REG_JSON="$(curl -s -X POST "$BASE/oauth/register" -H 'content-type: application/json' \
  -d '{"client_name":"deployment-verifier","redirect_uris":["https://chatgpt.com/connector_platform_oauth_redirect"],"grant_types":["authorization_code","refresh_token"]}')"
CLIENT_ID="$(json_field "$REG_JSON" client_id)"
CLIENT_SECRET="$(json_field "$REG_JSON" client_secret)"
check "DCR issues a client id" "1" "$([ -n "$CLIENT_ID" ] && echo 1 || echo 0)"

# --- 401 on /mcp carries WWW-Authenticate (connector discovery path) ---
WWW="$(curl -s -o /dev/null -D - -X POST "$BASE/mcp" -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28","capabilities":{},"clientInfo":{"name":"verifier","version":"1"}}}' \
  | grep -i '^www-authenticate:' | tr -d '\r')"
check "unauthenticated /mcp -> 401" "401" "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/mcp" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28","capabilities":{},"clientInfo":{"name":"verifier","version":"1"}}}')"
check "401 carries WWW-Authenticate resource_metadata" "1" "$(printf '%s' "$WWW" | grep -c 'resource_metadata=')"

# --- full handshake (only with credentials) ---
if [ -n "$USER_NAME" ] && [ -n "$USER_PASS" ]; then
  REDIRECT_URI="https://chatgpt.com/connector_platform_oauth_redirect"
  VERIFIER="deploymentverifierdeploymentverifierdeploymentverifier42"
  CHALLENGE="$(printf '%s' "$VERIFIER" | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d '=')"
  # inline sign-in + consent in one POST (the cold-connector flow). Password
  # is supplied through stdin so it is absent from curl's process arguments.
  LOCATION="$(printf '%s' "$USER_PASS" | curl -s -o /dev/null -w '%{redirect_url}' -X POST "$BASE/oauth/authorize" \
    -H "Origin: $BASE" \
    -H 'content-type: application/x-www-form-urlencoded' \
    --data-urlencode "client_id=$CLIENT_ID" \
    --data-urlencode "redirect_uri=$REDIRECT_URI" \
    --data-urlencode "response_type=code" \
    --data-urlencode "code_challenge=$CHALLENGE" \
    --data-urlencode "code_challenge_method=S256" \
    --data-urlencode "state=verify" \
    --data-urlencode "username=$USER_NAME" \
    --data-urlencode "password@-" \
    --data-urlencode "consent=yes")"
  CODE="$(printf '%s' "$LOCATION" | grep -oE 'code=[^&]*' | cut -d= -f2)"
  check "authorize round-trip issues a code" "1" "$([ -n "$CODE" ] && echo 1 || echo 0)"
  check "authorize redirect carries iss (RFC 9207)" "1" "$(printf '%s' "$LOCATION" | grep -c 'iss=')"

  # Keep the client secret, authorization code and PKCE verifier out of
  # curl's process arguments: the form body is piped through stdin.
  TOKEN_JSON="$(printf 'grant_type=authorization_code&client_id=%s&client_secret=%s&code=%s&redirect_uri=%s&code_verifier=%s' \
    "$CLIENT_ID" "$CLIENT_SECRET" "$CODE" "$REDIRECT_URI" "$VERIFIER" \
    | curl -s -X POST "$BASE/oauth/token" -H 'content-type: application/x-www-form-urlencoded' --data-binary @-)"
  ACCESS="$(json_field "$TOKEN_JSON" access_token)"
  check "token exchange issues a bearer token" "1" "$([ -n "$ACCESS" ] && echo 1 || echo 0)"
  printf 'header = "Authorization: Bearer %s"\n' "$ACCESS" > "$AUTH_CONFIG"
  unset TOKEN_JSON ACCESS CLIENT_SECRET CODE VERIFIER

  # bearer-authenticated MCP initialize — the token is read from a private
  # temporary curl config file, not exposed in curl's process arguments.
  INIT_STATUS="$(curl -s -o /dev/null -w '%{http_code}' --config "$AUTH_CONFIG" -X POST "$BASE/mcp" \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28","capabilities":{},"clientInfo":{"name":"verifier","version":"1"}}}')"
  check "bearer initialize on /mcp succeeds" "200" "$INIT_STATUS"
else
  echo "NOTE  credentials not supplied: authorize/token/bearer steps skipped (read-only probes only)"
fi

unset USER_NAME USER_PASS
echo
echo "result: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] || exit 1
exit 0
