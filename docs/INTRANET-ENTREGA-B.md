# Relatório técnico — Intranet Entrega B (item 1: retomada de movimentação incerta)

**Data:** 2026-12-06  
**SHA de origem (`main` pós-PR #12):** `a222b32dd3ac48910c2126a2667bfaa6ba18ea80` (CI pós-merge aprovado na execução `47599614781`)  
**Branch de entrega:** `intranet/entrega-b-retomada`

## 1. Problema resolvido

No ciclo 02, `MovementForm` criava o `eventId` apenas em memória (`useState`), mostrava só 8 caracteres e perdia a referência se o operador fechasse a aba, recarregasse a página ou precisasse autenticar novamente. Além disso, um `404` momentâneo na consulta permitia descartar e gerar um novo UUID em um clique enquanto a requisição original ainda podia estar em trânsito.

## 2. Solução implementada (sem migração de schema e preservando intranet e nuvem)

1. **Referência durável gravada antes do envio (`apps/web/data/pendingMovement.ts`):**
   - `MovementForm` grava o registro mínimo da tentativa (`payload` completo de `MovementCreate` — `eventId`, `productId`, `expectedVersion`, `kind`, `quantity`, `reason` — mais nome/SKU/unidade de medida para exibição) de forma síncrona antes de disparar `POST /api/orgs/:orgId/units/:unitId/movements`.
   - A chave em `localStorage` é opaca: `vv.pending_move.v1.<sha256(origin, issuer, subject, organizationId, unitId)>`, calculada de forma síncrona (FIPS 180-4) sem expor identificadores brutos no nome da chave.
   - Nenhum catálogo, saldo, cookie ou token OIDC é salvo. A pendência expira em 24 h (`purgeExpired()` na abertura) e é apagada imediatamente em confirmação `200` ou recusa definitiva (`409`, `400`, `403`, `404` de produto).
   - Em `/demo`, `pendingScope` não é passado: a demonstração permanece isolada.
2. **Retomada automática e comprovante (`apps/web/PendingRecovery.tsx`, `apps/web/Workspace.tsx`, `apps/web/RealApp.tsx`):**
   - Ao reabrir a aba, recarregar, voltar à empresa/unidade ou entrar novamente com a mesma conta, `Workspace` exibe **Conferir movimentação** e consulta automaticamente `GET /api/orgs/:orgId/movements/:eventId`.
   - **Já gravada (`200`):** limpa a pendência local, recarrega saldos/histórico e exibe o **Comprovante de movimentação** (operação, `Saldo antes → depois`, motivo, horário do servidor, autor e `eventId` completo) com atalho para **Ver histórico**.
   - **Ainda não aparece (`404`):** mantém o estado como **Pendente de conferência** (explicando que a operação pode estar em trânsito ou não ter chegado ao servidor), bloqueia a abertura de uma segunda movimentação na mesma unidade enquanto não resolvida, e oferece **Conferir movimentação** (nova consulta) e **Reenviar o mesmo registro** (envia exatamente o mesmo `eventId` e `payload` original, usando a idempotência transacional do servidor). O descarte manual exige confirmação explícita em dois passos.
   - **Isolamento em computador compartilhado:** outra conta que entra no mesmo navegador (ou troca de empresa/unidade) calcula outra chave SHA-256 e nunca vê a pendência de outra pessoa, empresa ou unidade.
   - **Exibição do UUID completo:** tanto o diálogo de resultado desconhecido (`apps/web/forms.tsx`) quanto **Conferir movimentação** exibem o `eventId` completo com quebra segura de linha em telas estreitas.

## 3. Arquivos alterados

- `apps/web/data/pendingMovement.ts` — armazenamento mínimo durável com escopo SHA-256 opaco, validação Zod e TTL de 24 h.
- `apps/web/PendingRecovery.tsx` — painel **Conferir movimentação** (consulta, comprovante, pendente de conferência, reenvio idempotente, recusa definitiva e descarte em dois passos).
- `apps/web/forms.tsx` — gravação síncrona antes do envio, UUID completo e manutenção de `404` como pendente de conferência.
- `apps/web/Workspace.tsx` e `apps/web/RealApp.tsx` — escopo por `(origin, issuer, subject, orgId, unitId)`, consulta automática ao montar/reabrir, guarda contra pendência concorrente e retomada ao fechar o diálogo com resultado incerto.
- `apps/web/styles.css` — estilos claros/escuros e responsivos (inclusive 390 px sem rolagem horizontal) para `.pending-recovery`.
- `tests/pending-movement.test.ts` — 3 testes de unidade (SHA-256/chave opaca, isolamento por usuário/empresa/unidade/origem e ausência de tokens, TTL/expiração/storage indisponível).
- `tests/e2e-real/helpers.ts`, `tests/e2e-real/real-flow.spec.ts`, `tests/e2e-real/after-restart.spec.ts`, `tests/e2e-real/intranet-lan.spec.ts` — provas ponta a ponta em desenvolvimento (`localhost`) e intranet sem WAN (`https://estoque.loja-ensaio.internal`).
- `docs/ARCHITECTURE.md`, `docs/VALIDATION.md`, `README.md`, `docs/INTRANET-ENTREGA-B.md`.

## 4. Verificações executadas localmente (VM Linux, Node 22.23.5, Docker 29.10.0)

| Verificação | Comando | Resultado |
|---|---|---|
| Auditoria | `npm audit --json` | **0 vulnerabilidades** |
| Lint e builds | `npm run lint && npm run build && npm run build:server` | **Passou** (bundle principal 419,23 kB / 127,37 kB gzip) |
| Unidade + integração PostgreSQL 17 | `npm run db:migrate && node --import tsx --test --test-concurrency=1 tests/*.test.ts` | **56 aprovados**, 0 falhas, 0 ignorados |
| Compatibilidade da versão anterior | `bash scripts/compat-previous.sh 93d11243e61df55880f0159d39d554e5f1219481` | **40/40 aprovados** |
| Demo e regressões visuais | `PLAYWRIGHT_CHROMIUM_PATH=/usr/bin/google-chrome npm run test:browser` | **32/32 aprovados** |
| Fluxo real dev (`localhost`) | `VV_COMPOSE_CLEAN=1 bash scripts/compose-validate.sh` + `npm run test:e2e-real` | **14/14 + 1/1 pós-reinício aprovados** (`10c` aba fechada/comprovante + 390 px sem overflow; `10d` 404 pendente, isolamento por empresa e computador compartilhado `ana`→`bruno`→`ana`, reenvio duplo sem duplicar saldo) |
| Proxy de nuvem (`deploy/cloud`) | `caddy validate` em `deploy/cloud/caddy/Caddyfile` | **Passou** (`Valid configuration`) |
| Ensaio intranet sem WAN | `VV_OFFLINE_ONLY=1 bash deploy/intranet/test/drill.sh` | **Passou em 263 s** (TLS estrito sem `ignoreHTTPSErrors`, redes `internal: true`, 2 clientes virtuais, retomada após fechar aba, isolamento `gestor.ensaio`→`operador.ensaio`→`gestor.ensaio` no mesmo navegador, reenvio duplo com mesmo `eventId` sem duplicar saldo, reinício em 45 s mantendo 17 un e 7 movimentações únicas, 942 linhas de log sem segredos) |

## 5. Pendências após o item 1

- Item 2 da Entrega B (implementado abaixo).
- Entrega C, Entrega D e limites de escopo consolidados na seção 10.

---

# Parte II — Intranet Entrega B (item 2: atualização automática entre telas abertas)

**Data:** 2026-12-06  
**SHA de origem (`main` pós-PR #13):** `3d42e1e7abf3c7a47a2e5b49016ed1a868908979` (CI pós-merge aprovado na execução `47603173245`)  
**Branch de entrega:** `intranet/entrega-b-atualizacao`

## 6. Problema resolvido

Após confirmar uma movimentação em um terminal, outro terminal que já estava com a tela de estoque aberta precisava recarregar manualmente ou trocar de página/filtro para ver o novo saldo.

## 7. Solução implementada (consultas leves, preservação de estado e sem migração de banco)

1. **Endpoint leve de revisão por unidade (`GET /api/orgs/:orgId/units/:unitId/freshness`):**
   - Contrato `UnitFreshnessSchema` em `packages/domain/contracts.ts`, consulta SQL única em `apps/api/operations.ts` (`unitFreshness`, com `stock.read`, `requireUnit` e RLS `FORCE`) e rota em `apps/api/app.ts` com limite ajustado para múltiplos terminais na LAN.
   - Resume o último evento da unidade (`inventory_events_unit_time`), a soma de versões de `stock_levels` e o estado de `products` numa string determinística `revision` (~130 bytes JSON), evitando recarregar listas enquanto nada mudou.
2. **Controlador de sincronização (`apps/web/data/liveSync.ts` + `useUnitSync` em `apps/web/data/hooks.ts`):**
   - Consulta `GET /freshness` a cada **2 s** apenas enquanto `document.visibilityState === 'visible'` e pausa quando a aba fica oculta.
   - Revalida imediatamente ao voltar para a aba (`visibilitychange` / `focus`) e ao recuperar conexão (`online` ou recuperação após erro transitório), exibindo faixa discreta de reconexão (`.sync-banner`) durante queda de rede sem apagar a tabela em tela.
   - Em `/demo`, nenhuma consulta periódica é iniciada.
3. **Revalidação silenciosa não destrutiva (`usePaged` em `apps/web/data/hooks.ts`, `apps/web/Workspace.tsx`):**
   - Quando a revisão muda ou a conexão volta, `usePaged` recarrega silenciosamente as páginas já abertas sem marcar `loading`, preservando busca, filtros, foco, posição, páginas carregadas e formulários abertos (`MovementForm`, `ProductForm` e rascunho de `SettingsEditor`).
   - `ApiGateway.guard` agora verifica tanto `organizationId` quanto `unitId` em todas as respostas por unidade (`listStock`, `listMovements`, `move`, `unitFreshness`) além do `AbortController` descartado na troca de empresa/unidade ou saída.

## 8. Arquivos alterados no item 2

- `packages/domain/contracts.ts` — `UnitFreshnessSchema` e tipo `UnitFreshness`.
- `apps/api/operations.ts` e `apps/api/app.ts` — `Operations.unitFreshness()` e rota `GET /api/orgs/:orgId/units/:unitId/freshness`.
- `apps/web/data/gateway.ts`, `apps/web/data/apiGateway.ts` — `unitFreshness()` e validação explícita de `organizationId` e `unitId` em `guard()`.
- `apps/web/data/liveSync.ts` e `apps/web/data/hooks.ts` — `LiveSyncController`, `useUnitSync` e `silentRefresh` não destrutivo em `usePaged`.
- `apps/web/Workspace.tsx` e `apps/web/styles.css` — integração de `useUnitSync`, faixa discreta `.sync-banner` e chaves por `organizationId|unitId`.
- `tests/live-sync.test.ts`, `tests/web-data.test.ts`, `tests/api.integration.test.ts` — 6 novos testes (4 de unidade para `LiveSyncController`, 1 de guarda `orgId`/`unitId`, 1 de integração real com PostgreSQL 17).
- `tests/e2e-real/real-flow.spec.ts`, `tests/e2e-real/intranet-lan.spec.ts`, `deploy/intranet/test/drill.sh` — prova ponta a ponta entre duas sessões/contêineres independentes com medição do tempo sem F5 (meta ≤ 5 s), reconexão e preservação de busca/filtro/foco/formulários.

## 9. Verificações executadas localmente (VM Linux, Node 22.23.5, Docker 29.10.0)

| Verificação | Comando | Resultado |
|---|---|---|
| Auditoria | `npm audit --json` | **0 vulnerabilidades** |
| Lint e builds | `npm run lint && npm run build && npm run build:server` | **Passou** (bundle principal 424,93 kB / 128,96 kB gzip) |
| Unidade + integração PostgreSQL 17 | `npm run db:migrate && node --import tsx --test --test-concurrency=1 tests/*.test.ts` | **62 aprovados**, 0 falhas, 0 ignorados |
| Compatibilidade da versão anterior | `bash scripts/compat-previous.sh 93d11243e61df55880f0159d39d554e5f1219481` | **40/40 aprovados** |
| Demo e regressões visuais | `PLAYWRIGHT_CHROMIUM_PATH=/usr/bin/google-chrome npm run test:browser` | **32/32 aprovados** |
| Fluxo real dev (`localhost`) | `VV_COMPOSE_CLEAN=1 bash scripts/compose-validate.sh` + `npm run test:e2e-real` | **15/15 + 1/1 pós-reinício aprovados** (`8b`: atualização sem F5 em **1355 ms**, meta ≤ 5000 ms; busca/filtro/foco/formulário preservados; reconexão; regressões `10c`/`10d`) |
| Proxy de nuvem (`deploy/cloud`) | `caddy validate` em `deploy/cloud/caddy/Caddyfile` | **Passou** (`Valid configuration`) |
| Ensaio intranet sem WAN | `VV_OFFLINE_ONLY=1 bash deploy/intranet/test/drill.sh` | **Passou em 264 s** (segunda tela móvel 390 px aberta antes da movimentação exibiu `15 un → 21 un` sem F5 em **1641 ms**, meta ≤ 5000 ms, preservando busca, filtro `Suficiente` e foco; reconexão validada; formulário aberto preservado; regressões do item 1 validadas; reinício em 46 s mantendo 23 un e 8 movimentações únicas; 1141 linhas de log sem segredos) |

## 10. Pendências registradas com honestidade

- **Entrega C:** backup cifrado com fila de envio externo pendente e ensaio de restauração local da intranet.
- **Homologação física (Entrega D):** validação em equipamentos reais da loja (PC Windows, Android, iPhone/Safari), rede/DNS/Wi-Fi locais e leitura por código de barras.
- **Limite de escopo:** a aprovação do fluxo de estoque não aprova vendas/PDV, pagamentos, emissão fiscal ou conformidade LGPD.
