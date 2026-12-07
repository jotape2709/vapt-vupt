#!/usr/bin/env bash
# Script executado DENTRO de cada contêiner cliente independente na LAN isolada (sem WAN).
#
# Modos:
#   TRUST_CA=1  instala /ca/root.crt no armazenamento de CA do Linux e no NSS DB do Chromium
#   TRUST_CA=0  NÃO instala a CA (usado para provar que cliente sem confiança TLS é recusado)
#
# Variáveis esperadas: E2E_INTRANET_ROLE, E2E_BASE_URL, E2E_AUTH_ORIGIN, VV_DRILL_APP_HOST, VV_DRILL_AUTH_HOST.
set -euo pipefail

role="${E2E_INTRANET_ROLE:?}"
trust_ca="${TRUST_CA:-1}"

echo "=== Cliente virtual [$role] (hostname=$(hostname), ip=$(ip -4 -o addr show scope global | awk '{print $4}' | paste -sd, -)) ==="

# 1. Evidência de rede local sem WAN (sem rota padrão e sem alcance externo)
routes=$(ip route show)
echo "Rotas de rede:"
printf '%s\n' "$routes" | sed 's/^/  /'
if printf '%s\n' "$routes" | grep -q '^default '; then
 echo "ERRO: cliente [$role] possui rota default (WAN ativa)!" >&2
 exit 1
fi
if curl -sS --connect-timeout 3 -m 4 https://1.1.1.1/ >/dev/null 2>&1; then
 echo "ERRO: cliente [$role] alcançou 1.1.1.1 (WAN não isolada)!" >&2
 exit 1
fi
echo "  ✓ WAN indisponível no cliente (sem rota default; 1.1.1.1 inalcançável)"

# 2. Evidência de DNS local resolvendo app e login para IP da LAN (não 127.0.0.1)
app_ip=$(getent ahostsv4 "${VV_DRILL_APP_HOST:?}" | awk 'NR==1{print $1}')
auth_ip=$(getent ahostsv4 "${VV_DRILL_AUTH_HOST:?}" | awk 'NR==1{print $1}')
[ -n "$app_ip" ] && [ "$app_ip" != "127.0.0.1" ] || { echo "ERRO: DNS local falhou para $VV_DRILL_APP_HOST ($app_ip)" >&2; exit 1; }
[ -n "$auth_ip" ] && [ "$auth_ip" != "127.0.0.1" ] || { echo "ERRO: DNS local falhou para $VV_DRILL_AUTH_HOST ($auth_ip)" >&2; exit 1; }
echo "  ✓ DNS local na LAN: $VV_DRILL_APP_HOST -> $app_ip | $VV_DRILL_AUTH_HOST -> $auth_ip"

# 3. Isolamento de rede: o cliente na LAN não alcança diretamente postgres, keycloak nem app
if getent hosts postgres >/dev/null 2>&1 || getent hosts keycloak >/dev/null 2>&1; then
 echo "ERRO: cliente na LAN resolveu serviços internos (postgres/keycloak)" >&2
 exit 1
fi
echo "  ✓ isolamento LAN: serviços internos (postgres/keycloak) invisíveis para o cliente"

# 4. Confiança TLS efetiva (ou ausência proposital no controle negativo)
if [ "$trust_ca" = "1" ]; then
 [ -f /ca/root.crt ] || { echo "ERRO: /ca/root.crt ausente" >&2; exit 1; }
 cp /ca/root.crt /usr/local/share/ca-certificates/vapt-vupt-loja-ca.crt
 update-ca-certificates >/dev/null 2>&1
 mkdir -p "$HOME/.pki/nssdb"
 certutil -d "sql:$HOME/.pki/nssdb" -N --empty-password
 certutil -d "sql:$HOME/.pki/nssdb" -A -t "C,," -n "Vapt-Vupt Loja CA" -i /ca/root.crt
 export NODE_EXTRA_CA_CERTS=/ca/root.crt
 echo "  ✓ CA interna instalada no SO (update-ca-certificates) e no Chromium (NSS DB)"

 # Verificação estrita via curl (sem -k e sem --cacert: usa o trust store do SO!)
 curl -fsS -m 15 "$E2E_BASE_URL/ready" >/dev/null
 curl -fsS -m 15 "$E2E_AUTH_ORIGIN/realms/vapt/.well-known/openid-configuration" >/dev/null
 admin_code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 "$E2E_AUTH_ORIGIN/admin/")
 [ "$admin_code" = "404" ] || { echo "ERRO: /admin/ respondeu HTTP $admin_code pela LAN" >&2; exit 1; }
 echo "  ✓ curl estrito (trust store do SO, sem -k): /ready=200, OIDC discovery=200, /admin/=404"
else
 echo "  • Modo controle negativo (TRUST_CA=0): CA interna NÃO instalada"
 if curl -fsS -m 10 "$E2E_BASE_URL/ready" >/dev/null 2>&1; then
  echo "ERRO: curl aceitou certificado sem CA instalada!" >&2
  exit 1
 fi
 echo "  ✓ curl sem CA recusou o certificado TLS (comportamento esperado)"
fi

# 5. Executa o teste Playwright real (ignoreHTTPSErrors = false!)
cd /work
spec="${E2E_SPEC:-tests/e2e-real/intranet-lan.spec.ts}"
exec npx playwright test -c playwright.real.config.ts --trace off "$spec"
