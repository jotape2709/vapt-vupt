#!/usr/bin/env bash
# ENSAIO AUTÔNOMO DE INTRANET SEM WAN (Entrega A):
# Separa explicitamente:
#   Fase 1 (preparação online, pulada com VV_OFFLINE_ONLY=1): garante imagens locais do pacote e do cliente virtual.
#   Fase 2 (execução 100% SEM WAN): sobe a pilha de deploy/intranet em redes Docker `internal: true`,
#   valida recusas de configuração, ausência de dados de demonstração, ausência de WAN no servidor e nos
#   clientes, confiança TLS efetiva (com controle negativo sem CA e sem ignoreHTTPSErrors), login OIDC,
#   cadastro, entrada, histórico, replay do mesmo eventId, resposta perdida, conflito de versão entre dois
#   clientes em contêineres/IPs independentes, RBAC, logout, reinício preservando volumes e logs sem segredos.
#
#   bash deploy/intranet/test/drill.sh
#   VV_OFFLINE_ONLY=1 VV_DRILL_IMAGE=vapt-vupt-app:<tag> bash deploy/intranet/test/drill.sh
#   VV_DRILL_SHOTS_DIR=docs/review/intranet-a bash deploy/intranet/test/drill.sh
#   VV_DRILL_KEEP=1 bash deploy/intranet/test/drill.sh
set -euo pipefail

repo="$(cd "$(dirname "$0")/../../.." && pwd)"
intranet="$repo/deploy/intranet"
cloud="$repo/deploy/cloud"
work="${VV_DRILL_WORK:-$(mktemp -d /tmp/vv-intranet-drill.XXXXXX)}"
mkdir -p "$work/sync" "$work/shots"
chmod 700 "$work"
chmod 777 "$work/sync" "$work/shots"
report="$work/report.txt"
: > "$report"
t0=$(date +%s)

step() { printf '\n=== %s\n' "$*"; echo "[$(( $(date +%s) - t0 ))s] $*" >> "$report"; }
note() { echo "$*"; echo "    $*" >> "$report"; }
fail() { echo "ENSAIO INTRANET FALHOU: $*" >&2; echo "FALHOU: $*" >> "$report"; exit 1; }
secret() { printf '%s/@:%%$' "$("$cloud/ops/gen-secret.sh" 35)"; }

PROJECT="${VV_DRILL_PROJECT:-vv-lan-drill}"
APP_HOST="estoque.loja-ensaio.internal"
AUTH_HOST="login.loja-ensaio.internal"
APP_ORIGIN="https://$APP_HOST"
AUTH_ORIGIN="https://$AUTH_HOST"
CLIENT_IMAGE="${VV_DRILL_CLIENT_IMAGE:-vapt-vupt-lan-client:local}"
PG_IMAGE="${VV_POSTGRES_IMAGE:-postgres:17}"
KC_IMAGE="${VV_KEYCLOAK_IMAGE:-keycloak/keycloak:26.4}"
CADDY_IMAGE="${VV_CADDY_IMAGE:-caddy:2.11}"

cleanup() {
 local rc=$?
 if [ "${VV_DRILL_KEEP:-0}" != 1 ]; then
  docker rm -f "${PROJECT}-client-untrusted" "${PROJECT}-client-a" "${PROJECT}-client-b" "${PROJECT}-client-after" >/dev/null 2>&1 || true
  if [ -n "${VV_ENV_FILE:-}" ] && [ -f "$VV_ENV_FILE" ]; then
   docker compose --project-directory "$intranet" --env-file "$VV_ENV_FILE" -p "$PROJECT" \
    -f "$intranet/compose.yaml" -f "$intranet/test/compose.offline.yaml" down -v --remove-orphans >/dev/null 2>&1 || true
  fi
 fi
 return $rc
}
trap cleanup EXIT

