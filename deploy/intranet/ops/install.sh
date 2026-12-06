#!/usr/bin/env bash
# Primeira instalação na intranet da loja (funciona 100% sem WAN quando as imagens já estão locais):
# preflight -> PostgreSQL -> migrations -> Keycloak/app/Caddy -> verificação.
# Idempotente: rodar de novo preserva volumes e dados. Não cria empresas nem usuários de demonstração.
source "$(dirname "$0")/lib.sh"
"$(dirname "$0")/preflight.sh"
load_env

log "Subindo PostgreSQL (pull_policy=$VV_PULL_POLICY)"
dc up -d postgres
wait_healthy postgres 40

log "Aplicando migrations com o papel vv_migrator"
dc --profile ops run --rm migrate

log "Subindo Keycloak (modo produção), aplicação e proxy HTTPS (o Keycloak leva ~1 min na primeira vez)"
dc up -d --wait --wait-timeout 300
dc ps

if [ "${VV_SKIP_HOST_VERIFY:-0}" != 1 ]; then
 "$(dirname "$0")/verify.sh"
fi

log "Instalação intranet concluída: $VV_APP_ORIGIN/app"
log "Próximos passos em docs/intranet/OPERACAO.md (instalar CA nos clientes, criar contas nominais e provisionar a empresa)."
