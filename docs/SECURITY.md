# Segurança e operação

Esta versão não está liberada para produção nem certificada conforme LGPD.

- Segredos somente no ambiente do servidor. Nunca variáveis VITE_ para chaves, banco ou tokens. .env é ignorado.
- OIDC externo com BFF ([AUTH.md](AUTH.md)): Authorization Code + PKCE S256, `state` e `nonce` por `openid-client`; ID Token validado no servidor. Emissor HTTPS obrigatório, exceto `localhost` com `OIDC_ALLOW_HTTP=true`. Sem as variáveis de identidade a API não inicia; não existe modo de autenticação falsa.
- Sessão de servidor: cookie opaco HttpOnly, SameSite=Lax, `Secure`/`__Host-` em HTTPS; hash SHA-256 no banco; 30 min de inatividade e 12 h absolutas; rotação no login; revogação no logout e por comando administrativo. Tokens nunca vão para localStorage.
- CSRF: token sincronizador em toda escrita, mais verificação de `Origin`/`Sec-Fetch-Site`.
- Autorização: membership e função conferidas no banco a cada operação ([AUTHORIZATION.md](AUTHORIZATION.md)); RLS com FORCE; a API recusa iniciar com papel privilegiado.
- Logotipo: só PNG/JPEG/WebP (sem SVG), até 256 KB e 16–1024 px, estrutura conferida no servidor; servido com `X-Content-Type-Options: nosniff` e CSP `sandbox`, apenas a membros.
- Limitações: sem back-channel logout do provedor; sem MFA exigido pelo realm local; rate limit em memória de um processo.
- Fastify usa helmet, rate limiting por IP sem trustProxy e corpo limitado. Reverse proxy exige configuração de proxy confiável; múltiplas réplicas exigirão limiter compartilhado.
- React renderiza texto; não se aceita CSS/HTML arbitrário no tema. Paletas de tokens não concedem permissões. SVG de usuário não é aceito.
- Banco usa SQL parametrizado e transações com escopo tenant. Aplicar grants mínimos descritos na migration. Nunca usar conta administrativa na API.
- Logs não incluem Authorization/cookie. Auditoria de alterações no banco ainda não é armazenamento imutável externo. Mensagens internas de erro ficam no servidor; acesso aos logs deve ser restrito.
- Não tratar demo como ambiente para dados pessoais, senhas ou documentos reais. Não prometer exclusão, retenção ou conformidade ainda não implementadas.

## Instalação em intranet e operação (atualizado na entrega C)

- **Intranet (`deploy/intranet/`, [ADR 0002](adr/0002-piloto-em-intranet.md), [guia de operação](intranet/OPERACAO.md)):** perfil prioritário do piloto com Caddy TLS offline (CA interna via `ops/init-ca.sh` ou certificados pré-emitidos via `Caddyfile.certfiles`), empacotamento/carga offline de imagens (`ops/package-images.sh`), validação (`ops/preflight.sh`), instalação idempotente (`ops/install.sh`), verificação HTTPS/OIDC estrita (`ops/verify.sh`), provisionamento explícito sem usuários de exemplo (`ops/provision.sh`), backup cifrado sem internet com fila durável pendente (`ops/backup.sh`, `ops/backup-sync.sh`, `ops/backup-status.sh`), restauração em instalação limpa com invalidação de sessões (`ops/restore.sh`) e ensaios autônomos sem WAN (`deploy/intranet/test/drill.sh` e `drill-recovery.sh`). O PostgreSQL e a API não publicam portas; o console do Keycloak fica preso a `127.0.0.1` e retorna HTTP 404 pela LAN.
- **Nuvem (`deploy/cloud/`, [ADR 0001](adr/0001-hospedagem-em-nuvem.md), [guia de operação](cloud/OPERACAO.md)):** já existem scripts ensaiados em ambiente isolado para TLS via Caddy, backup cifrado com `age` e snapshot por banco (`ops/backup.sh`), restauração com conferência de invariantes (`ops/restore.sh`) e atualização com verificação pública e reversão (`ops/update.sh`).
- **Desenvolvimento (`compose.yaml` da raiz):** continua **somente para desenvolvimento** (HTTP em `localhost`, senhas de exemplo, Keycloak `start-dev`, imagem sem versão fixa).
- **Ainda pendente antes de operação comercial com dados reais:** homologação física nos dispositivos da loja (Entrega D), cofre/armazenamento externo real com bloqueio contra exclusão (Object Lock ou mídia cifrada rotativa), ativação real dos timers `systemd`, fixação de imagens por digest verificado, alertas operacionais de expiração de certificado e definição formal de RPO/RTO com o responsável da loja. O aceite do piloto de estoque não abrange vendas/PDV, pagamentos ou emissão fiscal.

## LGPD e revisão

Mapear controlador/operador, finalidade, base legal, retenção, direitos do titular, resposta a incidentes, acesso de suporte e subprocessadores antes de captar dados pessoais. Realizar revisão técnica e jurídica adequada. Isto é backlog de implementação, não declaração de conformidade.

Reportar problemas ao mantenedor pelos canais do perfil GitHub, sem publicar credenciais ou dados pessoais em issues.