# ==============================================================================
# FASE 1: PREPARAÇÃO DAS IMAGENS (pode usar internet; pulada com VV_OFFLINE_ONLY=1)
# ==============================================================================
step "Fase 1 — Preparação das imagens locais (offline_only=${VV_OFFLINE_ONLY:-0})"
image="${VV_DRILL_IMAGE:-}"
if [ -z "$image" ]; then
 image="vapt-vupt-app:intranet-$(git -C "$repo" rev-parse --short HEAD)"
 if [ "${VV_OFFLINE_ONLY:-0}" = 1 ]; then
  docker image inspect "$image" >/dev/null 2>&1 || fail "VV_OFFLINE_ONLY=1 mas imagem $image não está presente localmente"
 else
  VV_BUILD_ARGS="${VV_DRILL_BUILD_ARGS:-}" "$intranet/ops/package-images.sh" build "${image#*:}" >"$work/build-app.log" 2>&1 \
   || { tail -40 "$work/build-app.log"; fail "build da imagem da aplicação"; }
 fi
fi
for img in "$image" "$PG_IMAGE" "$KC_IMAGE" "$CADDY_IMAGE"; do
 docker image inspect "$img" >/dev/null 2>&1 || fail "imagem obrigatória ausente localmente: $img"
done

if ! docker image inspect "$CLIENT_IMAGE" >/dev/null 2>&1 || [ "${VV_REBUILD_CLIENT:-0}" = 1 ]; then
 [ "${VV_OFFLINE_ONLY:-0}" != 1 ] || fail "VV_OFFLINE_ONLY=1 mas imagem de cliente virtual $CLIENT_IMAGE ausente"
 # shellcheck disable=SC2086
 docker build ${VV_DRILL_BUILD_ARGS:-} -f "$intranet/test/Dockerfile.client" -t "$CLIENT_IMAGE" "$repo" >"$work/build-client.log" 2>&1 \
  || { tail -40 "$work/build-client.log"; fail "build da imagem do cliente virtual"; }
fi
note "imagens prontas localmente: app=$image ($(docker image inspect -f '{{.Size}}' "$image" | awk '{printf "%.0f MB", $1/1e6}')), postgres=$PG_IMAGE, keycloak=$KC_IMAGE, caddy=$CADDY_IMAGE, client=$CLIENT_IMAGE"

# Teste opcional do ciclo salvar/carregar pacote offline (VV_TEST_BUNDLE=1)
if [ "${VV_TEST_BUNDLE:-0}" = 1 ]; then
 step "Teste de empacotamento e carga offline (ops/package-images.sh)"
 bundle="$work/vapt-vupt-bundle.tar.gz"
 "$intranet/ops/package-images.sh" build "${image#*:}" --no-pull --out "$bundle" >"$work/bundle-build.log" 2>&1 \
  || { tail -30 "$work/bundle-build.log"; fail "package-images build --out"; }
 "$intranet/ops/package-images.sh" load "$bundle" >"$work/bundle-load.log" 2>&1 \
  || { tail -30 "$work/bundle-load.log"; fail "package-images load"; }
 note "pacote offline exportado, checksum conferido e recarregado: $(du -h "$bundle" | cut -f1)"
fi

# ==============================================================================
# FASE 2: EXECUÇÃO 100% SEM WAN (VV_PULL_POLICY=never + redes Docker internal:true)
# ==============================================================================
step "Fase 2 — CA interna e configuração descartável da intranet (sem WAN)"
"$intranet/ops/init-ca.sh" --dir "$work/tls" --name "Vapt-Vupt Intranet Ensaio CA" --days 30 | sed 's/^/    /' | tee -a "$report"

