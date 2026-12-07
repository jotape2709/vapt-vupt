#!/usr/bin/env bash
# Backup lógico CIFRADO da intranet (bancos vapt_vupt e keycloak) que funciona COM ou SEM internet.
# Reaproveita deploy/cloud/ops/backup.sh para o snapshot por banco (pg_export_snapshot), invariantes
# do manifesto (formato 2) e cifra com age, adicionando fila durável para envio externo pendente e
# retenção local que nunca apaga cópias pendentes nem a última cópia local íntegra.
#
#   ops/backup.sh                  online; gera cópia local cifrada, enfileira e tenta enviar (sem falhar offline)
#   ops/backup.sh --maintenance    para Keycloak e aplicação durante o snapshot (consistência mútua)
#   ops/backup.sh --local-only     gera apenas a cópia local cifrada (sem tentar envio externo agora)
#   ops/backup.sh --enqueue        com --local-only, deixa na fila pendente para ops/backup-sync.sh
source "$(dirname "$0")/lib.sh"
load_env

local_only=0 maintenance=0 enqueue_local=0
for arg in "$@"; do
 case "$arg" in
  --local-only) local_only=1 ;;
  --maintenance) maintenance=1 ;;
  --enqueue) enqueue_local=1 ;;
  *) die "opção desconhecida: $arg" ;;
 esac
done

mode="online"
cloud_args=(--local-only --no-prune)
if [ "$maintenance" = 1 ]; then
 mode="maintenance"
 cloud_args+=(--maintenance)
fi

umask 077
mkdir -p "$VV_BACKUP_DIR"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Reaproveita deploy/cloud/ops/backup.sh usando a biblioteca/Compose da intranet.
VV_OPS_LIB="$VV_INTRANET_DIR/ops/lib.sh" \
 VV_ENV_FILE="$VV_ENV_FILE" \
 VV_BACKUP_ENV_FILE="$VV_BACKUP_ENV_FILE" \
 "$VV_CLOUD_DIR/ops/backup.sh" "${cloud_args[@]}" | tee "$tmp/cloud-backup.out"

out=$(tail -n 1 "$tmp/cloud-backup.out")
[ -d "$out" ] || die "diretório de backup não produzido por deploy/cloud/ops/backup.sh"
stamp=$(basename "$out")

(cd "$out" && sha256sum -c --quiet SHA256SUMS) || die "verificação local SHA256SUMS falhou em $out"

if [ -n "${VV_BACKUP_REMOTE:-}" ] && { [ "$local_only" = 0 ] || [ "$enqueue_local" = 1 ]; }; then
 python3 -I "$VV_INTRANET_DIR/ops/backup-queue.py" enqueue \
  --backup-dir "$VV_BACKUP_DIR" --stamp "$stamp" --mode "$mode" --remote "$VV_BACKUP_REMOTE"
 log "Cópia local cifrada registrada na fila durável de envio externo: $stamp"
else
 python3 -I "$VV_INTRANET_DIR/ops/backup-queue.py" record-local \
  --backup-dir "$VV_BACKUP_DIR" --stamp "$stamp" --mode "$mode"
 log "Cópia local cifrada registrada (sem destino externo configurado ou --local-only): $stamp"
fi

if [ -n "${VV_BACKUP_REMOTE:-}" ] && [ "$local_only" = 0 ]; then
 "$VV_INTRANET_DIR/ops/backup-sync.sh" --soft-fail
fi

python3 -I "$VV_INTRANET_DIR/ops/backup-queue.py" prune \
 --backup-dir "$VV_BACKUP_DIR" --keep-days "$VV_BACKUP_LOCAL_KEEP_DAYS"

echo "$out"
