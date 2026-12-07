#!/usr/bin/env bash
# Diagnóstico local de continuidade da intranet (sem segredos):
# mostra último backup local íntegro, último backup externo verificado, fila de envios pendentes,
# espaço em disco, validade do certificado CA/TLS e (com --check-stack) estado dos serviços.
#
#   ops/backup-status.sh [--json] [--check-stack]
source "$(dirname "$0")/lib.sh"
load_env

json_mode=0 check_stack=0
for arg in "$@"; do
 case "$arg" in
  --json) json_mode=1 ;;
  --check-stack) check_stack=1 ;;
  *) die "opção desconhecida: $arg" ;;
 esac
done

cert_args=()
cert_path=""
if [ -n "${VV_CA_CERT:-}" ]; then
 cert_path="$(resolve_path "$VV_CA_CERT")"
elif [ -n "${VV_TLS_DIR:-}" ] && [ -f "$(resolve_path "$VV_TLS_DIR")/app.crt" ]; then
 cert_path="$(resolve_path "$VV_TLS_DIR")/app.crt"
fi
if [ -n "$cert_path" ] && [ -f "$cert_path" ] && command -v openssl >/dev/null 2>&1; then
 end_raw=$(openssl x509 -in "$cert_path" -noout -enddate 2>/dev/null | cut -d= -f2 || true)
 if [ -n "$end_raw" ]; then
  days=$(python3 -I - "$end_raw" <<'PY'
import datetime as dt, email.utils, sys
try:
    t = dt.datetime.strptime(sys.argv[1], "%b %d %H:%M:%S %Y %Z").replace(tzinfo=dt.timezone.utc)
except ValueError:
    t = email.utils.parsedate_to_datetime(sys.argv[1])
    if t.tzinfo is None:
        t = t.replace(tzinfo=dt.timezone.utc)
print(int((t - dt.datetime.now(tz=dt.timezone.utc)).total_seconds() // 86400))
PY
  )
  cert_args=(--cert-path "$cert_path" --cert-not-after "$end_raw" --cert-days-remaining "$days")
 fi
fi

args=(status --backup-dir "$VV_BACKUP_DIR" --max-disk-pct "$VV_BACKUP_MAX_DISK_PCT")
[ "${#cert_args[@]}" -gt 0 ] && args+=("${cert_args[@]}")
[ "$json_mode" = 1 ] && args+=(--json)

python3 -I "$VV_INTRANET_DIR/ops/backup-queue.py" "${args[@]}"

if [ "$check_stack" = 1 ] && [ "$json_mode" = 0 ]; then
 echo "Serviços ($VV_PROJECT):"
 for svc in postgres keycloak app caddy; do
  cid=$(dc ps -aq "$svc" 2>/dev/null || true)
  if [ -n "$cid" ]; then
   st=$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$cid" 2>/dev/null || echo desconhecido)
  else
   st="ausente"
  fi
  printf '  - %-10s %s\n' "$svc" "$st"
 done
fi