kc_admin_pw=$(secret)
cat > "$work/intranet.env" <<ENV
VV_PROJECT=$PROJECT
VV_APP_IMAGE=$image
VV_POSTGRES_IMAGE=$PG_IMAGE
VV_KEYCLOAK_IMAGE=$KC_IMAGE
VV_CADDY_IMAGE=$CADDY_IMAGE
VV_PULL_POLICY=never
VV_APP_ORIGIN=$APP_ORIGIN
VV_AUTH_ORIGIN=$AUTH_ORIGIN
VV_LISTEN_IP=127.0.0.1
VV_HTTP_PORT=80
VV_HTTPS_PORT=443
VV_KC_ADMIN_PORT=18089
VV_TLS_MODE=internal-ca
VV_CADDYFILE=./caddy/Caddyfile
VV_TLS_DIR=$work/tls
VV_CA_CERT=$work/tls/root.crt
VV_POSTGRES_PASSWORD='$(secret)'
VV_MIGRATOR_PASSWORD='$(secret)'
VV_RUNTIME_PASSWORD='$(secret)'
VV_KEYCLOAK_DB_PASSWORD='$(secret)'
VV_KEYCLOAK_BOOTSTRAP_ADMIN=bootstrap-admin
VV_KEYCLOAK_BOOTSTRAP_PASSWORD='$kc_admin_pw'
VV_OIDC_CLIENT_SECRET='$(secret)'
VV_KEYCLOAK_MEMORY=1024m
VV_APP_MEMORY=512m
VV_SESSION_IDLE_MINUTES=30
VV_SESSION_ABSOLUTE_HOURS=12
VV_DRILL_APP_HOST=$APP_HOST
VV_DRILL_AUTH_HOST=$AUTH_HOST
ENV
chmod 600 "$work/intranet.env"

export VV_ENV_FILE="$work/intranet.env"
export VV_COMPOSE_EXTRA="-f $intranet/test/compose.offline.yaml"
export VV_SKIP_HOST_VERIFY=1   # verificação HTTPS acontece de dentro da LAN isolada (sem portas no host)
# shellcheck disable=SC1091
source "$intranet/ops/lib.sh"
load_env

dc down -v --remove-orphans >/dev/null 2>&1 || true

step "Recusas obrigatórias: modelo vazio, senha dev-only e origem localhost"
cp "$intranet/.env.example" "$work/example.env"; chmod 600 "$work/example.env"
if VV_ENV_FILE="$work/example.env" "$intranet/ops/preflight.sh" >"$work/preflight-example.log" 2>&1; then
 fail "preflight aceitou .env.example"
fi
note "preflight recusou .env.example ($(grep -c '✗' "$work/preflight-example.log") problemas)"

sed "s|^VV_APP_ORIGIN=.*|VV_APP_ORIGIN=https://localhost|" "$work/intranet.env" >"$work/localhost.env"; chmod 600 "$work/localhost.env"
if VV_ENV_FILE="$work/localhost.env" "$intranet/ops/preflight.sh" >"$work/preflight-localhost.log" 2>&1; then
 fail "preflight aceitou localhost na intranet"
fi
note "preflight recusou origem localhost na intranet"

sed "s/^VV_PROJECT=.*/VV_PROJECT=${PROJECT}-neg/; s/^VV_RUNTIME_PASSWORD=.*/VV_RUNTIME_PASSWORD='dev-only-runtime-0000000000000'/" "$work/intranet.env" >"$work/neg.env"; chmod 600 "$work/neg.env"
if VV_ENV_FILE="$work/neg.env" "$intranet/ops/preflight.sh" >"$work/preflight-neg.log" 2>&1; then
 fail "preflight aceitou senha dev-only"
fi
VV_ENV_FILE="$work/neg.env" bash -c "source '$intranet/ops/lib.sh'; load_env; dc up -d postgres >/dev/null 2>&1 || true; sleep 8; dc logs postgres > '$work/neg-init.log' 2>&1 || true; dc down -v --remove-orphans >/dev/null 2>&1 || true"
grep -q 'init: VV_RUNTIME_PASSWORD' "$work/neg-init.log" || fail "init do PostgreSQL aceitou senha dev-only"
note "preflight e init do PostgreSQL recusaram senha dev-only"

step "Instalação limpa da intranet (ops/install.sh, pull_policy=never, redes internal:true)"
s=$(date +%s)
"$intranet/ops/install.sh" >"$work/install.log" 2>&1 || { tail -50 "$work/install.log"; fail "ops/install.sh"; }
note "install.sh concluído em $(( $(date +%s) - s ))s sem puxar nenhuma imagem"
grep -E 'Preflight intranet aprovado|Instalação intranet concluída' "$work/install.log" | sed 's/^/    /' | tee -a "$report"

