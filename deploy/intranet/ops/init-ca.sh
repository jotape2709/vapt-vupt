#!/usr/bin/env bash
# Gera uma CA interna própria da loja (root.crt + root.key) para HTTPS na intranet sem ACME/internet.
#
#   ops/init-ca.sh --dir /etc/vapt-vupt/tls --name "Vapt-Vupt Loja Centro CA" [--days 3650] [--force]
#
# Saída:
#   <dir>/root.crt  (chmod 644) -> raiz pública para instalar nos computadores/celulares da loja
#   <dir>/root.key  (chmod 600) -> chave privada da CA; guardar cópia no cofre da loja, nunca no Git
set -euo pipefail

dir="" name="Vapt-Vupt Loja CA" days=3650 force=0
while [ $# -gt 0 ]; do
 case "$1" in
  --dir) dir="${2:-}"; shift 2 ;;
  --name) name="${2:-}"; shift 2 ;;
  --days) days="${2:-}"; shift 2 ;;
  --force) force=1; shift ;;
  -h|--help)
   echo "Uso: $0 --dir <diretório> [--name <CN>] [--days 3650] [--force]"
   exit 0 ;;
  *) echo "Opção desconhecida: $1" >&2; exit 2 ;;
 esac
done

[ -n "$dir" ] || { echo "ERRO: informe --dir <diretório> (ex.: /etc/vapt-vupt/tls)" >&2; exit 2; }
[[ "$days" =~ ^[0-9]+$ ]] && [ "$days" -ge 30 ] || { echo "ERRO: --days deve ser inteiro >= 30" >&2; exit 2; }
command -v openssl >/dev/null || { echo "ERRO: openssl ausente" >&2; exit 1; }

mkdir -p "$dir"
chmod 700 "$dir"

if { [ -e "$dir/root.crt" ] || [ -e "$dir/root.key" ]; } && [ "$force" != 1 ]; then
 echo "ERRO: já existe CA em $dir (root.crt/root.key). Use --force somente se quiser substituí-la." >&2
 exit 1
fi

umask 077
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
 -days "$days" -nodes -subj "/CN=$name" \
 -addext "basicConstraints=critical,CA:TRUE,pathlen:1" \
 -addext "keyUsage=critical,keyCertSign,cRLSign" \
 -addext "subjectKeyIdentifier=hash" \
 -keyout "$dir/root.key" -out "$dir/root.crt" 2>/dev/null

chmod 600 "$dir/root.key"
chmod 644 "$dir/root.crt"

fp=$(openssl x509 -in "$dir/root.crt" -noout -fingerprint -sha256 | cut -d= -f2)
enddate=$(openssl x509 -in "$dir/root.crt" -noout -enddate | cut -d= -f2)

echo "CA interna gerada em: $dir"
echo "  Certificado público (instalar nos dispositivos): $dir/root.crt"
echo "  Chave privada (chmod 600, guardar no cofre):     $dir/root.key"
echo "  SHA-256:  $fp"
echo "  Validade: até $enddate"
