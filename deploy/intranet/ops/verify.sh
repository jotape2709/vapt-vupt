#!/usr/bin/env bash
# Verifica a instalação intranet: exposição de portas, HTTPS confiável (sem -k), /ready,
# emissor e redirect OIDC (PKCE S256), bloqueio do console /admin na LAN e papel restrito no banco.
source "$(dirname "$0")/lib.sh"
load_env

log "Verificando exposição de portas"
published=$(docker ps --filter "label=com.docker.compose.project=$VV_PROJECT" --format '{{.Label "com.docker.compose.service"}} {{.Ports}}')
echo "$published" | grep -E '^postgres ' | grep -q -- '->' && die "PostgreSQL com porta publicada"
echo "$published" | grep -E '^app ' | grep -q -- '->' && die "API publicada diretamente sem o proxy"
if echo "$published" | grep -E '^keycloak ' | grep -q -- '->'; then
 echo "$published" | grep -E '^keycloak ' | grep -q '127.0.0.1:' || die "Keycloak exposto fora de 127.0.0.1"
fi

log "Verificando HTTPS confiável e prontidão em $VV_APP_ORIGIN"
for _ in $(seq 1 30); do
 pcurl -fsS -m 5 -o /dev/null "$VV_APP_ORIGIN/ready" 2>/dev/null && break
 sleep 2
done
ready=$(pcurl -fsS -m 15 "$VV_APP_ORIGIN/ready")
grep -q '"ready"' <<<"$ready" || die "/ready inesperado: $ready"
echo "  ✓ /ready -> $ready"

hsts=$(pcurl -sI -m 15 "$VV_APP_ORIGIN/app" | tr -d '\r' | grep -i '^strict-transport-security:' || true)
[ -n "$hsts" ] || die "cabeçalho Strict-Transport-Security ausente em $VV_APP_ORIGIN/app"
echo "  ✓ $hsts"

code=$(pcurl -s -o /dev/null -w '%{http_code}' -m 15 "$VV_APP_ORIGIN/api/session")
[ "$code" = 401 ] || die "/api/session sem sessão deveria responder 401 (recebeu $code)"
echo "  ✓ /api/session anônimo -> HTTP 401"

log "Verificando descoberta OIDC, redirect e bloqueio de /admin em $VV_AUTH_ORIGIN"
issuer=$(pcurl -fsS -m 15 "$VV_AUTH_ORIGIN/realms/vapt/.well-known/openid-configuration" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("issuer",""))')
[ "$issuer" = "$VV_AUTH_ORIGIN/realms/vapt" ] || die "emissor divergente: obtido '$issuer', esperado '$VV_AUTH_ORIGIN/realms/vapt'"
echo "  ✓ emissor OIDC coerente: $issuer"

location=$(pcurl -s -o /dev/null -w '%{redirect_url}' -m 15 "$VV_APP_ORIGIN/auth/login")
case "$location" in
 "$VV_AUTH_ORIGIN/realms/vapt/protocol/openid-connect/auth?"*) ;;
 *) die "/auth/login não redirecionou para $VV_AUTH_ORIGIN: $location" ;;
esac
expected_cb=$(python3 -I -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1] + "/auth/callback", safe=""))' "$VV_APP_ORIGIN")
case "$location" in
 *"redirect_uri=$expected_cb"* ) ;;
 *) die "redirect_uri divergente em /auth/login: $location" ;;
esac
case "$location" in
 *"code_challenge_method=S256"* ) ;;
 *) die "PKCE S256 ausente em /auth/login" ;;
esac
echo "  ✓ /auth/login redireciona com PKCE S256 e callback coerente"

admin_code=$(pcurl -s -o /dev/null -w '%{http_code}' -m 15 "$VV_AUTH_ORIGIN/admin/")
[ "$admin_code" = 404 ] || die "console administrativo do Keycloak exposto pela LAN (HTTP $admin_code)"
echo "  ✓ /admin/ pela LAN -> HTTP 404 (bloqueado)"

users=$(psql_super -d vapt_vupt -c "SELECT coalesce(string_agg(DISTINCT usename, ','), '') FROM pg_stat_activity WHERE datname='vapt_vupt' AND usename<>'postgres'")
[ "$users" = "vv_runtime" ] || die "conexões inesperadas no banco vapt_vupt: '$users'"
echo "  ✓ aplicação conectada exclusivamente como vv_runtime"

log "Verificação intranet aprovada."
