#!/usr/bin/env bash
# Provisionamento explícito na intranet (Keycloak local + banco da loja).
# A instalação da loja nasce SEM usuários e SEM empresas de demonstração.
#
# Comandos:
#   ops/provision.sh create-user --username <u1> --first-name <Nome> --last-name <Sobrenome> \
#       [--email <e>] [--password-env VAR | --password-out <arq>]
#   ops/provision.sh provision-org --name "<Loja>" --segment <market|wine_shop|bar> \
#       --unit "<Unidade>" --owner-subject <sub-uuid>
#   ops/provision.sh grant --org <org-uuid> --subject <sub-uuid> --role <viewer|operator|manager|owner>
#   ops/provision.sh revoke --org <org-uuid> --subject <sub-uuid>
#   ops/provision.sh revoke-sessions --subject <sub-uuid>
#   ops/provision.sh export --org <org-uuid>
#   ops/provision.sh drill --out <credenciais.env> [--force]   # SOMENTE ENSAIO (credenciais descartáveis)
source "$(dirname "$0")/lib.sh"
load_env

cmd="${1:-}"
[ -n "$cmd" ] || die "informe um comando: create-user | provision-org | grant | revoke | revoke-sessions | export | drill"
shift

issuer="$VV_AUTH_ORIGIN/realms/vapt"

kc_login() {
 local admin_user="${VV_KC_ADMIN_USER:-$VV_KEYCLOAK_BOOTSTRAP_ADMIN}"
 local admin_pw="${VV_KC_ADMIN_PASSWORD:-$VV_KEYCLOAK_BOOTSTRAP_PASSWORD}"
 local cfg="/tmp/kcadm.$$.config"
 KC_CFG="$cfg"
 trap 'dc exec -T keycloak rm -f "$KC_CFG" >/dev/null 2>&1 || true' EXIT
 dc exec -T -e KC_USER="$admin_user" -e KC_PASS="$admin_pw" -e KC_CFG="$cfg" keycloak \
  sh -c '/opt/keycloak/bin/kcadm.sh config credentials --server http://localhost:8080 --realm master --user "$KC_USER" --password "$KC_PASS" --config "$KC_CFG" >/dev/null'
}

kc_create_user() { # username first last email password -> imprime subject UUID
 local u="$1" first="$2" last="$3" email="$4" pw="$5"
 local args=(create users -r vapt -s "username=$u" -s enabled=true -s "firstName=$first" -s "lastName=$last" -i)
 if [ -n "$email" ]; then
  args+=(-s "email=$email" -s emailVerified=true)
 fi
 local uid
 uid=$(dc exec -T keycloak /opt/keycloak/bin/kcadm.sh "${args[@]}" --config "$KC_CFG" | tr -d '\r\n')
 [ -n "$uid" ] || die "falha ao criar usuário $u no Keycloak"
 dc exec -T -e KC_UID="$uid" -e KC_NEW_PW="$pw" -e KC_CFG="$KC_CFG" keycloak \
  sh -c '/opt/keycloak/bin/kcadm.sh set-password -r vapt --userid "$KC_UID" --new-password "$KC_NEW_PW" --config "$KC_CFG" >/dev/null'
 printf '%s\n' "$uid"
}

gen_pw() {
 printf 'Vv!%s' "$("$VV_CLOUD_DIR/ops/gen-secret.sh" 20 | tr -dc 'A-Za-z0-9' | cut -c1-16)"
}

