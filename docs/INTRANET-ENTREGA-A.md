# Intranet — Entrega A: estoque autônomo na LAN sem dependência da internet

## 1. Base e escopo

- **Branch de trabalho:** `intranet/entrega-a` (local, reversível; sem merge em `main` e sem publicação).
- **SHA de origem (`main`):** `c06ad024f8a4e2366c0be9d80c1318bda9b40a5e` — merge do PR #11 (`product/cycle-02`, head `02fef470bf0096d7a8ee16473d3ec3272228f77c`, concluído em `2026-12-06T01:00:27Z`).
- **Verificação da base:** `main` em `c06ad024f8a4e2366c0be9d80c1318bda9b40a5e` já contém `/app`, `ApiGateway`, BFF com OIDC/CSRF/sessão de servidor, migrations `001` e `002`, `deploy/cloud/` e o fluxo real do ciclo 02. A trilha divergente `next/foundation-product` não foi usada.
- **Decisão de arquitetura:** [ADR 0002 — Prioridade do piloto em intranet](adr/0002-piloto-em-intranet.md) (preservando [ADR 0001](adr/0001-hospedagem-em-nuvem.md) no histórico para a modalidade opcional em nuvem).
- **Guia executável:** [docs/intranet/OPERACAO.md](intranet/OPERACAO.md).

## 2. O que foi entregue

1. **Perfil acionável de intranet em `deploy/intranet/`** compartilhando a imagem de produção (`deploy/cloud/Dockerfile`), as rotas de proxy (`deploy/cloud/caddy/sites.caddy`), os papéis restritos do PostgreSQL (`deploy/cloud/postgres/init/01-roles.sh`) e o realm de produção sem usuários de exemplo (`deploy/cloud/keycloak/realm-vapt.json`):
   - `deploy/intranet/compose.yaml` (`pull_policy: ${VV_PULL_POLICY:-never}`, sem `VV_ACME_EMAIL`, Keycloak `start` com console preso a `127.0.0.1`, PostgreSQL e API sem portas publicadas, volumes persistentes `pgdata`, `caddy_data`, `caddy_config`).
   - `deploy/intranet/caddy/Caddyfile` (CA interna offline) e `deploy/intranet/caddy/Caddyfile.certfiles` (certificados pré-emitidos sem ACME).
   - `deploy/intranet/.env.example` (somente modelo, sem credenciais).
   - `deploy/intranet/ops/`: `lib.sh`, `init-ca.sh`, `package-images.sh` (separando `build --out` online de `load` offline com SHA-256), `preflight.sh`, `install.sh`, `verify.sh` e `provision.sh` (provisionamento nominal + comando explícito `drill` com credenciais descartáveis em arquivo `chmod 600`).
2. **Ensaio autônomo sem WAN e parametrização de `tests/e2e-real/`:**
   - `deploy/intranet/test/compose.offline.yaml`, `Dockerfile.client`, `client-run.sh`, `drill.sh` e `tests/e2e-real/intranet-lan.spec.ts`.
   - `tests/e2e-real/helpers.ts`, `real-flow.spec.ts`, `after-restart.spec.ts`, `playwright.real.config.ts` e `scripts/e2e-real.sh` parametrizados (`E2E_AUTH_ORIGIN`, `E2E_CA_CERT`, credenciais), preservando 100% o modo de desenvolvimento em `localhost`.
   - `tests/intranet-profile.test.ts` adicionado à suíte `npm test`.
3. **Correção encontrada durante o ensaio móvel (390 px):**
   - No ciclo 02, `.user-strip` ficava com `display: none` abaixo de `920 px` (`apps/web/styles.css`), deixando operadores sem botão **Sair** em celulares e tablets estreitos. Corrigido em `apps/web/RealApp.tsx` e `apps/web/styles.css` com `.mobile-logout` (oculto no desktop, visível na faixa de navegação móvel com alvo de 44 px, sem rolagem horizontal).
4. **Atualização da documentação:**
   - Criados `docs/adr/0002-piloto-em-intranet.md` e `docs/intranet/OPERACAO.md`.
   - Atualizados `README.md`, `docs/SECURITY.md` (removida a anotação obsoleta que tratava os scripts de backup/recuperação/TLS como ausentes), `docs/ARCHITECTURE.md` (ADR 005) e `docs/cloud/OPERACAO.md`.

## 3. Verificações executadas e resultados

