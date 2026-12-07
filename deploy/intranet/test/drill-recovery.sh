#!/usr/bin/env bash
# ENSAIO COMPLETO DE BACKUP OFFLINE, FILA PENDENTE E RECUPERAÇÃO LIMPA DA INTRANET (Entrega C):
#
# Prova de ponta a ponta em ambiente descartável (sem WAN nos serviços/clientes da loja):
#   1. Instalação limpa da intranet (pull_policy=never, redes internal:true) + 3 perfis (owner, operator, viewer).
#   2. Cadastro e 3 movimentações pré-backup (+12, -3, +5 -> saldo 14 un) via cliente virtual HTTPS (TLS estrito).
#   3. Backup cifrado SEM internet (ops/backup.sh com rclone isolado em rede internal:true):
#      - cópia local cifrada com age e SHA-256 validado, zero texto claro;
#      - envio externo marcado como PENDENTE na fila durável (0 arquivos no destino externo).
#   4. Reinício completo do servidor (stop + up -d): fila pendente e estado sobrevivem ao reinício;
#      nova tentativa ainda offline devolve saída 2 e mantém a fila intacta.
#   5. Conexão volta: ops/backup-sync.sh retoma, envia e verifica com rclone check --one-way; fila zera
#      e segunda execução confirma idempotência.
#   6. Janela RPO: 2 novas movimentações (+4, -1 -> 17 un) ocorrem APÓS a última cópia disponível.
#   7. Perda total do servidor (down -v + remoção dos backups locais) e recuperação em instalação LIMPA
#      (novo projeto Compose vazio, pull_policy=never, redes internal:true) usando apenas o destino externo
#      e o cofre fora do servidor (.env, CA TLS e chave privada age).
#   8. Validação na instalação restaurada: chave age errada recusada, todos os invariantes SQL/Keycloak,
#      sessões anteriores invalidadas, login HTTPS com 3 contas recuperadas (operator, viewer, owner),
#      conferência de permissões, saldo (14 un), nova entrada (+2 -> 16 un) e histórico completo.
#   9. Medição explícita do tempo até voltar a operar (RTO) e das movimentações potencialmente perdidas
#      conforme o horário da última cópia disponível (RPO), além da auditoria de logs/estado sem segredos.
#
#   bash deploy/intranet/test/drill-recovery.sh
#   VV_OFFLINE_ONLY=1 VV_DRILL_IMAGE=vapt-vupt-app:<tag> bash deploy/intranet/test/drill-recovery.sh
set -euo pipefail

repo="$(cd "$(dirname "$0")/../../.." && pwd)"
intranet="$repo/deploy/intranet"
cloud="$repo/deploy/cloud"
work="${VV_DRILL_WORK:-$(mktemp -d /tmp/vv-intranet-recovery.XXXXXX)}"
mkdir -p "$work/sync" "$work/vault" "$work/backups-src" "$work/restore-in"
chmod 700 "$work" "$work/vault"
chmod 777 "$work/sync"
report="$work/report.txt"
: > "$report"
t0=$(date +%s)

step() { printf '\n=== %s\n' "$*"; echo "[$(( $(date +%s) - t0 ))s] $*" >> "$report"; }
note() { echo "$*"; echo "    $*" >> "$report"; }
fail() { echo "ENSAIO RECUPERAÇÃO INTRANET FALHOU: $*" >&2; echo "FALHOU: $*" >> "$report"; exit 1; }
rnd() { head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-40; }
secret() { printf '%s/@:%%$' "$("$cloud/ops/gen-secret.sh" 35)"; }

SRC_PROJECT="${VV_DRILL_SRC_PROJECT:-vv-lan-rec-src}"
DST_PROJECT="${VV_DRILL_DST_PROJECT:-vv-lan-rec-dst}"
OFFSITE_NAME="${SRC_PROJECT}-offsite"
OFFSITE_VOL="${SRC_PROJECT}_offsite_vol"
WAN_NET="${SRC_PROJECT}_wan_sim"
APP_HOST="estoque.loja-rec.internal"
AUTH_HOST="login.loja-rec.internal"
APP_ORIGIN="https://$APP_HOST"
AUTH_ORIGIN="https://$AUTH_HOST"
CLIENT_IMAGE="${VV_DRILL_CLIENT_IMAGE:-vapt-vupt-lan-client:local}"
PG_IMAGE="${VV_POSTGRES_IMAGE:-postgres:17}"
KC_IMAGE="${VV_KEYCLOAK_IMAGE:-keycloak/keycloak:26.4}"
CADDY_IMAGE="${VV_CADDY_IMAGE:-caddy:2.11}"
RCLONE_IMAGE="${VV_RCLONE_IMAGE:-rclone/rclone:1.71}"

