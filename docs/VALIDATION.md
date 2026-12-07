# Registro de validação

## Intranet — Entrega C (backup cifrado offline, fila pendente e recuperação limpa) — 2026-12-06

Base: `main` em `9734e6338c9df935461ce19afe36c17a945f9d6d` (PR #15 integrado; CI pós-merge `47723490712` aprovado nos 3 jobs), branch `intranet/entrega-c-backup-recuperacao`. Executado de fato em Linux (Node.js 22.23.5, Docker 29.10.0, Compose v5.8.0, `age 1.1.1`):

- `npm run lint` e testes unitários focados (`tests/intranet-profile.test.ts` + `tests/intranet-backup.test.ts`): **5/5 aprovados** (fila durável, redação de segredos, retenção protegendo pendentes e última cópia local íntegra, `preflight.sh` rejeitando chave privada `age` no servidor, `backup-status.sh --json` e integridade do perfil de nuvem).
- Ensaio completo de backup offline e recuperação limpa (`VV_OFFLINE_ONLY=1 bash deploy/intranet/test/drill-recovery.sh`, também adicionado ao job paralelo `intranet-recovery` em `.github/workflows/checks.yml`): **passou em 347 s** (sem WAN nos serviços/clientes da loja, TLS estrito sem `ignoreHTTPSErrors`):
  - Backup cifrado sem internet (`ops/backup.sh` em rede `internal: true`): concluído em **7 s**, 3 arquivos `.age` sem texto claro, `SHA256SUMS` íntegro, 0 arquivos no destino externo e 1 envio pendente na fila.
  - Reinício completo do servidor (`dc stop && dc up -d` em 41 s): fila preservada; tentativa offline de `backup-sync.sh` devolveu saída `2` mantendo a pendência.
  - Retomada e verificação externa (`ops/backup-sync.sh`): concluída em **5 s** (`rclone check --one-way`, 4 arquivos no destino, fila zerada, idempotência confirmada).
  - Perda total (`down -v` + remoção de backups locais) e recuperação em instalação limpa (`ops/restore.sh --with-proxy`): chave errada recusada; todos os invariantes SQL/Keycloak conferidos; 3/3 sessões anteriores invalidadas (`3 → 0`); login HTTPS com 3 contas recuperadas (`operador.rec`, `consulta.rec`, `gestor.rec`) comprovando permissões, saldo (`14 un` recuperado + `+2 un` pós-recuperação = `16 un`) e histórico.
  - **RTO medido:** 1 s download + 85 s restauração limpa = **86 s** serviços prontos / **100 s** até a primeira nova movimentação confirmada (exclui hardware, carga de imagens e DNS). **RPO medido:** 3/3 movimentações pré-backup recuperadas; **2 movimentações** gravadas após a última cópia disponível (`+4 un`, `-1 un`, saldo líquido `+3 un`, janela de 72 s) perdidas na falha total. 389 linhas de log sem segredos. Detalhes em [docs/INTRANET-ENTREGA-C.md](INTRANET-ENTREGA-C.md).
- **Não executado / pendente:** validação física em equipamentos reais da loja (Entrega D), cofre/S3 real com Object Lock e ativação real das units `systemd`. O aceite de estoque não aprova vendas/PDV, pagamentos, emissão fiscal ou conformidade LGPD.

## Intranet — Entrega B, complemento (revalidação pendente durante carga ou paginação) — 2026-12-06

Base: `main` em `c719ceb45ac4781075b4ce6db78d10b71fda81f0` (PR #14 integrado; CI pós-merge `47719867284` aprovado nos 3 jobs), branch `intranet/entrega-b-fila-revalidacao`. Executado de fato em Linux (Node.js 22.23.5, Docker 29.10.0, Compose v5.8.0):

- `npm audit --json` (**0 vulnerabilidades**), `npm run lint`, `npm run build` e `npm run build:server`: **passou**.
- `npm run db:migrate` e `node --import tsx --test --test-concurrency=1 tests/*.test.ts` com PostgreSQL 17 descartável: **63 aprovados**, 0 falhas, 0 ignorados (inclui teste unitário de `canRunSilentRefresh` em `tests/live-sync.test.ts` provando retenção durante `loading`/`loadingMore` e execução imediata ao concluir).
- `scripts/compat-previous.sh 93d11243e61df55880f0159d39d554e5f1219481`: **40/40 aprovados** (sem migração de schema).
- `npm run test:browser` (Chrome local): **32/32 aprovados**.
- Regressão dev `localhost` (`VV_COMPOSE_CLEAN=1 bash scripts/compose-validate.sh` + `npm run test:e2e-real`): **passou** (`16 + 1` pós-reinício), incluindo `8c` com duas sessões independentes e **1 única movimentação** (`+9 un`) enquanto a segunda sessão pagina (`Carregar mais produtos`): página 2 atualizou automaticamente para `9 un` sem F5 e sem outro lançamento (`8b` também aprovado em **1829 ms**, meta ≤ 5000 ms, além de `10c`/`10d`).
- Compatibilidade do proxy de nuvem (`deploy/cloud/caddy/Caddyfile` validado no `caddy:2.11`) e ensaio autônomo de intranet sem WAN (`VV_OFFLINE_ONLY=1 bash deploy/intranet/test/drill.sh`): **passou em 250 s** com dois clientes virtuais independentes (`client-a` desktop 1440 px e `client-b` móvel 390 px, TLS estrito, redes `internal: true`): `client-b` carregando página 2 durante **1 única movimentação** (`+7 un`) exibiu `7 un` sem F5, sem outro lançamento e com zero overflow em 390 px; atualização automática `15 un → 21 un` em **2057 ms** (meta ≤ 5000 ms); reinício em 46 s preservando saldo e histórico únicos; 1369 linhas de log sem segredos.
- **Não executado / pendente:** backup/restauração offline da intranet (Entrega C); validação física em dispositivos reais (PC Windows, Android, iPhone/Safari) e rede/DNS/Wi-Fi da loja (Entrega D). O aceite de estoque não aprova vendas/PDV, pagamentos, emissão fiscal ou conformidade LGPD.

## Intranet — Entrega B, item 2 (atualização automática entre telas abertas) — 2026-12-06

Base: `main` em `3d42e1e7abf3c7a47a2e5b49016ed1a868908979` (PR #13 integrado; CI pós-merge `47603173245` aprovado nos 3 jobs), branch `intranet/entrega-b-atualizacao`. Executado de fato em Linux (Node.js 22.23.5, Docker 29.10.0, Compose v5.8.0):

- `npm audit --json` (**0 vulnerabilidades**), `npm run lint`, `npm run build` (424,93 kB / 128,96 kB gzip) e `npm run build:server`: **passou**.
- `npm run db:migrate` e `node --import tsx --test --test-concurrency=1 tests/*.test.ts` com PostgreSQL 17 descartável: **62 aprovados**, 0 falhas, 0 ignorados (inclui 4 novos testes de unidade em `tests/live-sync.test.ts`, 1 novo teste de guarda `organizationId`/`unitId` em `tests/web-data.test.ts` e 1 novo teste de integração real de `GET /freshness` em `tests/api.integration.test.ts`, além das regressões de `tests/pending-movement.test.ts` e `tests/intranet-profile.test.ts`).
- `scripts/compat-previous.sh 93d11243e61df55880f0159d39d554e5f1219481`: **40/40 aprovados** (sem migração de schema).
- `npm run test:browser` (Chrome local): **32/32 aprovados**.
- Regressão dev `localhost` (`VV_COMPOSE_CLEAN=1 bash scripts/compose-validate.sh` + `npm run test:e2e-real`): **passou** (`15 + 1` pós-reinício), comprovando atualização automática sem F5 em segunda sessão aberta (**1355 ms**, meta ≤ 5000 ms) preservando busca, filtro, foco e formulário aberto durante conflito (`8` e `8b`), reconexão após queda sem limpar a tabela, descarte de `freshness` atrasado na troca de empresa (`9`) e todas as regressões de retomada durável (`10c` e `10d`).
- Compatibilidade do proxy de nuvem (`deploy/cloud/caddy/Caddyfile` validado no `caddy:2.11`) e ensaio autônomo de intranet sem WAN (`VV_OFFLINE_ONLY=1 bash deploy/intranet/test/drill.sh`): **passou em 264 s** com dois clientes virtuais independentes (`client-a` desktop 1440 px e `client-b` móvel 390 px, TLS estrito sem `ignoreHTTPSErrors`, redes `internal: true`): segunda tela aberta exibiu o novo saldo (`15 un → 21 un`) sem F5 em **1641 ms** (meta ≤ 5000 ms) preservando busca, filtro `Suficiente`, foco e zero overflow horizontal; reconexão após queda validada; formulário aberto preservado durante conflito; regressões da Entrega B item 1 validadas; reinício completo em 46 s preservando 23 un e 8 movimentações únicas; 1141 linhas de log sem segredos. Detalhes em [docs/INTRANET-ENTREGA-B.md](INTRANET-ENTREGA-B.md).
- **Não executado / pendente:** backup/restauração offline da intranet (Entrega C); validação física em dispositivos reais (PC Windows, Android, iPhone/Safari) e rede/DNS/Wi-Fi da loja (Entrega D). O aceite de estoque não aprova vendas/PDV, pagamentos, emissão fiscal ou conformidade LGPD.

## Intranet — Entrega B, item 1 (retomada de movimentação incerta) — 2026-12-06

Base: `main` em `a222b32dd3ac48910c2126a2667bfaa6ba18ea80` (PR #12 integrado; CI pós-merge `47599614781` aprovado nos 3 jobs), branch `intranet/entrega-b-retomada`. Executado de fato em Linux (Node.js 22.23.5, Docker 29.10.0, Compose v5.8.0):

- `npm audit --json` (**0 vulnerabilidades**), `npm run lint`, `npm run build` (419,23 kB / 127,37 kB gzip) e `npm run build:server`: **passou**.
- `npm run db:migrate` e `node --import tsx --test --test-concurrency=1 tests/*.test.ts` com PostgreSQL 17 descartável: **56 aprovados**, 0 falhas, 0 ignorados (inclui 3 testes de unidade novos em `tests/pending-movement.test.ts` cobrindo chave opaca SHA-256, isolamento por usuário/empresa/unidade/origem, expiração de 24 h e ausência de tokens, além de `tests/intranet-profile.test.ts`).
- `scripts/compat-previous.sh 93d11243e61df55880f0159d39d554e5f1219481`: **40/40 aprovados** (sem migração de schema).
- `npm run test:browser` (Chrome local): **32/32 aprovados**.
- Regressão dev `localhost` (`VV_COMPOSE_CLEAN=1 bash scripts/compose-validate.sh` + `npm run test:e2e-real`): **passou** (`14 + 1` pós-reinício), provando recuperação de entrada gravada com resposta perdida após fechar e reabrir a aba (`10c`, incluindo verificação de zero overflow horizontal em 390 px), manutenção como pendente de conferência em `404`, isolamento por empresa e em computador compartilhado (`bruno` não vê a pendência de `ana`), retomada após novo login e reenvio duplo idempotente sem duplicar saldo (`10d`).
- Compatibilidade do proxy de nuvem (`deploy/cloud/caddy/Caddyfile` validado no `caddy:2.11`) e ensaio autônomo de intranet sem WAN (`VV_OFFLINE_ONLY=1 bash deploy/intranet/test/drill.sh`): **passou em 263 s** com os mesmos cenários da Entrega B sobre HTTPS estrito sem WAN (reabertura de aba recuperando comprovante, 404 pendente, isolamento entre `gestor.ensaio` e `operador.ensaio` no mesmo navegador, reenvio duplo com mesmo `eventId` sem duplicar saldo, reinício em 45 s preservando 17 un e 7 movimentações únicas, e 942 linhas de log sem segredos). Detalhes em [docs/INTRANET-ENTREGA-B.md](INTRANET-ENTREGA-B.md).
- **Não executado / pendente:** segundo item da Entrega B (atualização automática de segunda tela aberta); backup/restauração offline da intranet (Entrega C); validação física em dispositivos reais (PC Windows, Android, iPhone/Safari) e rede/DNS/Wi-Fi da loja (Entrega D). O aceite de estoque não aprova vendas/PDV, pagamentos, emissão fiscal ou conformidade LGPD.

## Intranet — Entrega A (operação autônoma sem WAN) — 2026-12-05

Base: `main` em `c06ad024f8a4e2366c0be9d80c1318bda9b40a5e` (PR #11 integrado), branch local `intranet/entrega-a`. Executado de fato em Linux (Node.js 22.23.5, Docker 29.10.0, Compose v5.8.0):

- `npm ci`, `npm audit --json` (**0 vulnerabilidades** após correção compatível de `minimatch` `11.0.10`, `glob` `14.0.7` e `cross-spawn` `7.1.2`, resolvendo a execução `47590793749`), `npm run lint`, `npm run build` (405,77 kB / 123,13 kB gzip) e `npm run build:server`: **passou**.
- `npm run db:migrate` e `node --import tsx --test --test-concurrency=1 tests/*.test.ts` com PostgreSQL 17 descartável (`TEST_ADMIN_DATABASE_URL`): **53 aprovados**, 0 falhas, 0 ignorados (inclui `tests/intranet-profile.test.ts` validando intranet e preservação do perfil de nuvem).
- `scripts/compat-previous.sh 93d11243e61df55880f0159d39d554e5f1219481`: **40/40 aprovados**.
- `npm run test:browser` (Chrome local): **32/32 aprovados**.
- Regressão dev `localhost` (`VV_COMPOSE_CLEAN=1 bash scripts/compose-validate.sh` + `npm run test:e2e-real`): **passou** (12 + 1 pós-reinício).
- Empacotamento e carga offline (`ops/package-images.sh`, pacote 502 MB com SHA-256): **passou**.
- Ensaio autônomo de intranet sem WAN (`VV_OFFLINE_ONLY=1 bash deploy/intranet/test/drill.sh`, também adicionado ao job `intranet-offline` em `.github/workflows/checks.yml`): **passou em 230 s** em redes Docker `internal: true`, `VV_PULL_POLICY=never`, controle negativo TLS sem CA, dois clientes virtuais independentes (`client-a` desktop 1440 px e `client-b` móvel 390 px, ambos sem `ignoreHTTPSErrors`), conflito de versão, idempotência/reconciliação, logout móvel corrigido, reinício preservando volumes (46 s) e logs sem segredos (842 linhas). Evidências em [docs/INTRANET-ENTREGA-A.md](INTRANET-ENTREGA-A.md) e [docs/review/intranet-a/](review/intranet-a/).
- **Não executado:** validação física em dispositivos reais (PC Windows, Android, iPhone/Safari) e rede/DNS/Wi-Fi da loja (sem acesso físico a esses aparelhos nesta VM); backup/restauração offline da intranet (Entrega C). O aceite de estoque não aprova vendas, pagamentos ou emissão fiscal.

## Ciclo 02, revisão do lote 3 — 2026-11-09

Executado de fato: ensaio completo `deploy/cloud/test/drill.sh` na imagem reconstruída de `d567c87`, com todos os segredos contendo `/@:%$` (aprovado em 610 s): backup em manutenção; backup online sob carga real (movimentações pela API, usuários e empresas sendo criados) restaurado em projeto separado com invariantes iguais; reprodução da falsa reprovação do método anterior; oito cenários de atualização (normal, imagem que não inicia, inacessível pelo domínio, Keycloak fora antes e durante, migration compatível com a versão anterior iniciando sobre o schema novo, migration incompatível recusada sem plano e com a versão anterior recusando iniciar); perda total, restauração e recuperação. `npm test` com PostgreSQL: 50 aprovados. `scripts/compat-previous.sh 93d1124`: aprovado (e reprovado, como esperado, com migration incompatível). **Não executado:** provedor real, Object Lock real, teste de carga. Detalhes em [PRODUCT-CYCLE-02.md](PRODUCT-CYCLE-02.md#revisão-do-lote-3--achados-de-joão-e-correções).

## Ciclo 02, lote 3 (hospedagem em nuvem) — 2026-11-09

Executado de fato: build da imagem de produção (`deploy/cloud/Dockerfile`) e ensaio isolado `deploy/cloud/test/drill.sh` com essa imagem reconstruída do zero. O ensaio cobriu:

- recusas de modelo e de senha de desenvolvimento;
- instalação limpa com proxy TLS (CA de teste);
- login OIDC real no navegador;
- cadastro e entrada;
- exposição de rede;
- reinício do banco, da API e de todos os contêineres;
- backup cifrado enviado a um S3 falso;
- atualização com reversão automática;
- perda total do servidor;
- ensaio de restauração em projeto separado, recuperação com novo login e exportação da empresa;
- logs sem segredos.

Também passaram: `npm test` com PostgreSQL (40 aprovados, incluindo a exportação), lint e build. **Não executado** (depende de contratação): ACME/DNS reais, provedor real, teste de carga, e-mail e monitores reais. Detalhes em [PRODUCT-CYCLE-02.md](PRODUCT-CYCLE-02.md#lote-3--preparação-para-hospedagem-em-nuvem).

## Ciclo 02, lote 2 — 2026-11-09

Executado de fato: build da imagem Docker, `scripts/compose-validate.sh` do zero (readiness, migração, seed, provisionamento, emissor e redirects OIDC, papéis do banco, queda do banco sem derrubar a API, falha explícita sem configuração e com papel privilegiado), `test:e2e-real` contra o Compose (12 aprovados + 1 após reinício), `npm test` com PostgreSQL (39 aprovados), sem banco (22 aprovados, 1 ignorado), lint, build e Playwright da demo (32 aprovados). O CI ganhou o job `e2e-real`. Detalhes, correções e o que segue não executado em [PRODUCT-CYCLE-02.md](PRODUCT-CYCLE-02.md#lote-2--validação-reproduzível).

## Ciclo 02, lote 1 — 2026-11-09

Executado de fato em container Linux (Node 22.23.4, npm 10.9.9, Docker com PostgreSQL 17 e Keycloak 26.4): `npm ci`, `npm audit` (0 vulnerabilidades), lint, build, migração, `npm test` com PostgreSQL real e papel restrito (36 aprovados), sem banco (21 aprovados, 1 ignorado), Playwright da demonstração (32 aprovados) e fluxo real com Keycloak (11 aprovados + 1 após reinício dos serviços). **Não executados**: build da imagem Docker da aplicação, fluxo real no CI, leitores de tela, Safari/Firefox, zoom real do navegador. Detalhes em [PRODUCT-CYCLE-02.md](PRODUCT-CYCLE-02.md#resultados).

## Ciclo 01 — 2026-11-09

Checks executados de fato em container Linux (Node 22.23.4, npm 10.9.9): `npm ci`, `npm audit` (0 vulnerabilidades), lint, build, `npm test` (14 aprovados, 1 ignorado por falta de PostgreSQL) e Playwright (32 aprovados, desktop e mobile). Comandos, cobertura e limitações em [UX-CYCLE-01.md](UX-CYCLE-01.md#5-verificação-executada-09112026-container-linux-node-22234-npm-1099).

## Registro original — 2026-11-06

## Ambiente desta entrega

Leitura e escrita via conector GitHub. Tentativa de execução local `pwd && ls -la` retornou: **No usable execution environment is available**. Portanto npm, navegador local e PostgreSQL não puderam ser executados nesta sessão até este registro.

## Verificações

| Verificação | Estado |
|---|---|
| Árvore completa do repositório e licença | Recuperadas pelo GitHub |
| Evidências estáticas de autenticação, importação, mensagens e duplicação | Registradas em AUDIT.md |
| Branch separada | Branch de reconstrução, integrada à main pelo PR #7 |
| Build: npm run build | Escrito; resultado ainda não obtido |
| Lint: npm run lint | Escrito; resultado ainda não obtido |
| Testes: npm test | Escritos; resultado ainda não obtido |
| Migração: npm run db:migrate | Escrita; resultado ainda não obtido |
| Testes de RLS, concorrência, replay e rollback | Escritos para PostgreSQL descartável |
| Browser, mobile, teclado, foco, leitor de tela | Não executados |
| Preview | Não disponibilizado nesta sessão |
| Deploy de produção / merge main | Não realizados |

Workflow em .github/workflows/checks.yml (renomeado no ciclo 01) propõe os checks em runner GitHub hospedado. Uma execução só pode ser considerada aprovada após consulta do resultado. Integração PostgreSQL é pulada localmente sem TEST_ADMIN_DATABASE_URL.

## Aceite manual a executar

1. Abrir site em 1440, 1024, 390 e 360 px; verificar overflow, foco e legibilidade.
2. Entrar na demo, alternar as três empresas; confirmar nomes, tema, catálogo e saldos.
3. Buscar por código e nome; testar filtro sem resultados.
4. Criar produto com SKU novo e tentar repetido; registrar entrada e saída acima do saldo.
5. Personalizar cada empresa, salvar, recarregar; testar storage indisponível.
6. Logo válido, inválido, grande e removido; modo escuro nas três paletas.
7. Criar empresa vazia; testar estado vazio e bloqueio de movimento sem produto.
8. Confirmar que compras/cotações/equipe não afirmam concluir operação.
9. Validar OIDC real, issuer/audience errados, expiração, papel e tenant.
10. Só então avançar para integração comercial e PWA.

A/B têm implementação escrita, mas seus critérios completos não foram demonstrados. C é fundação parcial. D/E não executadas.