Ambiente desta execução: Linux (Ubuntu 24.04), Node.js `v22.23.5`, npm `12.2.2`, Docker `29.10.0`, Docker Compose `v5.8.0`, Google Chrome `158.0.8127.36` (host) e Debian Chromium (contêiner cliente virtual).

| Verificação | Comando | Classificação | Resultado observado e evidência |
|---|---|---|---|
| Dependências reproduzíveis e auditoria | `npm ci` e `npm audit --json` | **Passou** | 275 pacotes instalados; **0 vulnerabilidades** após correções transitivas compatíveis (`minimatch` → `11.0.10`, `glob` → `14.0.7`, `cross-spawn` → `7.1.2`) que resolveram a falha da execução `47590793749` mantendo a auditoria ativa |
| Lint | `npm run lint` | **Passou** | 0 erros, 0 avisos |
| Build cliente (`tsc` + Vite) | `npm run build` | **Passou** | `dist/assets/index-*.js` 405,77 kB (123,13 kB gzip), `dist/assets/index-*.css` 55,74 kB |
| Build servidor (`esbuild`) | `npm run build:server` | **Passou** | `dist-server/api/{server,migrate,admin-cli}.js` gerados |
| Sintaxe de scripts + Caddyfiles (intranet e nuvem) | `bash -n ...` e `caddy:2.11 caddy validate` | **Passou** | Todos os scripts válidos; `deploy/intranet/caddy/Caddyfile` (CA interna, `root.key` `chmod 600`), `Caddyfile.certfiles` e `deploy/cloud/caddy/Caddyfile` aprovados pelo Caddy 2.11 |
| Testes unitários + integração com PostgreSQL 17 descartável | `npm run db:migrate && node --import tsx --test --test-concurrency=1 tests/*.test.ts` (`TEST_ADMIN_DATABASE_URL` em `postgres:17` efêmero) | **Passou** | **53 aprovados**, 0 falhas, 0 ignorados (inclui 3 testes em `tests/intranet-profile.test.ts` cobrindo intranet e preservação do perfil de nuvem, RLS e papel restrito `vv_app`) |
| Compatibilidade da versão anterior sobre o schema | `bash scripts/compat-previous.sh 93d11243e61df55880f0159d39d554e5f1219481` (PostgreSQL 17 descartável) | **Passou** | **40/40 aprovados**, 0 falhas, 0 ignorados |
| Navegador demo + responsividade | `PLAYWRIGHT_CHROMIUM_PATH=/usr/bin/google-chrome npm run test:browser` | **Passou** | **32/32 aprovados** (desktop e mobile) |
| Modo dev `localhost` (Compose + E2E real + reinício) | `VV_COMPOSE_CLEAN=1 bash scripts/compose-validate.sh` + `npm run test:e2e-real` | **Passou** | `compose-validate.sh` aprovado; **12 aprovados** (`real-flow.spec.ts`) + **1 aprovado** (`after-restart.spec.ts`) |
| Empacotamento e carga offline de imagens | `VV_TEST_BUNDLE=1 bash deploy/intranet/test/drill.sh` (etapa `package-images.sh`) | **Passou** | Pacote `502 MB` exportado (`app` + `postgres:17` + `keycloak:26.4` + `caddy:2.11`), SHA-256 conferido e carregado com `docker load` |
| Ensaio autônomo de intranet sem WAN (clientes virtuais) | `VV_OFFLINE_ONLY=1 VV_DRILL_SHOTS_DIR=$PWD/docs/review/intranet-a bash deploy/intranet/test/drill.sh` | **Passou** | Concluído em **230 s** sem baixar nenhuma imagem (`VV_PULL_POLICY=never`). Relatório bruto: [drill-report.txt](review/intranet-a/drill-report.txt); capturas em [docs/review/intranet-a/](review/intranet-a/) |
| Validação física em hardware real da loja (PC Windows, Android, iOS/Safari, Wi-Fi/DNS/DHCP físicos) | Ver seção 7 de [docs/intranet/OPERACAO.md](intranet/OPERACAO.md) | **Não executado** | Sem dispositivos físicos nem rede LAN/Wi-Fi da loja disponíveis nesta VM remota |
| Backup/restauração da intranet com fila offline (Entrega C) | `deploy/cloud/ops/backup.sh` / `restore.sh` adaptados à LAN | **Não executado** | Escopo da Entrega C (próxima etapa após A/B) |

### Evidências por critério da Entrega A (clientes virtuais em contêineres/redes independentes)

