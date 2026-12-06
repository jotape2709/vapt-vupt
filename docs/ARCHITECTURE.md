# Arquitetura e decisões

## ADR 001 — Monorepositório pequeno

React + TypeScript + Vite para site público e aplicativo inicial. Separar Next.js agora acrescentaria infraestrutura sem requisito de SSR demonstrado. apps/web contém interface, apps/api contém Fastify, packages/domain contém contratos Zod, db/migrations contém schema versionado. Separar domínio de apresentação permite extração futura.

A origem acadêmica fica em legacy/, fora do build. A licença MIT permanece.

## ADR 002 — Demo e operação são ambientes distintos (revisado no ciclo 02)

Mesma interface (`Workspace`), duas fontes de dados atrás da interface `Gateway`:

- `/demo` usa `DemoGateway`: empresas fictícias, saldos e histórico em `localStorage` do navegador (o histórico persiste entre recarregamentos, limitado a 200 registros por empresa; o texto antigo deste ADR, que dizia “dura uma sessão”, estava errado desde o ciclo 01). Nunca conversa com a API, não é backup nem auditoria, e nada dela é importado para empresas reais.
- `/app` usa `ApiGateway`: catálogo, saldos, histórico e sessão ficam no servidor; nenhum catálogo, saldo, cookie ou token fica em `localStorage`. Na entrega B (item 1), apenas a referência mínima de uma movimentação em trânsito ou de resultado incerto (`eventId` e conteúdo original da tentativa) é gravada antes do envio sob chave opaca `vv.pending_move.v1.<sha256(origin, issuer, subject, organizationId, unitId)>` com validade máxima de 24 h e removida assim que o servidor confirma ou recusa definitivamente. Cada troca de empresa cria um gateway novo, cancela as requisições do anterior (AbortController) e descarta respostas que declaram outra organização.

A interface marca o ambiente (“DEMONSTRAÇÃO” × “OPERAÇÃO REAL”) e só anuncia “confirmado pelo servidor” quando a API respondeu.

## ADR 003 — Tenant e permissões (revisado no ciclo 02)

Cada operação usa uma transação com `app.org_id`, `app.issuer` e `app.subject` locais. A membership é conferida no banco antes de qualquer leitura ou escrita (`Database.asMember`); nomes, temas e módulos não concedem autorização. Matriz em [AUTHORIZATION.md](AUTHORIZATION.md).

RLS com `FORCE`; runtime `vv_runtime` (grupo `vv_app`) sem superusuário, `BYPASSRLS` ou ownership, verificado na inicialização. Chaves compostas impedem relações entre empresas. Provisionamento de empresas e funções é administrativo (`npm run admin`), transacional e auditado.

Catálogo por organização; saldo por unidade em `stock_levels`. O piloto permite uma unidade principal por empresa (índice único parcial) e a interface mostra qual é. Configuração da empresa em `organization_settings`, versionada e append-only; paletas e blocos vêm de listas fechadas, sem CSS ou scripts. Logotipo em `organization_assets` (PNG/JPEG/WebP, até 256 KB, 16–1024 px, assinatura e estrutura conferidas no servidor), servido só a membros da empresa.

## ADR 004 — Movimentações

Quantidade inteira nesta base (inclusive kg/L); fracionamento exige migração para decimal exato antes de uso nesses segmentos. Cadastro exige saldo inicial zero. Evento: UUID, produto, tipo, quantidade, motivo e expectedVersion. Transação: autorização → lock de evento → busca idempotente → lock do produto → comparação da versão → alteração do saldo → evento e auditoria → commit.

Mesmo evento e conteúdo: retorna resultado persistido, sem duplicação. Mesmo UUID e conteúdo diferente: 409. Versão desatualizada: 409, sem ajuste automático. Falha de saldo: rollback. O frontend demo usa validação local, não simula esse protocolo como se estivesse conectado.