cleanup() {
 local rc=$?
 if [ "${VV_DRILL_KEEP:-0}" != 1 ]; then
  docker rm -f "${SRC_PROJECT}-client-seed" "${SRC_PROJECT}-client-rpo" "${DST_PROJECT}-client-verify" "$OFFSITE_NAME" >/dev/null 2>&1 || true
  if [ -f "$work/src.env" ]; then
   docker compose --project-directory "$intranet" --env-file "$work/src.env" -p "$SRC_PROJECT" \
    -f "$intranet/compose.yaml" -f "$intranet/test/compose.offline.yaml" down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  if [ -f "$work/vault/restore.env" ]; then
   docker compose --project-directory "$intranet" --env-file "$work/vault/restore.env" -p "$DST_PROJECT" \
    -f "$intranet/compose.yaml" -f "$intranet/test/compose.offline.yaml" down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  docker volume rm "$OFFSITE_VOL" >/dev/null 2>&1 || true
  docker network rm "$WAN_NET" >/dev/null 2>&1 || true
 fi
 return $rc
}
trap cleanup EXIT

# ==============================================================================
# FASE 1: PRÉ-REQUISITOS E IMAGENS LOCAIS
# ==============================================================================
step "Fase 1 — Pré-requisitos e imagens locais (offline_only=${VV_OFFLINE_ONLY:-0})"
for bin in age age-keygen openssl python3 docker; do
 command -v "$bin" >/dev/null 2>&1 || fail "dependência ausente no host: $bin"
done

image="${VV_DRILL_IMAGE:-}"
if [ -z "$image" ]; then
 image="vapt-vupt-app:intranet-$(git -C "$repo" rev-parse --short HEAD)"
 if [ "${VV_OFFLINE_ONLY:-0}" = 1 ]; then
  docker image inspect "$image" >/dev/null 2>&1 || fail "VV_OFFLINE_ONLY=1 mas imagem $image ausente localmente"
 else
  VV_BUILD_ARGS="${VV_DRILL_BUILD_ARGS:-}" "$intranet/ops/package-images.sh" build "${image#*:}" --with-rclone >"$work/build-app.log" 2>&1 \
   || { tail -40 "$work/build-app.log"; fail "build da imagem da aplicação"; }
 fi
fi
for img in "$image" "$PG_IMAGE" "$KC_IMAGE" "$CADDY_IMAGE" "$RCLONE_IMAGE"; do
 if ! docker image inspect "$img" >/dev/null 2>&1; then
  [ "${VV_OFFLINE_ONLY:-0}" != 1 ] || fail "VV_OFFLINE_ONLY=1 mas imagem $img ausente localmente"
  docker pull "$img" >/dev/null
 fi
done
if ! docker image inspect "$CLIENT_IMAGE" >/dev/null 2>&1 || [ "${VV_REBUILD_CLIENT:-0}" = 1 ]; then
 [ "${VV_OFFLINE_ONLY:-0}" != 1 ] || fail "VV_OFFLINE_ONLY=1 mas cliente virtual $CLIENT_IMAGE ausente"
 # shellcheck disable=SC2086
 docker build ${VV_DRILL_BUILD_ARGS:-} -f "$intranet/test/Dockerfile.client" -t "$CLIENT_IMAGE" "$repo" >"$work/build-client.log" 2>&1 \
  || { tail -40 "$work/build-client.log"; fail "build do cliente virtual"; }
fi
note "imagens prontas: app=$image, postgres=$PG_IMAGE, keycloak=$KC_IMAGE, caddy=$CADDY_IMAGE, rclone=$RCLONE_IMAGE, client=$CLIENT_IMAGE"

# ==============================================================================
# FASE 2: COFRE FORA DO SERVIDOR, S3 SIMULADO E INSTALAÇÃO INICIAL SEM WAN
# ==============================================================================
step "Fase 2 — Cofre fora do servidor (CA + chave privada age) e destino externo simulado (rclone serve s3)"
"$intranet/ops/init-ca.sh" --dir "$work/vault/tls" --name "Vapt-Vupt Intranet Recuperação CA" --days 30 | sed 's/^/    /' | tee -a "$report"
age-keygen -o "$work/vault/age-identity.txt" 2>/dev/null
chmod 600 "$work/vault/age-identity.txt"
age_recipient=$(age-keygen -y "$work/vault/age-identity.txt")
note "par de chaves age gerado: pública no .env (age1...), privada isolada em $work/vault/age-identity.txt (fora do servidor)"