step "Estado inicial limpo (zero empresas e zero usuários de demonstração)"
org_count=$(psql_super -d vapt_vupt -c "SELECT count(*) FROM organizations")
kc_user_count=$(psql_super -d keycloak -c "SELECT count(*) FROM user_entity u JOIN realm r ON r.id=u.realm_id WHERE r.name='vapt'")
[ "$org_count" = "0" ] || fail "instalação iniciou com $org_count organização(ões)"
[ "$kc_user_count" = "0" ] || fail "realm vapt iniciou com $kc_user_count usuário(s)"
note "banco vapt_vupt com 0 empresas e realm vapt com 0 usuários (nenhum dado de demonstração)"

step "Exposição de rede e prova de isolamento WAN no servidor"
published=$(docker ps --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Names}} {{.Ports}}')
echo "$published" | grep -q -- '->' && fail "serviços publicaram portas no host durante o ensaio isolado: $published"
for svc in app keycloak caddy postgres; do
 cid=$(dc ps -q "$svc")
 nets=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$cid")
 for net in $nets; do
  is_int=$(docker network inspect -f '{{.Internal}}' "$net")
  [ "$is_int" = "true" ] || fail "serviço $svc conectado à rede não-interna $net"
 done
done
# Prova ativa a partir da API (contêiner app): tentativa TCP/HTTPS para 1.1.1.1 falha
if dc exec -T app node -e "fetch('https://1.1.1.1', {signal: AbortSignal.timeout(3000)}).then(()=>process.exit(0),()=>process.exit(1))" 2>/dev/null; then
 fail "contêiner app conseguiu alcançar 1.1.1.1 (WAN não isolada)"
fi
users=$(psql_super -d vapt_vupt -c "SELECT coalesce(string_agg(DISTINCT usename, ','), '') FROM pg_stat_activity WHERE datname='vapt_vupt' AND usename<>'postgres'")
[ "$users" = "vv_runtime" ] || fail "conexões inesperadas no banco: $users"
note "todos os 4 serviços estão exclusivamente em redes Docker internal=true (sem WAN); app -> 1.1.1.1 falhou; banco acessado só por vv_runtime"

step "Provisionamento explícito descartável (ops/provision.sh drill)"
"$intranet/ops/provision.sh" drill --out "$work/drill-creds.env" | sed 's/^/    /' | tee -a "$report"
# shellcheck disable=SC1090
source "$work/drill-creds.env"

LAN_NET="${PROJECT}_intranet_lan"
run_client() { # nome, role, trust_ca, log_file
 local cname="$1" role="$2" trust="$3" logfile="$4"
 docker run --rm --name "$cname" --network "$LAN_NET" \
  -v "$intranet/test/client-run.sh:/usr/local/bin/client-run.sh:ro" \
  -v "$work/tls/root.crt:/ca/root.crt:ro" \
  -v "$work/sync:/sync" \
  -v "$work/shots:/shots" \
  -e "TRUST_CA=$trust" \
  -e "E2E_INTRANET_ROLE=$role" \
  -e "E2E_BASE_URL=$APP_ORIGIN" \
  -e "E2E_AUTH_ORIGIN=$AUTH_ORIGIN" \
  -e "VV_DRILL_APP_HOST=$APP_HOST" \
  -e "VV_DRILL_AUTH_HOST=$AUTH_HOST" \
  -e "E2E_SYNC_DIR=/sync" \
  -e "E2E_SCREENSHOTS_DIR=/shots" \
  -e "E2E_OWNER_USER=$DRILL_OWNER_USER" \
  -e "E2E_OWNER_PASSWORD=$DRILL_OWNER_PASSWORD" \
  -e "E2E_OPERATOR_USER=$DRILL_OPERATOR_USER" \
  -e "E2E_OPERATOR_PASSWORD=$DRILL_OPERATOR_PASSWORD" \
  -e "E2E_RUN_ID=A$(date +%H%M%S)" \
  "$CLIENT_IMAGE" >"$logfile" 2>&1
}

