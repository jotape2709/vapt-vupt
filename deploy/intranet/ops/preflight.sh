#!/usr/bin/env bash
# Confere o .env, os arquivos TLS e as imagens locais da instalação em intranet antes de iniciar.
# Não altera nada e não requer acesso à internet.
# VV_ALLOW_TEST_DOMAINS=1 aceita domínios .test/.invalid (somente ensaio isolado).
source "$(dirname "$0")/lib.sh"
load_env

errors=0
bad() { echo "  ✗ $*"; errors=$((errors+1)); }
ok() { echo "  ✓ $*"; }

echo "Arquivo: $VV_ENV_FILE"
perm=$(stat -c %a "$VV_ENV_FILE")
[ "$perm" = 600 ] && ok "permissão 600" || bad "permissão $perm (use chmod 600)"

for v in VV_APP_IMAGE VV_POSTGRES_IMAGE VV_KEYCLOAK_IMAGE VV_CADDY_IMAGE \
         VV_APP_ORIGIN VV_AUTH_ORIGIN VV_TLS_DIR \
         VV_POSTGRES_PASSWORD VV_MIGRATOR_PASSWORD VV_RUNTIME_PASSWORD \
         VV_KEYCLOAK_DB_PASSWORD VV_KEYCLOAK_BOOTSTRAP_PASSWORD VV_OIDC_CLIENT_SECRET; do
 val="${!v:-}"
 if [ -z "$val" ]; then bad "$v vazio"
 elif [[ "$val" == *REPLACE* ]]; then bad "$v ainda tem valor de modelo"
 fi
done

secrets=(VV_POSTGRES_PASSWORD VV_MIGRATOR_PASSWORD VV_RUNTIME_PASSWORD VV_KEYCLOAK_DB_PASSWORD VV_KEYCLOAK_BOOTSTRAP_PASSWORD VV_OIDC_CLIENT_SECRET)
for v in "${secrets[@]}"; do
 val="${!v:-}"
 [ "${#val}" -ge 24 ] || bad "$v com menos de 24 caracteres"
 [[ "$val" == dev-only* ]] && bad "$v é credencial de desenvolvimento"
done

badfmt=$(python3 -I - "$VV_ENV_FILE" "${secrets[@]}" <<'PY'
import re, sys
lines = {}
for raw in open(sys.argv[1], encoding="utf-8"):
    m = re.match(r"([A-Z0-9_]+)=(.*)$", raw.rstrip("\n"))
    if m: lines[m.group(1)] = m.group(2)
ok = re.compile(r"'[^'\"\\\s{}`]+'")
print(" ".join(v for v in sys.argv[2:] if not ok.fullmatch(lines.get(v, ""))))
PY
)
[ -z "$badfmt" ] && ok "segredos entre aspas simples e sem caracteres proibidos" \
 || bad "formato inseguro em: $badfmt (use NOME='valor' sem ' \" \\ espaço { } crase; gere com ../cloud/ops/gen-secret.sh)"