docker rm -f "$OFFSITE_NAME" >/dev/null 2>&1 || true
docker volume rm "$OFFSITE_VOL" >/dev/null 2>&1 || true
docker network rm "$WAN_NET" >/dev/null 2>&1 || true
docker network create "$WAN_NET" >/dev/null
offkey=$(rnd) offsecret=$(rnd)
docker run -d --name "$OFFSITE_NAME" --network "$WAN_NET" -v "$OFFSITE_VOL:/srv" "$RCLONE_IMAGE" \
 serve s3 /srv --addr :8080 --auth-key "$offkey,$offsecret" >/dev/null
docker run --rm --entrypoint mkdir -v "$OFFSITE_VOL:/srv" "$RCLONE_IMAGE" -p /srv/vv-intranet-offsite

cat > "$work/vault/backup.env" <<ENV
RCLONE_CONFIG_OFFSITE_TYPE=s3
RCLONE_CONFIG_OFFSITE_PROVIDER=Rclone
RCLONE_CONFIG_OFFSITE_ENDPOINT=http://$OFFSITE_NAME:8080
RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID=$offkey
RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY=$offsecret
RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET=true
ENV
chmod 600 "$work/vault/backup.env"
cp "$work/vault/backup.env" "$work/src-backup.env"
chmod 600 "$work/src-backup.env"

pg_pw=$(secret) mig_pw=$(secret) rt_pw=$(secret) kc_db_pw=$(secret) kc_admin_pw=$(secret) oidc_sec=$(secret)

write_env() { # destino, project, backup_dir
 cat > "$1" <<ENV
VV_PROJECT=$2
VV_APP_IMAGE=$image
VV_POSTGRES_IMAGE=$PG_IMAGE
VV_KEYCLOAK_IMAGE=$KC_IMAGE
VV_CADDY_IMAGE=$CADDY_IMAGE
VV_RCLONE_IMAGE=$RCLONE_IMAGE
VV_PULL_POLICY=never
VV_APP_ORIGIN=$APP_ORIGIN
VV_AUTH_ORIGIN=$AUTH_ORIGIN
VV_LISTEN_IP=127.0.0.1
VV_HTTP_PORT=80
VV_HTTPS_PORT=443
VV_KC_ADMIN_PORT=18095
VV_TLS_MODE=internal-ca
VV_CADDYFILE=./caddy/Caddyfile
VV_TLS_DIR=$work/vault/tls
VV_CA_CERT=$work/vault/tls/root.crt
VV_POSTGRES_PASSWORD='$pg_pw'
VV_MIGRATOR_PASSWORD='$mig_pw'
VV_RUNTIME_PASSWORD='$rt_pw'
VV_KEYCLOAK_DB_PASSWORD='$kc_db_pw'
VV_KEYCLOAK_BOOTSTRAP_ADMIN=bootstrap-admin
VV_KEYCLOAK_BOOTSTRAP_PASSWORD='$kc_admin_pw'
VV_OIDC_CLIENT_SECRET='$oidc_sec'
VV_KEYCLOAK_MEMORY=1024m
VV_APP_MEMORY=512m
VV_SESSION_IDLE_MINUTES=30
VV_SESSION_ABSOLUTE_HOURS=12
VV_BACKUP_DIR=$3
VV_BACKUP_AGE_RECIPIENT=$age_recipient
VV_BACKUP_REMOTE=offsite:vv-intranet-offsite/loja-rec
VV_BACKUP_LOCAL_KEEP_DAYS=7
VV_BACKUP_MAX_DISK_PCT=95
VV_DRILL_APP_HOST=$APP_HOST
VV_DRILL_AUTH_HOST=$AUTH_HOST
ENV
 chmod 600 "$1"
}

write_env "$work/src.env" "$SRC_PROJECT" "$work/backups-src"
write_env "$work/vault/restore.env" "$DST_PROJECT" "$work/backups-dst"

