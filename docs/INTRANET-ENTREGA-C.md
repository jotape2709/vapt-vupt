# Relatório técnico — Intranet Entrega C (backup cifrado sem internet, fila pendente e recuperação limpa)

**Data:** 2026-12-06  
**SHA de origem (`main` pós-PR #15):** `9734e6338c9df935461ce19afe36c17a945f9d6d` (CI pós-merge aprovado na execução `47723490712`)  
**Branch de entrega:** `intranet/entrega-c-backup-recuperacao`

## 1. Reaproveitamento e adaptações para intranet

Em vez de duplicar a lógica de cópia e verificação, a Entrega C parametriza minimamente [`deploy/cloud/ops/backup.sh`](../deploy/cloud/ops/backup.sh) e [`deploy/cloud/ops/restore.sh`](../deploy/cloud/ops/restore.sh) (`VV_OPS_LIB`, `--no-prune`, `VV_RCLONE_NETWORK`, `--revoke-sessions`) mantendo o perfil de nuvem 100% compatível e reutilizando [`deploy/cloud/ops/invariants.sql`](../deploy/cloud/ops/invariants.sql):

1. **Backup cifrado offline + fila durável (`deploy/intranet/ops/backup.sh`, `backup-queue.py`):**
   - Gera dumps cifrados (`pg_dump --snapshot | age -r <chave pública>`) dos dois bancos (`vapt_vupt` e `keycloak`) e manifesto formato 2 sem tocar o disco em texto claro.
   - Registra separadamente `lastLocal` e `lastOffsite` em `$VV_BACKUP_DIR/state.json` (`chmod 600`, escrita atômica via arquivo temporário + `fsync` + `os.replace`) e mantém cada envio pendente em `$VV_BACKUP_DIR/pending/<carimbo>.json` (sobrevive a reinícios completos do servidor e redige segredos de mensagens de erro).
   - Quando a internet está indisponível, o backup local cifrado conclui com sucesso (`ENVIO_EXTERNO=PENDENTE`) e a retenção local nunca remove cópias pendentes nem a última cópia local íntegra.
2. **Retomada e verificação externa (`deploy/intranet/ops/backup-sync.sh` + units `systemd`):**
   - Revalida `SHA256SUMS` local, envia por ordem cronológica com `rclone copy --immutable` e confirma integridade com `rclone check --one-way` antes de retirar o carimbo da fila pendente. Idempotente em execuções repetidas.
   - Agendamento `systemd` separado: timer de backup local sem dependência de `network-online.target` e timer de sincronização (`OnBootSec=3min`, `OnUnitActiveSec=15min`) para drenar pendências após reinício ou reconexão.
3. **Diagnóstico e guardas de segurança (`deploy/intranet/ops/backup-status.sh`, `preflight.sh`, `package-images.sh`):**
   - `backup-status.sh [--json] [--check-stack]` exibe último backup local, último externo verificado, pendências, uso de disco e dias restantes do certificado CA/TLS, sem imprimir segredos.
   - `preflight.sh` valida chave pública `age`, credenciais `backup.env` (`chmod 600`), disponibilidade offline da imagem `rclone` quando `VV_PULL_POLICY=never`, e bloqueia a presença de chave privada `AGE-SECRET-KEY-` no diretório da intranet ou de backups.
   - `package-images.sh build --with-rclone` permite incluir `rclone/rclone:1.71` no pacote offline da loja.
4. **Restauração em instalação limpa (`deploy/intranet/ops/restore.sh`):**
   - Reaproveita `deploy/cloud/ops/restore.sh` com `VV_PULL_POLICY=never`, recusa volumes existentes e chave privada errada, verifica todos os invariantes SQL + usuários/hashes do Keycloak, invalida sessões anteriores (`--revoke-sessions` ativo por padrão) para exigir novo login e suporta download direto do destino externo (`--from-remote`).

## 2. Resultado do ensaio completo na VM (`deploy/intranet/test/drill-recovery.sh`)

Executado em Linux (Node 22.23.5, Docker 29.10.0, Compose v5.8.0, `age 1.1.1`, `rclone/rclone:1.71`) com serviços e clientes virtuais exclusivamente em redes Docker `internal: true` (sem WAN) e TLS estrito sem `ignoreHTTPSErrors`:

| Etapa provada no ensaio | Evidência observada (VM) |
|---|---|
| Instalação limpa + 3 contas + pré-backup | `vv-lan-rec-src` instalado sem WAN em 110 s; produto `REC-...-01` criado com **3 movimentações** (`+12`, `-3`, `+5` → saldo **14 un**) por `gestor.rec` (`owner`) e `operador.rec` (`operator`); `consulta.rec` (`viewer`) bloqueado em escrita (`HTTP 403`). |
| Backup cifrado sem internet | `ops/backup.sh` (com `rclone` isolado em rede `internal: true`) gerou `20261207T005757Z` em **7 s**: 3 arquivos `.age` válidos sem texto claro, `SHA256SUMS` íntegro, **0 arquivos** no destino externo, `pendingCount=1` e `lastOffsite=null`. |
| Persistência pós-reinício do servidor | `dc stop && dc up -d` (41 s): fila manteve `20261207T005757Z` pendente; tentativa de `backup-sync.sh` ainda sem WAN retornou código `2` mantendo a fila intacta. |
| Retomada e verificação ao voltar conexão | `ops/backup-sync.sh` na rede simulada de WAN enviou e verificou em **5 s** (`rclone check --one-way`, 4 arquivos no S3 simulado, `pendingCount=0`, `lastOffsite.checkedOneWay=true`); segunda execução confirmou fila vazia (idempotência). |
| Perda total + controle negativo + restauração limpa | Após 2 novas movimentações pós-backup (`+4`, `-1` → `17 un`), servidor original, volumes `pgdata` e backups locais foram removidos (`down -v` + `rm -rf`). Chave privada errada recusada; `ops/restore.sh` restaurou em projeto limpo `vv-lan-rec-dst` (`pull_policy=never`, redes `internal: true`) com todos os invariantes exatos (`stockMismatches=0`, `chainBreaks=0`, `tableOwners=vv_migrator`, `realmUsers=3`, `orphanMemberships=0`) e **3/3 sessões antigas invalidadas** (`3 → 0`). |
| Login com contas recuperadas, permissões, saldo e histórico | Cliente limpo em HTTPS estrito sem WAN: `operador.rec` (390 px sem overflow) entrou, confirmou `14 un`, manteve `HTTP 403` em cadastro de produto e registrou nova entrada `+2 un` (`14 → 16 un`); `consulta.rec` leu `16 un` com escrita `HTTP 403`; `gestor.rec` confirmou `Personalização`/`Novo produto`, histórico de 4 registros (3 pré-backup + 1 pós-recuperação) e `HTTP 404` para os 2 eventos pós-backup. |
| Auditoria de logs e segurança | 389 linhas de log dos 4 serviços restaurados: **zero** senhas, segredos OIDC, códigos de autorização ou chaves privadas `age`. |

### Medições de tempo até voltar a operar (RTO) e perda potencial (RPO)

- **RTO medido no ensaio (VM):**
  - Download do backup externo (`rclone copy`): **1 s**
  - Restauração limpa (`ops/restore.sh`: PostgreSQL + `pg_restore` + invariantes + revogação de sessões + migrations + Keycloak + API + Caddy): **85 s**
  - Serviços prontos (`/ready` + OIDC + HTTPS): **86 s**
  - **Total até voltar a operar** (download + restauração + login OIDC de `operador.rec` + primeira nova movimentação `+2 un` confirmada pelo servidor): **100 s**
  - *Nota honesta:* exclui adquirir/instalar hardware substituto, carregar o pacote `.tar.gz` de imagens e atualizar o DNS interno da loja.
- **RPO / movimentações potencialmente perdidas (medido no ensaio):**
  - Última cópia disponível fora do servidor: **`20261207T005757Z`** (`2026-12-07T00:57:57Z`)
  - Movimentações até o horário da cópia: **3/3 recuperadas** (saldo `14 un` íntegro)
  - Movimentações gravadas **após** a última cópia disponível e perdidas na falha total do servidor: **2 movimentações** (`+4 un` às `00:59:08.575Z` e `-1 un` às `00:59:09.550Z`, saldo líquido **`+3 un`**, janela medida de **72 s** entre a cópia e o último lançamento antes da perda).
  - Na operação real da loja, qualquer movimentação gravada entre o horário da última cópia disponível fora do servidor e a perda física da máquina seria perdida; o timer padrão em `vapt-vupt-intranet-backup.timer` propõe cópias a cada 4 h (ajustável ou complementável por PITR/WAL conforme acordo com a loja).

## 3. Pendências registradas com honestidade

- **Homologação física (Entrega D):** validação em equipamentos reais da loja (PC Windows, Android, iPhone/Safari), rede/DNS/Wi-Fi locais e leitura por código de barras.
- **Infraestrutura externa real:** contratação/configuração do cofre real (custódia de `age-identity.txt`, `.env` e `root.key`), destino S3 real com Object Lock / imutabilidade (ou rotina física de mídia cifrada rotativa) e ativação real das units `systemd`.
- **Limite de escopo:** o aceite de estoque e recuperação não aprova vendas/PDV, pagamentos, emissão fiscal ou conformidade LGPD.