if parity=$(dc config --format json 2>/dev/null | python3 -I -c '
import json, os, sys
cfg = json.load(sys.stdin)["services"]
pairs = [("postgres", "POSTGRES_PASSWORD", "VV_POSTGRES_PASSWORD"),
         ("postgres", "VV_MIGRATOR_PASSWORD", "VV_MIGRATOR_PASSWORD"),
         ("postgres", "VV_RUNTIME_PASSWORD", "VV_RUNTIME_PASSWORD"),
         ("keycloak", "KC_DB_PASSWORD", "VV_KEYCLOAK_DB_PASSWORD"),
         ("keycloak", "KC_BOOTSTRAP_ADMIN_PASSWORD", "VV_KEYCLOAK_BOOTSTRAP_PASSWORD"),
         ("app", "OIDC_CLIENT_SECRET", "VV_OIDC_CLIENT_SECRET"),
         ("app", "DATABASE_PASSWORD", "VV_RUNTIME_PASSWORD")]
got = lambda svc, key: (cfg[svc]["environment"].get(key) or "").replace("$$", "$")
print(" ".join(var for svc, key, var in pairs if got(svc, key) != os.environ.get(var, "")))'); then
 [ -z "$parity" ] && ok "Compose e scripts leem os mesmos segredos" \
  || bad "Compose lê valor diferente do bash para: $parity"
else
 bad "não foi possível conferir a leitura do .env pelo Compose"
fi

dups=$(for v in "${secrets[@]}"; do echo "${!v:-}"; done | sort | uniq -d | grep -c . || true)
[ "$dups" = 0 ] && ok "segredos distintos entre si" || bad "há segredos repetidos"

for v in VV_APP_ORIGIN VV_AUTH_ORIGIN; do
 val="${!v:-}"
 if ! [[ "$val" =~ ^https://[a-z0-9.-]+(:[0-9]+)?$ ]]; then
  bad "$v deve ser https://host[:porta] sem caminho"
  continue
 fi
 host=$(printf '%s' "$val" | sed -E 's|^https://||; s|:[0-9]+$||')
 if [[ "$host" = "localhost" || "$host" = "127.0.0.1" || "$host" == *.localhost ]]; then
  bad "$v não pode usar localhost/127.0.0.1 na intranet (outros dispositivos na LAN não alcançariam)"
 fi
 if [ "${VV_ALLOW_TEST_DOMAINS:-0}" != 1 ] && [[ "$host" =~ \.(test|invalid|example)$ ]]; then
  bad "$v usa domínio reservado de teste ($host)"
 fi
done
[ "${VV_APP_ORIGIN:-}" != "${VV_AUTH_ORIGIN:-}" ] && ok "origens da aplicação e do login separadas" || bad "app e login precisam de origens diferentes"

case "${VV_APP_IMAGE:-}" in
 *:latest|*:latest@*) bad "VV_APP_IMAGE não pode usar latest" ;;
 *:*) ok "imagem da aplicação com versão: $VV_APP_IMAGE" ;;
 *) bad "VV_APP_IMAGE sem versão" ;;
esac

caddyfile_path="$(resolve_path "$VV_CADDYFILE")"
[ -f "$caddyfile_path" ] && ok "Caddyfile encontrado: $VV_CADDYFILE" || bad "Caddyfile ausente: $caddyfile_path"

tls_dir_path="$(resolve_path "${VV_TLS_DIR:-}")"
if [ -d "$tls_dir_path" ]; then
 case "$VV_TLS_MODE" in
  internal-ca)
   if [ -f "$tls_dir_path/root.crt" ] && openssl x509 -in "$tls_dir_path/root.crt" -noout -text 2>/dev/null | grep -q 'CA:TRUE'; then
    ok "CA interna válida em $tls_dir_path/root.crt"
   else
    bad "CA interna ausente ou inválida: $tls_dir_path/root.crt (gere com ops/init-ca.sh)"
   fi
   if [ -f "$tls_dir_path/root.key" ]; then
    kperm=$(stat -c %a "$tls_dir_path/root.key")
    if [ "$kperm" = 600 ] || [ "$kperm" = 400 ] || [ "$kperm" = 640 ] || [ "$kperm" = 440 ]; then
     ok "chave privada da CA protegida (permissão $kperm)"
    else
     bad "permissão ampla em $tls_dir_path/root.key ($kperm; use chmod 600)"
    fi
   else
    bad "chave privada da CA ausente: $tls_dir_path/root.key"
   fi
   ;;
  certfiles)
   for pair in "app.crt app.key" "auth.crt auth.key"; do
    crt="${pair%% *}" key="${pair#* }"
    if [ -f "$tls_dir_path/$crt" ] && openssl x509 -in "$tls_dir_path/$crt" -noout 2>/dev/null; then
     ok "certificado válido: $crt"
    else
     bad "certificado ausente ou inválido: $tls_dir_path/$crt"
    fi
    if [ -f "$tls_dir_path/$key" ]; then
     kperm=$(stat -c %a "$tls_dir_path/$key")
     if [ "$kperm" = 600 ] || [ "$kperm" = 400 ] || [ "$kperm" = 640 ] || [ "$kperm" = 440 ]; then
      ok "chave privada $key protegida (permissão $kperm)"
     else
      bad "permissão ampla em $tls_dir_path/$key ($kperm; use chmod 600)"
     fi
    else
     bad "chave privada ausente: $tls_dir_path/$key"
    fi
   done
   ;;
  *)
   bad "VV_TLS_MODE inválido: $VV_TLS_MODE (use internal-ca ou certfiles)"
   ;;
 esac
