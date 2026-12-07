#!/usr/bin/env bash
# Retoma e verifica envios externos pendentes de backups cifrados da intranet assim que a conexão
# volta (inclusive após reinício completo do servidor). Idempotente: não sobrescreve nem duplica.
#
#   ops/backup-sync.sh              saída 0 = tudo enviado e conferido; saída 2 = destino indisponível (fila preservada)
#   ops/backup-sync.sh --soft-fail  usado por ops/backup.sh e timer: retorna 0 se offline, preservando a fila
source "$(dirname "$0")/lib.sh"
load_env

soft_fail=0
for arg in "$@"; do
 case "$arg" in
  --soft-fail) soft_fail=1 ;;
  *) die "opção desconhecida: $arg" ;;
 esac
done

[ -n "${VV_BACKUP_REMOTE:-}" ] || die "VV_BACKUP_REMOTE não configurado no .env"
[ -f "$VV_BACKUP_ENV_FILE" ] || die "credencial de backup externo ausente: $VV_BACKUP_ENV_FILE"
bperm=$(stat -c %a "$VV_BACKUP_ENV_FILE")
[ "$bperm" = 600 ] || die "permissão insegura ($bperm) em $VV_BACKUP_ENV_FILE (use chmod 600)"

mapfile -t pending < <(python3 -I "$VV_INTRANET_DIR/ops/backup-queue.py" list-pending --backup-dir "$VV_BACKUP_DIR")
if [ "${#pending[@]}" = 0 ]; then
 log "Fila de envio externo vazia (nenhuma cópia pendente)."
 exit 0
fi

if [ "$VV_PULL_POLICY" = "never" ] && ! docker image inspect "$VV_RCLONE_IMAGE" >/dev/null 2>&1; then
 die "imagem $VV_RCLONE_IMAGE ausente localmente com VV_PULL_POLICY=never (inclua com ops/package-images.sh build --with-rclone)"
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

contimeout="${VV_RCLONE_CONTIMEOUT:-5s}"
timeout="${VV_RCLONE_TIMEOUT:-30s}"
synced=0
failed=0

for stamp in "${pending[@]}"; do
 bdir="$VV_BACKUP_DIR/$stamp"
 if [ ! -d "$bdir" ] || [ ! -f "$bdir/SHA256SUMS" ]; then
  die "cópia pendente ausente ou incompleta em disco: $bdir"
 fi
 (cd "$bdir" && sha256sum -c --quiet SHA256SUMS) || die "integridade local (SHA256SUMS) falhou antes do envio: $bdir"

 target="$VV_BACKUP_REMOTE/$stamp"
 log "Enviando cópia pendente $stamp para $target (rede=$VV_RCLONE_NETWORK)"
 : > "$tmp/copy.log"
 : > "$tmp/check.log"
 if docker run --rm --pull="$VV_PULL_POLICY" --network "$VV_RCLONE_NETWORK" --env-file "$VV_BACKUP_ENV_FILE" \
   -v "$bdir:/data:ro" "$VV_RCLONE_IMAGE" \
   copy /data "$target" --immutable --s3-no-check-bucket --retries 1 --low-level-retries 1 \
   --contimeout "$contimeout" --timeout "$timeout" >"$tmp/copy.log" 2>&1 \
  && docker run --rm --pull="$VV_PULL_POLICY" --network "$VV_RCLONE_NETWORK" --env-file "$VV_BACKUP_ENV_FILE" \
   -v "$bdir:/data:ro" "$VV_RCLONE_IMAGE" \
   check /data "$target" --one-way --retries 1 --low-level-retries 1 \
   --contimeout "$contimeout" --timeout "$timeout" >"$tmp/check.log" 2>&1; then
  python3 -I "$VV_INTRANET_DIR/ops/backup-queue.py" mark-synced \
   --backup-dir "$VV_BACKUP_DIR" --stamp "$stamp" --remote "$target"
  log "Enviado e verificado (rclone check --one-way): $target"
  synced=$((synced + 1))
 else
  err_msg=$(tail -n 3 "$tmp/copy.log" "$tmp/check.log" 2>/dev/null | tr '\n' ' ')
  python3 -I "$VV_INTRANET_DIR/ops/backup-queue.py" mark-failed \
   --backup-dir "$VV_BACKUP_DIR" --stamp "$stamp" --error "${err_msg:-destino externo inacessível}"
  log "ENVIO_EXTERNO=PENDENTE ($stamp preservado na fila; destino externo indisponível no momento)"
  failed=$((failed + 1))
  break
 fi
done

if [ "$synced" -gt 0 ]; then
 python3 -I "$VV_INTRANET_DIR/ops/backup-queue.py" prune \
  --backup-dir "$VV_BACKUP_DIR" --keep-days "$VV_BACKUP_LOCAL_KEEP_DAYS"
fi

if [ "$failed" -gt 0 ]; then
 heartbeat fail "envio externo pendente em $(hostname) ($failed falha(s); cópias locais preservadas)"
 [ "$soft_fail" = 1 ] && exit 0
 exit 2
fi

log "Fila de envio externo sincronizada e verificada ($synced cópia(s) enviada(s))."
heartbeat ok "envio externo sincronizado ($synced cópia(s))"
