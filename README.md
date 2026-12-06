# Vapt-Vupt

Uma nova base de gestão para mercados, adegas, bares e pequenos estabelecimentos. Reconstrução progressiva do projeto acadêmico Vapt-Vupt, com foco em clareza operacional, identidade por empresa e fundamentos seguros.

**Estado: piloto em desenvolvimento. Não pronto para produção.** O ciclo 02 conectou a interface à API: login OIDC, empresas autorizadas, configuração, catálogo, entradas/saídas, saldo e histórico ficam no PostgreSQL. A demonstração pública continua separada, com empresas fictícias no navegador. Não há clientes, indicadores comerciais ou conformidade certificada anunciados.

## O que existe hoje

| Experiência | Estado real |
|---|---|
| Site público e identidade VV (azul) | React/CSS e ativos SVG |
| Demonstração em `/demo` | Mercado Aurora, Adega Vértice e Bar da Esquina fictícios, salvos só no navegador; sandbox separada da operação real |
| Operação real em `/app` | Login OIDC (Keycloak no ambiente local), sessão de servidor com cookie HttpOnly, CSRF, expiração e logout |
| Empresas e funções | Decididas pelo servidor (membership no PostgreSQL + RLS); proprietário, gestor, operador e consulta ([matriz](docs/AUTHORIZATION.md)) |
| Configuração da empresa | Versionada no servidor: nome, segmento, logotipo validado, paleta, módulos, navegação, visão geral; modelos de mercado, adega e bar |
| Catálogo, saldo e histórico | Busca e paginação no servidor; saldo por unidade com versão; movimentações idempotentes, com autor e horário do servidor, sem edição direta do saldo |
| Unidades | Piloto com uma unidade por empresa, mostrada na interface |
| Provisionamento | Comando administrativo auditado (`npm run admin`); não há cadastro público de empresas nem convites |
| Compras, cotações, equipe, POS, fiscal | Não implementados; a interface só explica o que está planejado |
| PWA, offline, câmera, IA | Não implementados |

## Começar

Node.js 22.12+ e npm.

```bash
git clone https://github.com/jotape2709/vapt-vupt.git
cd vapt-vupt
npm ci
npm run dev        # site e demonstração (/demo), sem servidor
```

Para a operação real com PostgreSQL e Keycloak locais, siga [docs/LOCAL-DEV.md](docs/LOCAL-DEV.md):

```bash
docker compose up -d --build
docker compose --profile tools run --rm seed
# http://localhost:3001/app  — usuários ana, bruno, carla, davi, eva (senhas no guia)
```

O `compose.yaml` é **apenas para desenvolvimento** (HTTP, senhas de exemplo, Keycloak em modo dev).

**Operação em intranet (prioridade para o primeiro piloto):** a loja executa Caddy (HTTPS por CA interna ou certificados pré-emitidos), aplicação, Keycloak em modo produção e PostgreSQL no servidor local, operando mesmo com a internet desligada ([ADR 0002](docs/adr/0002-piloto-em-intranet.md)). Os arquivos ficam em `deploy/intranet/`, compartilhando a imagem de produção, rotas de proxy, papéis de banco e realm de `deploy/cloud/`. Veja o guia executável em [docs/intranet/OPERACAO.md](docs/intranet/OPERACAO.md) e o ensaio repetível sem WAN (`bash deploy/intranet/test/drill.sh`).

**Hospedagem em nuvem (modalidade opcional preservada, não contratada):** a alternativa hospedada multiempresa permanece documentada no histórico ([ADR 0001](docs/adr/0001-hospedagem-em-nuvem.md)), com arquivos em `deploy/cloud/`, ensaio isolado (`bash deploy/cloud/test/drill.sh`), [operação](docs/cloud/OPERACAO.md), [custos](docs/cloud/CUSTOS.md) e [responsabilidades](docs/cloud/RESPONSABILIDADES.md). Não há instalação comercial de produção em nenhuma das modalidades.

## Verificações

```bash
npm run lint
npm run build
npm test                           # integração PostgreSQL só roda com TEST_ADMIN_DATABASE_URL (banco descartável)
npm run test:browser               # demonstração e regressões visuais (Playwright)
npm run test:e2e-real              # fluxo real contra o ambiente local, com reinício dos serviços
bash scripts/compose-validate.sh   # instalação do Compose dev: readiness, OIDC, papéis, falhas explícitas
bash deploy/intranet/test/drill.sh # ensaio autônomo de intranet sem WAN (dois clientes virtuais, TLS estrito)
```