Ciclo 02 e entrega B (item 1): o saldo saiu de `products.quantity` (congelado por gatilho, mantido só por compatibilidade) para `stock_levels` por unidade. Servidor define horário, autor (`actor_name`), saldo antes/depois e nova versão. O cliente gera o `eventId` uma vez por formulário, grava a tentativa de forma durável antes do `POST /movements` em chave opaca com escopo por origem, emissor, usuário, empresa e unidade (`PendingMovementStore`), e reutiliza exatamente o mesmo `eventId` e conteúdo original em qualquer reenvio; idempotência por advisory lock `(org, eventId)`. Em timeout, queda de conexão, fechamento de aba, recarregamento ou novo login, o sistema exibe **Conferir movimentação** apenas para o usuário/empresa/unidade autorizados e consulta `GET /api/orgs/:orgId/movements/:eventId`: se já foi gravada, limpa a pendência e exibe o comprovante com saldo anterior/posterior, horário, autor e `eventId` completo; se ainda devolve `404`, mantém como **pendente de conferência** (pode estar em trânsito), permitindo nova consulta ou reenvio idempotente com o mesmo `eventId` e conteúdo original sem duplicar saldo. Conflito de versão (409 `version_conflict`) e saldo insuficiente (409 `insufficient_balance`) encerram a pendência com o saldo atual e pedem revisão.

## ADR 005 — Intranet local vs. escrita offline no dispositivo (revisado na entrega A)

Separamos dois requisitos distintos:

1. **Autonomia da loja sem internet (intranet, [ADR 0002](adr/0002-piloto-em-intranet.md)):** entregue em `deploy/intranet/` na entrega A. O servidor local da loja executa Caddy com HTTPS confiável, API + interface estática, Keycloak em modo produção e PostgreSQL em volume persistente. Os terminais operam pelo navegador na LAN mesmo com a internet desligada; toda gravação continua entrando pela API autenticada.
2. **Escrita offline desconectada do servidor da loja (PWA/IndexedDB):** permanece fora do piloto atual. Nenhum Service Worker, cache offline, manifesto instalável obrigatório ou fila IndexedDB é anunciado nesta entrega. Instalar cache antes de resolver retomada durável de operação incerta (entrega B), gestão de membros, perda de dispositivo e resolução de conflitos offline pode expor ou duplicar dados.

Desconexão da internet não significa desconexão da intranet; `navigator.onLine` não prova acesso ao servidor da loja. O `compose.yaml` da raiz continua sendo apenas ambiente de desenvolvimento (`localhost`, HTTP, `start-dev`).

## ADR 006 — BFF com sessão de servidor (ciclo 02)

O navegador não recebe tokens. A API faz Authorization Code + PKCE com `openid-client`, valida o ID Token e cria uma sessão no PostgreSQL; o cookie é opaco e HttpOnly. Escolhido em vez de SPA com tokens porque elimina tokens em JavaScript, permite revogação imediata e mantém tudo no mesmo domínio. Custo: estado de sessão no banco e CSRF obrigatório (token sincronizador + verificação de origem). Detalhes em [AUTH.md](AUTH.md). O `jose`/Bearer do ciclo anterior foi removido junto com o repositório antigo.

## ADR 007 — Listas no servidor e sincronização entre telas (ciclo 02 e entrega B, item 2)

Estoque e histórico são paginados por cursor (keyset): `lower(name), id` e `created_at, id`, com cursores opacos. A busca usa `vv_normalize` (sem acentos, sem extensão do PostgreSQL) numa coluna gerada e `LIKE` com escape. Contagens (todos, repor, suficiente, catálogo) vêm do servidor, então a interface não trunca em 1.000 produtos nem em 200 registros. Testado com mais de 1.005 produtos e 205 movimentações.

Entrega B (item 2): em `/app`, [`LiveSyncController`](../apps/web/data/liveSync.ts) consulta `GET /api/orgs/:orgId/units/:unitId/freshness` (uma única leitura SQL leve com RLS e `stock.read`, sem migração de banco) a cada 2 s apenas enquanto a aba está visível e imediatamente ao voltar para a aba ou após reconexão. Quando a revisão da unidade muda (ou após queda de rede), `usePaged` revalida silenciosamente as páginas carregadas sem desmontar tabela nem perder busca, filtros, foco ou formulários em edição. `ApiGateway` cancela requisições em andamento ao trocar de empresa/unidade ou sair (`AbortController`) e descarta respostas que declarem outra organização ou outra unidade.

## Evolução do domínio

GTIN/EAN com dígito verificador, embalagens/fator de conversão, lotes, validade, unidades logísticas, depósitos/localizações, transferências com duas pernas na mesma transação e inventário com aprovação serão agregados independentes com tenant em todas as chaves. Compras, fornecedores, propostas e POS terão contratos e adaptadores externos; nenhuma integração fictícia é produzida. Reposição atual é apenas comparação com mínimo; previsão depende de histórico real e avaliação.