export VV_ENV_FILE="$work/src.env"
export VV_BACKUP_ENV_FILE="$work/src-backup.env"
export VV_COMPOSE_EXTRA="-f $intranet/test/compose.offline.yaml"
export VV_SKIP_HOST_VERIFY=1
# shellcheck disable=SC1091
source "$intranet/ops/lib.sh"
load_env
dc down -v --remove-orphans >/dev/null 2>&1 || true

step "Fase 3 — Instalação inicial sem WAN, 3 perfis de conta e movimentações pré-backup"
s=$(date +%s)
"$intranet/ops/install.sh" >"$work/install-src.log" 2>&1 || { tail -50 "$work/install-src.log"; fail "install.sh inicial"; }
note "servidor inicial ($SRC_PROJECT) instalado sem WAN em $(( $(date +%s) - s ))s"

# Provisiona empresa e 3 contas nominais com papéis distintos (owner, operator, viewer)
json_field() { printf '%s\n' "$1" | grep -o '{.*}' | tail -n 1 | python3 -I -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]])' "$2"; }

owner_out=$("$intranet/ops/provision.sh" create-user --username gestor.rec --first-name Gestor --last-name Rec --email gestor.rec@loja.internal --password-out "$work/owner.pw")
owner_sub=$(json_field "$owner_out" subject)
owner_pw=$(cat "$work/owner.pw")

org_out=$("$intranet/ops/provision.sh" provision-org --name "Mercado Recuperação (Ensaio)" --segment market --unit "Loja Matriz" --owner-subject "$owner_sub")
org_id=$(json_field "$org_out" organizationId)

op_out=$("$intranet/ops/provision.sh" create-user --username operador.rec --first-name Operador --last-name Rec --email operador.rec@loja.internal --password-out "$work/op.pw")
op_sub=$(json_field "$op_out" subject)
op_pw=$(cat "$work/op.pw")
"$intranet/ops/provision.sh" grant --org "$org_id" --subject "$op_sub" --role operator >/dev/null

viewer_out=$("$intranet/ops/provision.sh" create-user --username consulta.rec --first-name Consulta --last-name Rec --email consulta.rec@loja.internal --password-out "$work/viewer.pw")
viewer_sub=$(json_field "$viewer_out" subject)
viewer_pw=$(cat "$work/viewer.pw")
"$intranet/ops/provision.sh" grant --org "$org_id" --subject "$viewer_sub" --role viewer >/dev/null
note "provisionados: Mercado Recuperação (Ensaio) ($org_id) + gestor.rec (owner), operador.rec (operator), consulta.rec (viewer)"

run_rec_client() { # container_name, lan_net, role, log_file
 local cname="$1" lnet="$2" crole="$3" logfile="$4"
 docker run --rm --name "$cname" --network "$lnet" \
  -v "$intranet/test/client-run.sh:/usr/local/bin/client-run.sh:ro" \
  -v "$work/vault/tls/root.crt:/ca/root.crt:ro" \
  -v "$work/sync:/sync" \
  -e "TRUST_CA=1" \
  -e "E2E_SPEC=tests/e2e-real/intranet-recovery.spec.ts" \
  -e "E2E_INTRANET_ROLE=$crole" \
  -e "E2E_BASE_URL=$APP_ORIGIN" \
  -e "E2E_AUTH_ORIGIN=$AUTH_ORIGIN" \
  -e "VV_DRILL_APP_HOST=$APP_HOST" \
  -e "VV_DRILL_AUTH_HOST=$AUTH_HOST" \
  -e "E2E_SYNC_DIR=/sync" \
  -e "E2E_OWNER_USER=gestor.rec" \
  -e "E2E_OWNER_PASSWORD=$owner_pw" \
  -e "E2E_OPERATOR_USER=operador.rec" \
  -e "E2E_OPERATOR_PASSWORD=$op_pw" \
  -e "E2E_VIEWER_USER=consulta.rec" \
  -e "E2E_VIEWER_PASSWORD=$viewer_pw" \
  -e "E2E_RUN_ID=C$(date +%H%M%S)" \
  "$CLIENT_IMAGE" >"$logfile" 2>&1
}

SRC_LAN_NET="${SRC_PROJECT}_intranet_lan"
SRC_BACKEND_NET="${SRC_PROJECT}_intranet_backend"
run_rec_client "${SRC_PROJECT}-client-seed" "$SRC_LAN_NET" recovery-seed "$work/client-seed.log" \
 || { cat "$work/client-seed.log"; fail "recovery-seed"; }
grep -E 'Cliente virtual|✓|passed' "$work/client-seed.log" | sed 's/^/    /' | tee -a "$report"