step "Controle negativo TLS: cliente na LAN SEM a CA instalada deve ser recusado"
run_client "${PROJECT}-client-untrusted" untrusted-tls 0 "$work/client-untrusted.log" \
 || { cat "$work/client-untrusted.log"; fail "controle negativo TLS"; }
grep -E '✓|passed' "$work/client-untrusted.log" | sed 's/^/    /' | tee -a "$report"

step "Dois clientes independentes na LAN sem WAN (client-a desktop + client-b móvel, TLS estrito)"
run_client "${PROJECT}-client-a" client-a 1 "$work/client-a.log" & pid_a=$!
run_client "${PROJECT}-client-b" client-b 1 "$work/client-b.log" & pid_b=$!

rc_a=0; rc_b=0
wait "$pid_a" || rc_a=$?
wait "$pid_b" || rc_b=$?
if [ "$rc_a" != 0 ] || [ "$rc_b" != 0 ]; then
 echo "--- client-a (rc=$rc_a) ---"; cat "$work/client-a.log"
 echo "--- client-b (rc=$rc_b) ---"; cat "$work/client-b.log"
 fail "fluxo dos dois clientes na LAN (rc_a=$rc_a, rc_b=$rc_b)"
fi
note "client-a (desktop 1440px, contêiner independente):"
grep -E 'Cliente virtual|✓|passed' "$work/client-a.log" | sed 's/^/      /' | tee -a "$report"
note "client-b (móvel 390px, contêiner independente):"
grep -E 'Cliente virtual|Atualização automática|Atualização durante paginação|✓|passed' "$work/client-b.log" | sed 's/^/      /' | tee -a "$report"

step "Reinício completo preservando volumes (100% sem WAN, pull_policy=never)"
s=$(date +%s)
dc restart postgres keycloak app caddy >/dev/null
wait_healthy postgres 40
wait_healthy keycloak 80
wait_healthy app 60
wait_healthy caddy 30
note "serviços reiniciados e saudáveis em $(( $(date +%s) - s ))s mantendo pgdata e caddy_data"

step "Cliente limpo pós-reinício na LAN sem WAN (conferência de saldo, histórico e unicidade)"
run_client "${PROJECT}-client-after" after-restart 1 "$work/client-after.log" \
 || { cat "$work/client-after.log"; fail "verificação pós-reinício"; }
grep -E 'Cliente virtual|✓|passed' "$work/client-after.log" | sed 's/^/    /' | tee -a "$report"

step "Logs sem segredos, senhas ou códigos OIDC"
dc logs --no-color >"$work/compose.log" 2>&1
leaks=0
for v in VV_POSTGRES_PASSWORD VV_MIGRATOR_PASSWORD VV_RUNTIME_PASSWORD VV_KEYCLOAK_DB_PASSWORD VV_KEYCLOAK_BOOTSTRAP_PASSWORD VV_OIDC_CLIENT_SECRET DRILL_OWNER_PASSWORD DRILL_OPERATOR_PASSWORD; do
 grep -qF -- "${!v}" "$work/compose.log" && { echo "VAZAMENTO: $v aparece nos logs"; leaks=1; }
done
grep -qE 'auth/callback\?[^ "]*code=' "$work/compose.log" && { echo "VAZAMENTO: código OIDC aparece nos logs"; leaks=1; }
[ "$leaks" = 0 ] || fail "segredos encontrados nos logs"
note "$(wc -l < "$work/compose.log") linhas de log dos 4 serviços: zero segredos, senhas ou códigos OIDC"

if [ -n "${VV_DRILL_SHOTS_DIR:-}" ]; then
 mkdir -p "$VV_DRILL_SHOTS_DIR"
 cp -f "$work/shots"/*.png "$VV_DRILL_SHOTS_DIR/" 2>/dev/null || true
 note "capturas salvas em: $VV_DRILL_SHOTS_DIR"
fi

step "ENSAIO INTRANET CONCLUÍDO em $(( $(date +%s) - t0 ))s (clientes virtuais; validação física em aparelhos reais segue pendente)"
echo
cat "$report"