| Critério | Evidência observada |
|---|---|
| Base sem dados/usuários de demonstração | Após `ops/install.sh`: `organizations = 0`, usuários no realm `vapt = 0`; `preflight.sh` recusou `.env.example` (21 problemas), origem `localhost` e senha `dev-only`; `init` do PostgreSQL recusou `dev-only` |
| Isolamento de WAN no servidor e nos clientes | Todos os 4 serviços (`postgres`, `keycloak`, `app`, `caddy`) somente em redes Docker `internal=true`; `fetch('https://1.1.1.1')` falhou no contêiner `app`; `ip route` sem rota `default` e `curl https://1.1.1.1/` falhou em `untrusted-tls`, `client-a`, `client-b` e `after-restart` |
| DNS local na LAN e isolamento de rede | `estoque.loja-ensaio.internal` e `login.loja-ensaio.internal` resolveram para o IP LAN do Caddy (`172.19.0.2`, nunca `127.0.0.1`); clientes não resolveram `postgres` nem `keycloak`; `/admin/` respondeu HTTP `404` pela LAN; banco acessado apenas como `vv_runtime` |
| Confiança TLS efetiva sem exceção de certificado | Controle negativo (`TRUST_CA=0`, `ignoreHTTPSErrors: false`): `curl` e Chromium recusaram o certificado (`ERR_CERT_AUTHORITY_INVALID`). Clientes confiáveis (`TRUST_CA=1`, CA instalada no SO + NSS DB do Chromium, `ignoreHTTPSErrors: false`): HSTS presente, `__Host-vv_session` (`Secure`, `HttpOnly`, `SameSite=Lax`), zero tokens em storage |
| Fluxo entre dois clientes independentes na LAN | `client-a` (`172.19.0.3`, desktop 1440 px, `gestor.ensaio`): login HTTPS, cadastro saldo 0, entrada `+12 un`, replay do mesmo `eventId` (`replayed: true` sem duplicar + divergente `409`), resposta perdida reconciliada (`+5 un` → `15 un`). `client-b` (`172.19.0.4`, móvel 390 px sem overflow, `operador.ensaio`): consultou `15 un`, autor e `eventId`s exatos, confirmou RBAC (`403` ao criar produto) e CSRF (`403`), registrou `-1 un` → `14 un` e fez logout no celular |
| Conflito de versão explícito | `client-a` submeteu `-4 un` com versão antiga (`15 un`) após `client-b` gravar `-1 un`: UI bloqueou alteração silenciosa, exibiu alerta `"O saldo deste produto mudou... Saldo atual: 14 un"`, e após revisão gravou `14 → 10 un` |
| Persistência após reinício mantendo volumes | `docker compose restart postgres keycloak app caddy` voltou saudável em `46 s` sem WAN (`VV_PULL_POLICY=never`). Sessão limpa pós-reinício (`after-restart`, `172.19.0.3`) confirmou saldo `10 un`, exatamente `5` registros de histórico, `eventId`s idênticos e ambos os autores (`Gestor Ensaio` e `Operador Ensaio`) |
| Logs sem segredos | `842` linhas de log dos 4 serviços inspecionadas: zero senhas, zero `OIDC_CLIENT_SECRET`, zero `code=` de OIDC |

## 4. Separação explícita de alcance e próximos passos

- **O que esta entrega comprova:** autonomia completa de estoque em intranet sem WAN usando **clientes virtuais em contêineres Docker independentes com Chromium real**.
- **O que continua pendente em campo (Entrega D):** validação física em PC Windows (Chrome/Edge), Android (Chrome) e iPhone/iPad (Safari), instalação real da CA raiz ou certificado DNS-01 nesses aparelhos, DNS/DHCP/Wi-Fi da loja, nobreak e medição de desempenho no hardware escolhido.
- **Limites comerciais mantidos:** o aceite do fluxo de estoque **não** aprova vendas/PDV, pagamentos, emissão fiscal (NFC-e), compras/fornecedores nem certificação LGPD.
- **Primeiro item da Entrega B em aberto:** **retomada durável de movimentação incerta após fechar a aba, recarregar ou expirar a sessão** (hoje o `eventId` em `apps/web/forms.tsx` nasce em `useState` e se perde ao desmontar o componente), seguido pela **atualização automática da segunda tela aberta** (revalidação ao retomar foco / atualização periódica leve sem perder filtros ou digitação).