case "$cmd" in
 create-user)
  username="" first="" last="" email="" pw_env="" pw_out=""
  while [ $# -gt 0 ]; do
   case "$1" in
    --username) username="${2:-}"; shift 2 ;;
    --first-name) first="${2:-}"; shift 2 ;;
    --last-name) last="${2:-}"; shift 2 ;;
    --email) email="${2:-}"; shift 2 ;;
    --password-env) pw_env="${2:-}"; shift 2 ;;
    --password-out) pw_out="${2:-}"; shift 2 ;;
    *) die "opção desconhecida: $1" ;;
   esac
  done
  [ -n "$username" ] && [ -n "$first" ] && [ -n "$last" ] || die "create-user exige --username, --first-name e --last-name"
  pw=""
  if [ -n "$pw_env" ]; then
   pw="${!pw_env:-}"
   [ "${#pw}" -ge 12 ] || die "variável $pw_env ausente ou com menos de 12 caracteres (política do realm)"
  elif [ -n "$pw_out" ]; then
   pw=$(gen_pw)
   umask 077
   printf '%s\n' "$pw" > "$pw_out"
   chmod 600 "$pw_out"
  else
   die "informe --password-env VAR ou --password-out ARQUIVO (senhas nunca vão na linha de comando)"
  fi
  kc_login
  uid=$(kc_create_user "$username" "$first" "$last" "$email" "$pw")
  python3 -I -c 'import json,sys; print(json.dumps({"username":sys.argv[1],"subject":sys.argv[2],"issuer":sys.argv[3]}))' "$username" "$uid" "$issuer"
  ;;

 provision-org)
  name="" segment="" unit="Loja Principal" owner_sub=""
  while [ $# -gt 0 ]; do
   case "$1" in
    --name) name="${2:-}"; shift 2 ;;
    --segment) segment="${2:-}"; shift 2 ;;
    --unit) unit="${2:-}"; shift 2 ;;
    --owner-subject) owner_sub="${2:-}"; shift 2 ;;
    *) die "opção desconhecida: $1" ;;
   esac
  done
  [ -n "$name" ] && [ -n "$segment" ] && [ -n "$owner_sub" ] || die "provision-org exige --name, --segment e --owner-subject"
  dc --profile ops run --rm -T admin provision --name "$name" --segment "$segment" --unit "$unit" \
   --owner-issuer "$issuer" --owner-subject "$owner_sub"
  ;;

 grant)
  org="" sub="" role=""
  while [ $# -gt 0 ]; do
   case "$1" in
    --org) org="${2:-}"; shift 2 ;;
    --subject) sub="${2:-}"; shift 2 ;;
    --role) role="${2:-}"; shift 2 ;;
    *) die "opção desconhecida: $1" ;;
   esac
  done
  [ -n "$org" ] && [ -n "$sub" ] && [ -n "$role" ] || die "grant exige --org, --subject e --role"
  dc --profile ops run --rm -T admin grant --org "$org" --issuer "$issuer" --subject "$sub" --role "$role"
  ;;

 revoke)
  org="" sub=""
  while [ $# -gt 0 ]; do
   case "$1" in
    --org) org="${2:-}"; shift 2 ;;
    --subject) sub="${2:-}"; shift 2 ;;
    *) die "opção desconhecida: $1" ;;
   esac
  done
  [ -n "$org" ] && [ -n "$sub" ] || die "revoke exige --org e --subject"
  dc --profile ops run --rm -T admin revoke --org "$org" --issuer "$issuer" --subject "$sub"
  ;;

 revoke-sessions)
  sub=""
  while [ $# -gt 0 ]; do
   case "$1" in
    --subject) sub="${2:-}"; shift 2 ;;
    *) die "opção desconhecida: $1" ;;
   esac
  done
  [ -n "$sub" ] || die "revoke-sessions exige --subject"
  dc --profile ops run --rm -T admin revoke-sessions --issuer "$issuer" --subject "$sub"
  ;;

 export)
  org=""
  while [ $# -gt 0 ]; do
   case "$1" in
    --org) org="${2:-}"; shift 2 ;;
    *) die "opção desconhecida: $1" ;;
   esac
  done
  [ -n "$org" ] || die "export exige --org"
  dc --profile ops run --rm -T admin export --org "$org"
  ;;

 drill)
  out="" force=0 org_name="Mercado Intranet (Ensaio)"
  while [ $# -gt 0 ]; do
   case "$1" in
    --out) out="${2:-}"; shift 2 ;;
    --name) org_name="${2:-}"; shift 2 ;;
    --force) force=1; shift ;;
    *) die "opção desconhecida: $1" ;;
   esac
  done
  [ -n "$out" ] || die "drill exige --out <arquivo-credenciais-descartaveis.env>"
  existing_orgs=$(psql_super -d vapt_vupt -c "SELECT count(*) FROM organizations")
  if [ "$existing_orgs" != 0 ] && [ "$force" != 1 ]; then
   die "o banco já tem $existing_orgs organização(ões); recuso provisionar massa de ensaio sem --force"
  fi
  kc_login
  gestor_pw=$(gen_pw)
  operador_pw=$(gen_pw)
  gestor_sub=$(kc_create_user "gestor.ensaio" "Gestor" "Ensaio" "gestor.ensaio@loja.invalid" "$gestor_pw")
  operador_sub=$(kc_create_user "operador.ensaio" "Operador" "Ensaio" "operador.ensaio@loja.invalid" "$operador_pw")
  prov=$(dc --profile ops run --rm -T admin provision --name "$org_name" --segment market --unit "Balcão Principal" \
   --owner-issuer "$issuer" --owner-subject "$gestor_sub")
  org_id=$(python3 -I -c 'import json,sys; print(json.loads(sys.argv[1])["organizationId"])' "$prov")
  unit_id=$(python3 -I -c 'import json,sys; print(json.loads(sys.argv[1])["unitId"])' "$prov")
  dc --profile ops run --rm -T admin grant --org "$org_id" --issuer "$issuer" --subject "$operador_sub" --role operator >/dev/null
  umask 077
  cat > "$out" <<EOF
# Credenciais DESCARTÁVEIS de ensaio (geradas por deploy/intranet/ops/provision.sh drill)
DRILL_ORG_NAME='$org_name'
DRILL_ORG_ID='$org_id'
DRILL_UNIT_ID='$unit_id'
DRILL_ISSUER='$issuer'
DRILL_OWNER_USER='gestor.ensaio'
DRILL_OWNER_PASSWORD='$gestor_pw'
DRILL_OWNER_SUBJECT='$gestor_sub'
DRILL_OPERATOR_USER='operador.ensaio'
DRILL_OPERATOR_PASSWORD='$operador_pw'
DRILL_OPERATOR_SUBJECT='$operador_sub'
EOF
  chmod 600 "$out"
  log "Massa descartável de ensaio provisionada: $org_name ($org_id)"
  log "Contas criadas: gestor.ensaio (proprietário) e operador.ensaio (operador). Credenciais em: $out (chmod 600)"
  ;;

 *)
  die "comando desconhecido: $cmd"
  ;;
esac