Em ambientes com Chromium já instalado, defina `PLAYWRIGHT_CHROMIUM_PATH`. O workflow `.github/workflows/checks.yml` roda `check` (`npm ci`, `npm audit --json`, lint, build, migração, `npm test` com PostgreSQL efêmero, compatibilidade da versão anterior e `test:browser`), `e2e-real` (Compose de desenvolvimento do zero, `scripts/compose-validate.sh` e `test:e2e-real`) e `intranet-offline` (preparação das imagens + validação do proxy de nuvem + `deploy/intranet/test/drill.sh` em modo `VV_OFFLINE_ONLY=1` com redes Docker `internal: true`, TLS estrito, dois clientes virtuais e reinício). Resultados realmente executados ficam em [docs/VALIDATION.md](docs/VALIDATION.md), [docs/PRODUCT-CYCLE-02.md](docs/PRODUCT-CYCLE-02.md), [docs/INTRANET-ENTREGA-A.md](docs/INTRANET-ENTREGA-A.md) e [docs/INTRANET-ENTREGA-B.md](docs/INTRANET-ENTREGA-B.md).

O build publica somente o `index.html` transformado, o código compilado e `public/`. Não sirva a raiz do repositório: `legacy/` contém o código acadêmico antigo, inseguro, mantido só como referência.

## Arquitetura

- `apps/web`: React + TypeScript + Vite. Site (`/`), demonstração (`/demo`, `DemoGateway` em localStorage) e operação real (`/app`, `ApiGateway`), com o mesmo `Workspace`.
- `apps/api`: Fastify como BFF. OIDC (`openid-client`), sessões, CSRF, rotas `/api/orgs/:orgId/...`, logotipos, serve o build do frontend no mesmo domínio. `admin-cli.ts` para provisionamento.
- `packages/domain`: contratos Zod compartilhados (`contracts.ts`), matriz de permissões, modelos de segmento.
- `db/migrations` e `db/grants`: SQL versionado (001 do ciclo anterior, intocado; 002 aditiva com migração dos dados) e grants mínimos do runtime.
- `deploy/intranet`: instalação prioritária do piloto em intranet (Compose sem WAN com `pull_policy: never`, Caddy com CA interna ou `certfiles`, empacotamento offline de imagens, preflight, instalação, verificação, provisionamento explícito e ensaio isolado com dois clientes virtuais).
- `deploy/cloud`: imagem de produção compartilhada (`Dockerfile`), rotas de proxy, papéis do banco, realm do Keycloak e modalidade opcional em nuvem (ACME, backup cifrado, restauração, atualização e ensaio isolado).
- `tests`: unidade, perfil de intranet, API, integração com PostgreSQL real e papel restrito, navegador (demo) e `tests/e2e-real` (fluxo real parametrizável para `localhost` ou LAN HTTPS).
- `docs`: [intranet](docs/intranet/OPERACAO.md), [ADR 0002](docs/adr/0002-piloto-em-intranet.md), [autenticação](docs/AUTH.md), [permissões](docs/AUTHORIZATION.md), [ambiente local](docs/LOCAL-DEV.md), [arquitetura](docs/ARCHITECTURE.md), [segurança](docs/SECURITY.md), [ciclo 02](docs/PRODUCT-CYCLE-02.md).

## Segurança e dados

Tokens nunca chegam ao navegador; a sessão é um cookie opaco HttpOnly com hash no banco. O servidor confere membership e função a cada operação e a RLS filtra por empresa com um papel sem privilégios. Movimentações e auditoria são append-only. A demonstração usa localStorage só para dados fictícios e nunca envia nada à API. Não insira dados pessoais reais em ambientes de desenvolvimento. Leia [Segurança](docs/SECURITY.md).

## Roadmap

- A–B: auditoria, contratos, nova identidade e demonstração (ciclos anteriores e ciclo 01).
- C: **ciclo 02** entregou o fluxo real ponta a ponta. Pendentes: convites e gestão de membros na interface, várias unidades, quantidades fracionárias, back-channel logout, observabilidade.
- D (piloto em intranet): **entrega A** (perfil de intranet sem WAN, TLS confiável e ensaio com dois clientes virtuais); **entrega B** (item 1: retomada durável de movimentação incerta com **Conferir movimentação** e isolamento por usuário/empresa/unidade; item 2: atualização automática entre telas abertas sem F5 via consulta leve de revisão com preservação de busca, filtros, foco e formulários em edição); próximas etapas: **entrega C** (backup cifrado com fila offline e recuperação local) e **entrega D** (homologação física em loja). A modalidade em nuvem (`deploy/cloud/`, ADR 0001) segue preservada como opção futura.
- E: fornecedores, compras/cotações, POS, fiscal, rastreabilidade e inteligência com dados reais. O aceite de estoque não aprova vendas, pagamentos ou emissão fiscal.

Nenhum deploy público de produção deve ocorrer sem autorização do responsável.

## Licença e origem

Originado como projeto acadêmico de João Pedro, em 2026. A versão original permanece no histórico e em legacy/. [LICENSE](LICENSE) mantém integralmente a licença MIT e Copyright (c) 2026 João Pedro. A evolução comercial não revoga direitos concedidos anteriormente; mantenha aviso de copyright e licença em cópias ou partes substanciais.
