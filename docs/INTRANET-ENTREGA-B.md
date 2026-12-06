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

## 5. Pendências registradas com honestidade

- **Entrega B (item 2):** atualização automática de uma segunda tela aberta sem recarregar manualmente (próxima etapa).
- **Entrega C:** backup cifrado com fila de envio externo pendente e ensaio de restauração local da intranet.
- **Homologação física (Entrega D):** validação em equipamentos reais da loja (PC Windows, Android, iPhone/Safari), rede/DNS/Wi-Fi locais e leitura por código de barras.
- **Limite de escopo:** a aprovação do fluxo de estoque não aprova vendas/PDV, pagamentos, emissão fiscal ou conformidade LGPD.