active_sessions_before=$(psql_super -d vapt_vupt -c "SELECT count(*) FROM sessions WHERE revoked_at IS NULL")
[ "$active_sessions_before" -ge 1 ] || fail "esperava ao menos 1 sessão ativa antes do backup (obtido: $active_sessions_before)"
note "sessões ativas no banco no momento do backup: $active_sessions_before"

# ==============================================================================
# FASE 4: BACKUP CIFRADO SEM INTERNET (ENVIO FICA PENDENTE NA FILA DURÁVEL)
# ==============================================================================
step "Fase 4 — Backup cifrado SEM internet (ops/backup.sh com rede internal:true; fila pendente)"
# VV_RCLONE_NETWORK aponta para a rede internal:true (sem rota para WAN/offsite): prova falha real de WAN!
s=$(date +%s)
bdir=$(VV_RCLONE_NETWORK="$SRC_BACKEND_NET" VV_RCLONE_CONTIMEOUT=3s VV_RCLONE_TIMEOUT=6s \
 "$intranet/ops/backup.sh" 2>&1 | tee "$work/backup-offline.log" | tail -n 1)
[ -d "$bdir" ] || { cat "$work/backup-offline.log"; fail "ops/backup.sh offline não gerou diretório"; }
backup_stamp=$(basename "$bdir")
grep -q 'ENVIO_EXTERNO=PENDENTE' "$work/backup-offline.log" || { cat "$work/backup-offline.log"; fail "ops/backup.sh não marcou ENVIO_EXTERNO=PENDENTE sem WAN"; }

