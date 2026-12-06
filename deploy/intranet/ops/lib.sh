# Funções comuns dos scripts de operação em intranet (source, não executar).
# VV_ENV_FILE escolhe o arquivo de ambiente (padrão: deploy/intranet/.env).
set -euo pipefail
VV_INTRANET_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VV_REPO_DIR="$(cd "$VV_INTRANET_DIR/../.." && pwd)"
VV_CLOUD_DIR="$VV_REPO_DIR/deploy/cloud"
VV_ENV_FILE="${VV_ENV_FILE:-$VV_INTRANET_DIR/.env}"

VV_COMPOSE_FILES=(-f "$VV_INTRANET_DIR/compose.yaml")
if [ -n "${VV_COMPOSE_EXTRA:-}" ]; then
 # shellcheck disable=SC2206
 VV_COMPOSE_FILES+=($VV_COMPOSE_EXTRA)
fi

log() { printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
die() { log "ERRO: $*" >&2; exit 1; }

resolve_path() { # caminho relativo (a VV_INTRANET_DIR) ou absoluto
 case "$1" in
  /*) printf '%s\n' "$1" ;;
  *) printf '%s\n' "$VV_INTRANET_DIR/$1" ;;
 esac
}

load_env() {
 [ -f "$VV_ENV_FILE" ] || die "arquivo de ambiente ausente: $VV_ENV_FILE (copie de deploy/intranet/.env.example)"
 set -a
 # shellcheck disable=SC1090
 . "$VV_ENV_FILE"
 set +a
 VV_PROJECT="${VV_PROJECT:-vapt-vupt-intranet}"
 VV_POSTGRES_IMAGE="${VV_POSTGRES_IMAGE:-postgres:17}"
 VV_KEYCLOAK_IMAGE="${VV_KEYCLOAK_IMAGE:-keycloak/keycloak:26.4}"
 VV_CADDY_IMAGE="${VV_CADDY_IMAGE:-caddy:2.11}"
 VV_PULL_POLICY="${VV_PULL_POLICY:-never}"
 VV_TLS_MODE="${VV_TLS_MODE:-internal-ca}"
 VV_CADDYFILE="${VV_CADDYFILE:-./caddy/Caddyfile}"
 VV_KC_ADMIN_PORT="${VV_KC_ADMIN_PORT:-8081}"
 VV_KEYCLOAK_BOOTSTRAP_ADMIN="${VV_KEYCLOAK_BOOTSTRAP_ADMIN:-bootstrap-admin}"
}

dc() {
 docker compose --project-directory "$VV_INTRANET_DIR" --env-file "$VV_ENV_FILE" -p "$VV_PROJECT" "${VV_COMPOSE_FILES[@]}" "$@"
}

# curl com verificação TLS estrita (NUNCA -k). Se VV_CA_CERT estiver definida, valida contra a CA interna.
pcurl() {
 local args=()
 if [ -n "${VV_CA_CERT:-}" ]; then
  args+=(--cacert "$(resolve_path "$VV_CA_CERT")")
 fi
 if [ -n "${VV_CURL_RESOLVE:-}" ]; then
  local entry
  for entry in $VV_CURL_RESOLVE; do
   args+=(--resolve "$entry")
  done
 fi
 curl "${args[@]}" "$@"
}

# psql como superusuário local do contêiner (autenticação peer pelo socket; sem senha na linha de comando).
psql_super() { dc exec -T -u postgres postgres psql -v ON_ERROR_STOP=1 -At "$@"; }

wait_healthy() { # serviço, tentativas (3 s cada)
 local id
 for _ in $(seq 1 "${2:-60}"); do
  id=$(dc ps -q "$1")
  if [ -n "$id" ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null)" = healthy ]; then
   return 0
  fi
  sleep 3
 done
 die "serviço $1 não ficou saudável"
}
