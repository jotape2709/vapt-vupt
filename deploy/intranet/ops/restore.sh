#!/usr/bin/env bash
# Restaura um backup cifrado da intranet numa instalação LIMPA e VAZIA, reutilizando
# deploy/cloud/ops/restore.sh (verificação SHA-256, decifragem age, invariantes SQL, usuários do
# Keycloak, migrations, prontidão da API e invalidação de sessões anteriores pós-restauração).
#
#   ops/restore.sh --backup DIR --identity ARQ_CHAVE_AGE [--env ARQ] [--project NOME] [--with-proxy] [--keep] [--no-revoke-sessions]
#   ops/restore.sh --from-remote CARIMBO --download-dir DIR --identity ARQ_CHAVE_AGE [--env ARQ] [--project NOME] [--with-proxy] [--keep]
#
# Observações:
# - Nunca grava sobre um volume pgdata já existente.
# - Por padrão invalida sessões ativas restauradas (--revoke-sessions) para exigir novo login.
# - Funciona 100% sem internet com VV_PULL_POLICY=never quando as imagens e o diretório --backup
#   (ou mídia cifrada) estão disponíveis localmente.
source "$(dirname "$0")/lib.sh"

backup="" identity="" envfile="" project="" from_remote="" download_dir=""
proxy=0 keep=0 revoke_sessions=1
while [ $# -gt 0 ]; do
 case "$1" in
  --backup) backup="$2"; shift 2 ;;
  --identity) identity="$2"; shift 2 ;;
  --env) envfile="$2"; shift 2 ;;
  --project) project="$2"; shift 2 ;;
  --from-remote) from_remote="$2"; shift 2 ;;
  --download-dir) download_dir="$2"; shift 2 ;;
  --with-proxy) proxy=1; shift ;;
  --keep) keep=1; shift ;;
  --no-revoke-sessions) revoke_sessions=0; shift ;;
  *) die "opção desconhecida: $1" ;;
 esac
done

[ -f "$identity" ] || die "informe --identity ARQ_CHAVE_AGE"
command -v age >/dev/null && command -v python3 >/dev/null || die "age e python3 são necessários"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

t_start=$(date +%s)

if [ -n "$from_remote" ]; then
 [ -n "$envfile" ] && VV_ENV_FILE="$envfile"
 load_env
 [ -n "${VV_BACKUP_REMOTE:-}" ] || die "VV_BACKUP_REMOTE não configurado para --from-remote"
 [ -f "$VV_BACKUP_ENV_FILE" ] || die "credencial externa ausente: $VV_BACKUP_ENV_FILE"
 backup="${download_dir:-$tmp/downloaded-$from_remote}"
 mkdir -p "$backup"
 log "Baixando backup $from_remote de $VV_BACKUP_REMOTE/$from_remote para $backup"
 docker run --rm --pull="$VV_PULL_POLICY" --network "$VV_RCLONE_NETWORK" --env-file "$VV_BACKUP_ENV_FILE" \
  -v "$backup:/data" "$VV_RCLONE_IMAGE" \
  copy "$VV_BACKUP_REMOTE/$from_remote" /data --s3-no-check-bucket
fi

[ -n "$backup" ] && [ -d "$backup" ] || die "informe --backup DIR (ou --from-remote CARIMBO)"
backup=$(cd "$backup" && pwd)

# Modo ensaio sem --env: gera configuração intranet descartável (pull_policy=never, sem ACME)
if [ -z "$envfile" ]; then
 (cd "$backup" && sha256sum -c --quiet SHA256SUMS) || die "arquivos do backup corrompidos ou incompletos"
 manifest=$(age -d -i "$identity" "$backup/manifest.json.age") || die "não foi possível decifrar com esta chave"
 mf() {
  python3 -I -c 'import json,sys
v=json.loads(sys.argv[1])
for k in sys.argv[2].split("."): v=v.get(k) if isinstance(v,dict) else None
print(json.dumps(v) if isinstance(v,(dict,list)) else ("null" if v is None else v))' "$manifest" "$1"
 }
 rnd() { "$VV_CLOUD_DIR/ops/gen-secret.sh"; }
 "$VV_INTRANET_DIR/ops/init-ca.sh" --dir "$tmp/tls" --name "Vapt-Vupt Restore Drill CA" --days 7 >/dev/null
 envfile="$tmp/restore-intranet.env"
 cat > "$envfile" <<ENV
VV_PROJECT=${project:-vv-intranet-restore-$(date -u +%Y%m%d%H%M%S)}
VV_APP_IMAGE=$(mf appImage)
VV_POSTGRES_IMAGE=${VV_POSTGRES_IMAGE:-postgres:17}
VV_KEYCLOAK_IMAGE=${VV_KEYCLOAK_IMAGE:-keycloak/keycloak:26.4}
VV_CADDY_IMAGE=${VV_CADDY_IMAGE:-caddy:2.11}
VV_PULL_POLICY=${VV_PULL_POLICY:-never}
VV_APP_ORIGIN=$(mf appOrigin)
VV_AUTH_ORIGIN=$(mf authOrigin)
VV_LISTEN_IP=127.0.0.1
VV_HTTP_PORT=80
VV_HTTPS_PORT=443
VV_KC_ADMIN_PORT=${VV_KC_ADMIN_PORT:-18091}
VV_TLS_MODE=internal-ca
VV_CADDYFILE=./caddy/Caddyfile
VV_TLS_DIR=$tmp/tls
VV_CA_CERT=$tmp/tls/root.crt
VV_POSTGRES_PASSWORD='$(rnd)'
VV_MIGRATOR_PASSWORD='$(rnd)'
VV_RUNTIME_PASSWORD='$(rnd)'
VV_KEYCLOAK_DB_PASSWORD='$(rnd)'
VV_KEYCLOAK_BOOTSTRAP_ADMIN=bootstrap-admin
VV_KEYCLOAK_BOOTSTRAP_PASSWORD='$(rnd)'
VV_OIDC_CLIENT_SECRET='$(rnd)'
ENV
 chmod 600 "$envfile"
 log "Ensaio intranet sem --env: segredos aleatórios descartáveis e VV_PULL_POLICY=${VV_PULL_POLICY:-never}"
fi

restore_args=(--backup "$backup" --identity "$identity" --env "$envfile")
[ -n "$project" ] && restore_args+=(--project "$project")
[ "$proxy" = 1 ] && restore_args+=(--with-proxy)
[ "$keep" = 1 ] && restore_args+=(--keep)
[ "$revoke_sessions" = 1 ] && restore_args+=(--revoke-sessions)

VV_OPS_LIB="$VV_INTRANET_DIR/ops/lib.sh" \
 VV_LIVE_PROJECT="${VV_LIVE_PROJECT:-vapt-vupt-intranet}" \
 "$VV_CLOUD_DIR/ops/restore.sh" "${restore_args[@]}"

log "Restauração intranet concluída em $(( $(date +%s) - t_start ))s"
