# ADR 0002 — Prioridade do piloto: operação em intranet na loja sem dependência da internet

- **Estado:** adotada para a entrega A do piloto de intranet (homologação isolada; nenhuma instalação comercial ou contratação realizada).
- **Data:** 2026-12-05
- **Relação com decisões anteriores:** prioriza a modalidade de intranet para o primeiro piloto. A [ADR 0001](0001-hospedagem-em-nuvem.md) permanece no histórico para a modalidade opcional hospedada em nuvem.

## Contexto

O primeiro processo operacional do Vapt-Vupt é **cadastro → entrada ou saída → saldo → histórico** de estoque. Para um mercado, adega ou bar pequeno, receber mercadoria não pode parar quando a operadora de internet cai.

Na [ADR 0001](0001-hospedagem-em-nuvem.md), o padrão proposto era uma VPS única na nuvem (`deploy/cloud/`), na qual a loja ficava indisponível sem acesso à internet. O investimento feito naquela etapa — imagem de produção, proxy Caddy com TLS, Keycloak em modo `start`, papéis restritos do PostgreSQL, BFF com sessão no banco, RLS e idempotência por `eventId` — é diretamente reaproveitável em um servidor na própria loja.

## Decisão

1. **Prioridade do piloto: servidor local na intranet (`deploy/intranet/`).**
   - Um servidor na rede local da loja executa Caddy, aplicação Fastify (interface estática + API na mesma origem), Keycloak em modo produção (`start`) e PostgreSQL 17 em volume persistente (`pgdata`, com os bancos lógicos `vapt_vupt` e `keycloak`).
   - A configuração compartilha a mesma imagem de produção (`deploy/cloud/Dockerfile`), as mesmas rotas de proxy (`deploy/cloud/caddy/sites.caddy`), os mesmos papéis restritos de banco (`deploy/cloud/postgres/init/01-roles.sh`) e o mesmo realm sem usuários de demonstração (`deploy/cloud/keycloak/realm-vapt.json`).
   - Nenhum dado de demonstração nem conta de exemplo sobe no perfil da loja. O provisionamento de empresas e usuários é sempre explícito (`deploy/intranet/ops/provision.sh`).
2. **Separação entre preparação online e operação sem WAN.**
   - Preparação de imagens e empacotamento (`ops/package-images.sh build --out ...`) podem usar internet em máquina de preparo.
   - Carga (`ops/package-images.sh load ...`), instalação (`ops/install.sh`), login novo em navegador limpo, cadastro, movimentação, consulta e reinício operam com `VV_PULL_POLICY=never` e zero dependência de internet ou ACME público.
3. **Nomes internos estáveis e HTTPS confiável na LAN.**
   - Aplicação e login usam nomes HTTPS distintos resolvidos pelo DNS local da loja (por exemplo, `https://estoque.<loja>.internal` e `https://login.<loja>.internal`), nunca `localhost` nem IP em HTTP.
   - Dois modos TLS offline suportados sem alterar o código da aplicação:
     - **Padrão (`internal-ca`):** CA interna da loja (`ops/init-ca.sh`), com `root.crt` instalada nos dispositivos administrados e `root.key` protegida (`chmod 600`) com custódia separada.
     - **Opcional (`certfiles`):** certificados pré-emitidos (ex.: domínio controlado via DNS-01) para aparelhos pessoais onde não se instala CA interna, com renovação planejada e monitorada.
   - O banco de dados e a API não publicam portas no host; o console administrativo do Keycloak permanece restrito a `127.0.0.1` (acesso local ou por túnel SSH) e retorna HTTP 404 via Caddy na LAN.
4. **Cliente do piloto: aplicação web responsiva pelo navegador.**
   - Acesso por navegador em computador, tablet e celular via HTTPS na LAN.
   - PWA obrigatória, cliente nativo e escrita desconectada do servidor da loja (fila local no dispositivo) ficam fora deste lote.

## Alternativas consideradas

| Alternativa | Por que não agora |
|---|---|
| Manter nuvem ([ADR 0001](0001-hospedagem-em-nuvem.md)) como padrão do piloto | Deixa o recebimento de mercadoria dependente da internet da loja. Continua preservada como modalidade opcional sem fork de código. |
| Usar `compose.yaml` da raiz na loja | Ambiente apenas de desenvolvimento: HTTP sem TLS, `localhost`, credenciais `dev-only` e Keycloak `start-dev`. |
| Abrir a aplicação por IP em HTTP na LAN | Quebra `crypto.randomUUID()` em contexto não seguro fora de `localhost`, remove cookies `__Host-`/`Secure` e HSTS e expõe credenciais na rede sem fio. |
| Escrita offline no navegador (IndexedDB / PWA) antes da intranet | Acrescenta resolução de conflitos offline e guarda local de dados operacionais antes de validar a operação no servidor local da loja. |

## Consequências e limites

- **Autonomia frente à queda da internet:** enquanto energia, rede local (DNS/Wi-Fi/cabo) e servidor da loja estiverem ativos, novos logins, cadastros, entradas, saídas e consultas seguem operando sem WAN.
- **Ponto único de falha local:** um único servidor, disco e nobreak na loja. Se o servidor parar, nenhum terminal confirma movimentações; celulares não substituem o banco.
- **Escopo estrito do aceite:** a aprovação do piloto de estoque em intranet **não** concede aceite para vendas/PDV, pagamentos, emissão fiscal (NFC-e), compras/fornecedores ou conformidade certificada com a LGPD.

## Próximo trabalho já mapeado

- **Entrega B (continuidade no balcão):** persistência durável de referência de operação incerta após fechar a aba ou expirar sessão, além de atualização automática de uma segunda tela aberta (revalidação ao retomar foco / atualização periódica leve).
- **Entrega C (recuperação da loja):** backup cifrado local + fila de envio externo resiliente à queda de WAN, kit de recuperação offline (chaves, `.env`, CA, DNS, imagens) e ensaio de restauração na intranet.
- **Entrega D (piloto físico em loja):** homologação em dispositivos reais (PC Windows, Android, iOS/Safari), Wi-Fi/DHCP/DNS da loja, nobreak e inventário de abertura.