for f in "$bdir"/*.age; do
 head -c 21 "$f" | grep -q 'age-encryption.org/v1' || fail "arquivo não cifrado: $f"
done
if grep -qlE 'REC-|Café Torrado|Mercado Recuperação' "$bdir"/*.age; then
 fail "texto claro detectado dentro dos arquivos .age"
fi
(cd "$bdir" && sha256sum -c --quiet SHA256SUMS) || fail "SHA256SUMS inválido no backup offline"

st_offline=$("$intranet/ops/backup-status.sh" --json)
python3 -I - "$st_offline" "$backup_stamp" <<'PY' || fail "status offline inesperado"
import json, sys
s, stamp = json.loads(sys.argv[1]), sys.argv[2]
assert s["lastLocal"]["stamp"] == stamp, f"lastLocal divergente: {s['lastLocal']}"
assert s["lastOffsite"] is None, f"lastOffsite deveria ser null: {s['lastOffsite']}"
assert s["pendingCount"] == 1 and s["pending"][0]["stamp"] == stamp, f"fila pendente incorreta: {s['pending']}"
PY

offsite_before=$(docker run --rm --pull=never --network "$WAN_NET" --env-file "$work/vault/backup.env" \
 "$RCLONE_IMAGE" ls "offsite:vv-intranet-offsite/loja-rec" 2>/dev/null | grep -c . || true)
[ "$offsite_before" = 0 ] || fail "destino externo já tinha arquivos durante queda de WAN ($offsite_before)"
note "backup cifrado $backup_stamp criado SEM internet em $(( $(date +%s) - s ))s: 3 arquivos .age sem texto claro, SHA256SUMS válido, 0 arquivos no destino externo e 1 envio pendente na fila"

# ==============================================================================
# FASE 5: REINÍCIO COMPLETO DO SERVIDOR — PENDÊNCIA CONTINUA INTACTA
# ==============================================================================
step "Fase 5 — Reinício completo do servidor (stop + up -d): envio pendente sobrevive ao reinício"
s=$(date +%s)
dc stop >/dev/null
dc up -d >/dev/null
wait_healthy postgres 40
wait_healthy keycloak 80
wait_healthy app 60
wait_healthy caddy 30
note "servidor reiniciado preservando volumes e diretório de backups em $(( $(date +%s) - s ))s"

st_after_reboot=$("$intranet/ops/backup-status.sh" --json)
python3 -I - "$st_after_reboot" "$backup_stamp" <<'PY' || fail "fila pendente perdida após reinício"
import json, sys
s, stamp = json.loads(sys.argv[1]), sys.argv[2]
assert s["pendingCount"] == 1 and s["pending"][0]["stamp"] == stamp, f"fila após reinício: {s}"
assert s["lastOffsite"] is None, f"lastOffsite deveria continuar null: {s}"
PY

rc_still_off=0
VV_RCLONE_NETWORK="$SRC_BACKEND_NET" VV_RCLONE_CONTIMEOUT=3s VV_RCLONE_TIMEOUT=6s \
 "$intranet/ops/backup-sync.sh" >"$work/sync-still-offline.log" 2>&1 || rc_still_off=$?
[ "$rc_still_off" = 2 ] || { cat "$work/sync-still-offline.log"; fail "backup-sync.sh offline deveria devolver saída 2 (devolveu $rc_still_off)"; }
note "após reinício, fila manteve $backup_stamp pendente; tentativa ainda sem WAN devolveu saída 2 preservando a fila"

# ==============================================================================
# FASE 6: CONEXÃO VOLTA — RETOMADA E VERIFICAÇÃO DO ENVIO EXTERNO
# ==============================================================================
step "Fase 6 — Conexão restaurada: retomada e verificação do envio pendente (ops/backup-sync.sh)"
s=$(date +%s)
VV_RCLONE_NETWORK="$WAN_NET" "$intranet/ops/backup-sync.sh" >"$work/sync-online.log" 2>&1 \
 || { cat "$work/sync-online.log"; fail "ops/backup-sync.sh falhou com conexão disponível"; }
grep -q 'Enviado e verificado (rclone check --one-way)' "$work/sync-online.log" || fail "backup-sync.sh não confirmou verificação one-way"

# Segunda execução confirma idempotência (fila vazia)
VV_RCLONE_NETWORK="$WAN_NET" "$intranet/ops/backup-sync.sh" >"$work/sync-idempotent.log" 2>&1 \
 || { cat "$work/sync-idempotent.log"; fail "segunda execução de backup-sync.sh falhou"; }
grep -q 'Fila de envio externo vazia' "$work/sync-idempotent.log" || fail "fila não ficou vazia após sincronização"

st_synced=$("$intranet/ops/backup-status.sh" --json)
python3 -I - "$st_synced" "$backup_stamp" <<'PY' || fail "status após sincronização inesperado"
import json, sys
s, stamp = json.loads(sys.argv[1]), sys.argv[2]
assert s["pendingCount"] == 0, f"ainda há pendentes: {s}"
assert s["lastOffsite"]["stamp"] == stamp and s["lastOffsite"]["checkedOneWay"] is True, f"lastOffsite inválido: {s}"
PY
offsite_files=$(docker run --rm --pull=never --network "$WAN_NET" --env-file "$work/vault/backup.env" \
 "$RCLONE_IMAGE" ls "offsite:vv-intranet-offsite/loja-rec/$backup_stamp" | wc -l | tr -d ' ')
[ "$offsite_files" = 4 ] || fail "esperava 4 arquivos no destino externo (obtido: $offsite_files)"
note "envio pendente $backup_stamp retomado e verificado em $(( $(date +%s) - s ))s (rclone check --one-way; 4 arquivos no destino externo; fila=0)"

# ==============================================================================
# FASE 7: MOVIMENTAÇÕES PÓS-BACKUP (JANELA RPO) E PERDA TOTAL DO SERVIDOR
# ==============================================================================
step "Fase 7 — Movimentações após a última cópia disponível (janela RPO) e perda total do servidor"
sleep 2   # garante carimbo de tempo estritamente posterior ao backup
run_rec_client "${SRC_PROJECT}-client-rpo" "$SRC_LAN_NET" recovery-post-backup "$work/client-rpo.log" \
 || { cat "$work/client-rpo.log"; fail "recovery-post-backup"; }
grep -E 'Cliente virtual|✓|passed' "$work/client-rpo.log" | sed 's/^/    /' | tee -a "$report"

# Simula perda total do servidor original: remove contêineres, volumes e backups locais
dc down -v --remove-orphans >/dev/null 2>&1
rm -rf "$work/backups-src"
if docker volume inspect "${SRC_PROJECT}_pgdata" >/dev/null 2>&1; then
 fail "volume original ${SRC_PROJECT}_pgdata ainda existe após perda total"
fi
note "servidor original ($SRC_PROJECT), volumes pgdata e backups locais destruídos (restam apenas destino externo + cofre)"

# ==============================================================================
# FASE 8: RECUPERAÇÃO EM INSTALAÇÃO LIMPA + MEDIÇÃO DE RTO E RPO
# ==============================================================================
step "Fase 8 — Recuperação em instalação limpa ($DST_PROJECT, pull_policy=never, redes internal:true)"

# Controle negativo prévio: chave age errada é recusada antes de iniciar o cronômetro real de RTO
mkdir -p "$work/restore-check"
docker run --rm --pull=never --network "$WAN_NET" --env-file "$work/vault/backup.env" \
 -v "$work/restore-check:/data" "$RCLONE_IMAGE" \
 copy "offsite:vv-intranet-offsite/loja-rec/$backup_stamp" /data --s3-no-check-bucket >/dev/null
if "$intranet/ops/restore.sh" --backup "$work/restore-check" --identity "$work/vault/tls/root.key" --project "${DST_PROJECT}-wrong" >"$work/restore-wrong.log" 2>&1; then
 fail "restore.sh aceitou chave privada errada"
fi
note "controle negativo: chave privada errada recusada ($(grep -o 'não foi possível decifrar[^.]*' "$work/restore-wrong.log" | head -1))"
rm -rf "$work/restore-check"

# Cronômetro RTO: do início do download do backup externo até a primeira movimentação confirmada na instalação limpa
t_rto_start=$(date +%s)

s_dl=$(date +%s)
docker run --rm --pull=never --network "$WAN_NET" --env-file "$work/vault/backup.env" \
 -v "$work/restore-in:/data" "$RCLONE_IMAGE" \
 copy "offsite:vv-intranet-offsite/loja-rec/$backup_stamp" /data --s3-no-check-bucket >/dev/null
t_dl=$(( $(date +%s) - s_dl ))

s_rest=$(date +%s)
VV_COMPOSE_EXTRA="-f $intranet/test/compose.offline.yaml" \
 "$intranet/ops/restore.sh" \
  --backup "$work/restore-in" \
  --identity "$work/vault/age-identity.txt" \
  --env "$work/vault/restore.env" \
  --project "$DST_PROJECT" \
  --with-proxy --keep >"$work/restore-clean.log" 2>&1 \
 || { tail -60 "$work/restore-clean.log"; fail "ops/restore.sh em instalação limpa"; }
t_rest=$(( $(date +%s) - s_rest ))
t_services_ready=$(( $(date +%s) - t_rto_start ))
grep -E '✓|✗|Restauração|invalidadas' "$work/restore-clean.log" | sed 's/^\[[^]]*\] //; s/^/    /' | tee -a "$report"

# Verifica na instalação limpa: isolamento sem WAN, sessões antigas revogadas e papel vv_runtime
export VV_ENV_FILE="$work/vault/restore.env"
load_env
active_sessions_after=$(psql_super -d vapt_vupt -c "SELECT count(*) FROM sessions WHERE revoked_at IS NULL")
[ "$active_sessions_after" = 0 ] || fail "sessões anteriores não foram invalidadas pós-restauração ($active_sessions_after ativas)"
for svc in app keycloak caddy postgres; do
 cid=$(dc ps -q "$svc")
 for net in $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$cid"); do
  [ "$(docker network inspect -f '{{.Internal}}' "$net")" = "true" ] || fail "serviço restaurado $svc fora de rede internal:true ($net)"
 done
done
users_dst=$(psql_super -d vapt_vupt -c "SELECT coalesce(string_agg(DISTINCT usename, ','), '') FROM pg_stat_activity WHERE datname='vapt_vupt' AND usename<>'postgres'")
[ "$users_dst" = "vv_runtime" ] || fail "conexões inesperadas no banco restaurado: $users_dst"
note "instalação limpa restaurada 100% em redes internal:true (sem WAN); sessões antigas invalidadas ($active_sessions_before → 0); banco via vv_runtime"

# ==============================================================================
# FASE 9: LOGIN COM CONTAS RECUPERADAS, PERMISSÕES, SALDO, HISTÓRICO E RTO/RPO
# ==============================================================================
step "Fase 9 — Cliente limpo na LAN restaurada: login com 3 contas recuperadas, permissões, saldo e histórico"
DST_LAN_NET="${DST_PROJECT}_intranet_lan"
run_rec_client "${DST_PROJECT}-client-verify" "$DST_LAN_NET" recovery-verify "$work/client-verify.log" \
 || { cat "$work/client-verify.log"; fail "recovery-verify"; }
grep -E 'Cliente virtual|✓|passed' "$work/client-verify.log" | sed 's/^/    /' | tee -a "$report"

step "Fase 10 — Medição de RTO (tempo até voltar a operar) e RPO (movimentações perdidas após última cópia)"
manifest_plain=$(age -d -i "$work/vault/age-identity.txt" "$work/restore-in/manifest.json.age")
python3 -I - "$manifest_plain" "$work/sync/pre-backup-state.json" "$work/sync/post-backup-rpo.json" "$work/sync/recovery-verified.json" \
 "$t_rto_start" "$t_dl" "$t_rest" "$t_services_ready" <<'PY' | tee -a "$report"
import datetime as dt, json, sys

manifest = json.loads(sys.argv[1])
pre = json.loads(open(sys.argv[2], encoding="utf-8").read())
rpo = json.loads(open(sys.argv[3], encoding="utf-8").read())
ver = json.loads(open(sys.argv[4], encoding="utf-8").read())
t_rto_start = int(sys.argv[5])
t_dl = int(sys.argv[6])
t_rest = int(sys.argv[7])
t_services = int(sys.argv[8])

backup_created = dt.datetime.strptime(manifest["createdAt"], "%Y%m%dT%H%M%SZ").replace(tzinfo=dt.timezone.utc)
rto_operational = max(t_services, int(ver["operationalReadyEpochSec"]) - t_rto_start)

print(f"    RTO — download do backup externo (rclone copy): {t_dl}s")
print(f"    RTO — restauração limpa (ops/restore.sh: bancos + invariantes + Keycloak + API + Caddy): {t_rest}s")
print(f"    RTO — serviços prontos (/ready + OIDC + HTTPS): {t_services}s")
print(f"    RTO — total até voltar a operar (primeira nova movimentação +2 un confirmada por operador recuperado): {rto_operational}s")
print("    (Exclui provisionar máquina substituta, carregar pacote de imagens e reconfigurar DNS da loja.)")

lost = ver["lostMovements"]
net_delta = sum(m["quantity"] if m["kind"] == "receipt" else -m["quantity"] for m in lost)
latest_lost = max(dt.datetime.fromisoformat(m["recordedAt"].replace("Z", "+00:00")) for m in lost)
rpo_span = max(0, int((latest_lost - backup_created).total_seconds()))
print(f"    RPO — última cópia disponível fora do servidor: {manifest['createdAt']} ({backup_created.strftime('%Y-%m-%dT%H:%M:%SZ')})")
print(f"    RPO — movimentações até a cópia: {len(pre['movements'])}/{len(pre['movements'])} recuperadas (saldo {pre['balance']} un íntegro)")
print(f"    RPO — movimentações gravadas APÓS a última cópia (perdidas na perda total): {len(lost)} movimentação(ões), saldo líquido {'+' if net_delta >= 0 else ''}{net_delta} un, janela medida de {rpo_span}s:")
for m in sorted(lost, key=lambda x: x["recordedAt"]):
    sign = "+" if m["kind"] == "receipt" else "-"
    print(f"      - {m['recordedAt']} | {sign}{m['quantity']} un | motivo=\"{m['reason']}\" | autor={m['actorName']} | eventId={m['eventId']}")
PY

step "Fase 11 — Auditoria de logs sem segredos, senhas, códigos OIDC ou chave privada age"
dc logs --no-color >"$work/compose-dst.log" 2>&1
leaks=0
for val in "$pg_pw" "$mig_pw" "$rt_pw" "$kc_db_pw" "$kc_admin_pw" "$oidc_sec" "$owner_pw" "$op_pw" "$viewer_pw" "$offsecret"; do
 grep -qF -- "$val" "$work/compose-dst.log" && { echo "VAZAMENTO: segredo aparece nos logs"; leaks=1; }
done
grep -qE 'auth/callback\?[^ "]*code=' "$work/compose-dst.log" && { echo "VAZAMENTO: código OIDC aparece nos logs"; leaks=1; }
grep -qE 'AGE-SECRET-KEY-1[A-Z0-9]{40,}' "$work/compose-dst.log" && { echo "VAZAMENTO: chave privada age aparece nos logs"; leaks=1; }
[ "$leaks" = 0 ] || fail "segredos encontrados nos logs da instalação restaurada"
note "$(wc -l < "$work/compose-dst.log") linhas de log dos 4 serviços restaurados: zero segredos, senhas, códigos OIDC ou chaves age"

step "ENSAIO DE RECUPERAÇÃO INTRANET CONCLUÍDO em $(( $(date +%s) - t0 ))s (clientes virtuais; homologação física e cofre real seguem pendentes)"
echo
cat "$report"