else
 bad "diretório TLS ausente: $tls_dir_path"
fi

if [ -n "${VV_CA_CERT:-}" ]; then
 ca_cert_path="$(resolve_path "$VV_CA_CERT")"
 [ -f "$ca_cert_path" ] && ok "VV_CA_CERT presente: $VV_CA_CERT" || bad "VV_CA_CERT ausente: $ca_cert_path"
fi

if command -v docker >/dev/null && docker compose version >/dev/null 2>&1; then
 ok "docker compose disponível"
 if [ "$VV_PULL_POLICY" = "never" ]; then
  missing=0
  for img in "$VV_APP_IMAGE" "$VV_POSTGRES_IMAGE" "$VV_KEYCLOAK_IMAGE" "$VV_CADDY_IMAGE"; do
   if ! docker image inspect "$img" >/dev/null 2>&1; then
    bad "imagem ausente localmente (VV_PULL_POLICY=never): $img (use ops/package-images.sh)"
    missing=1
   fi
  done
  [ "$missing" = 0 ] && ok "todas as 4 imagens disponíveis localmente (pronto para iniciar sem WAN)"
  if [ -n "${VV_BACKUP_REMOTE:-}" ] && ! docker image inspect "$VV_RCLONE_IMAGE" >/dev/null 2>&1; then
   bad "imagem de envio externo ausente localmente (VV_PULL_POLICY=never): $VV_RCLONE_IMAGE (use ops/package-images.sh build --with-rclone)"
  fi
 fi
 dc config -q && ok "compose válido" || bad "compose inválido"
else
 bad "docker compose ausente"
fi

if [ -n "${VV_BACKUP_AGE_RECIPIENT:-}" ]; then
 if [[ "$VV_BACKUP_AGE_RECIPIENT" == *REPLACE* ]] || ! [[ "$VV_BACKUP_AGE_RECIPIENT" =~ ^age1[0-9a-z]{40,}$ ]]; then
  bad "VV_BACKUP_AGE_RECIPIENT inválido (informe a chave pública age1...)"
 else
  ok "chave pública age configurada para backup cifrado"
 fi
 command -v age >/dev/null && ok "binário age disponível" || bad "age ausente (necessário para ops/backup.sh)"
fi

if [ -n "${VV_BACKUP_REMOTE:-}" ]; then
 [ -n "${VV_BACKUP_AGE_RECIPIENT:-}" ] || bad "VV_BACKUP_REMOTE exige VV_BACKUP_AGE_RECIPIENT (nunca enviar backup sem cifra)"
 if [ -f "$VV_BACKUP_ENV_FILE" ]; then
  bperm=$(stat -c %a "$VV_BACKUP_ENV_FILE")
  [ "$bperm" = 600 ] && ok "credencial externa com permissão 600 ($VV_BACKUP_ENV_FILE)" || bad "permissão $bperm em $VV_BACKUP_ENV_FILE (use chmod 600)"
  grep -q 'REPLACE' "$VV_BACKUP_ENV_FILE" && bad "$VV_BACKUP_ENV_FILE ainda tem valor de modelo (REPLACE)" || ok "credencial externa preenchida"
 else
  bad "credencial de backup externo ausente: $VV_BACKUP_ENV_FILE (copie de backup.env.example)"
 fi
fi

# A chave privada age (decifragem) nunca deve permanecer no servidor de operação ou no diretório de backups.
if [ -d "$VV_INTRANET_DIR" ] && grep -rElq --exclude-dir=ops --exclude-dir=test -- '^AGE-SECRET-KEY-1[A-Z0-9]{40,}' "$VV_INTRANET_DIR" 2>/dev/null; then
 bad "chave privada age encontrada em $VV_INTRANET_DIR (mantenha somente no cofre fora do servidor)"
fi
if [ -n "${VV_BACKUP_DIR:-}" ] && [ -d "$VV_BACKUP_DIR" ] && grep -rElq -- '^AGE-SECRET-KEY-1[A-Z0-9]{40,}' "$VV_BACKUP_DIR" 2>/dev/null; then
 bad "chave privada age encontrada em $VV_BACKUP_DIR (mantenha somente no cofre fora do servidor)"
fi

if [ "$errors" -gt 0 ]; then
 echo "Preflight intranet: $errors problema(s)."
 exit 1
fi
echo "Preflight intranet aprovado."
