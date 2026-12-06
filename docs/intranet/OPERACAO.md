# Vapt-Vupt em intranet (LAN da loja): instalação e operação

> **Situação:** perfil de intranet da **entrega A**, verificado em ensaio automatizado sem WAN com dois clientes virtuais em contêineres/redes independentes ([relatório de validação](../INTRANET-ENTREGA-A.md)). **Não há instalação comercial em produção** nem homologação física em dispositivos reais concluída.
>
> Decisão de arquitetura: [ADR 0002](../adr/0002-piloto-em-intranet.md). A modalidade opcional em nuvem permanece documentada em [docs/cloud/OPERACAO.md](../cloud/OPERACAO.md) ([ADR 0001](../adr/0001-hospedagem-em-nuvem.md)), compartilhando a mesma imagem, rotas de proxy, papéis do banco e realm do Keycloak. O ambiente de desenvolvimento continua em [docs/LOCAL-DEV.md](../LOCAL-DEV.md).

## Arquitetura na loja

```text
  computador / tablet / celular (LAN da loja, HTTPS confiável)
           │
           ▼
     Caddy :443 (TLS por CA interna ou certfiles — zero ACME/WAN)
       ├─ estoque.<loja>.internal ──▶ app:3001      (interface estática + API; papel vv_runtime)
       └─ login.<loja>.internal   ──▶ keycloak:8080 (modo start; /admin, /metrics, /health -> 404)
           │
           ▼
     rede interna do Compose (sem portas publicadas na LAN)
       ├─ postgres:5432  volume pgdata (bancos vapt_vupt com RLS + keycloak)
       └─ app ──http interno──▶ keycloak:8080 (OIDC_INTERNAL_ORIGIN)

  administrador ── acesso local / SSH ──▶ 127.0.0.1:8081 (console do Keycloak)
```

- **Autonomia sem internet:** com as imagens já carregadas no servidor, a pilha inicia, autentica usuários novos em navegador limpo, registra produtos/movimentações e reinicia preservando dados sem qualquer acesso externo.
- **Sem dados de demonstração:** o perfil da loja nasce com **0 empresas** e **0 usuários** no realm `vapt`. A demonstração em `/demo` continua isolada no navegador.
- **Ponto único de falha:** servidor local, disco e energia da loja. Proteger servidor, switch e ponto de acesso com nobreak. O aceite de estoque **não** cobre vendas/PDV, pagamentos ou emissão fiscal.

## Pré-requisitos

### No servidor da loja (Linux)
- Docker Engine com Docker Compose v2 (`docker compose version`)
- `openssl`, `python3`, `curl`, `bash`
- IP fixo na LAN (reserva DHCP no roteador ou IP estático, ex.: `192.168.10.10`)
- Relógio sincronizado (hora correta é obrigatória para TLS, sessões OIDC e auditoria)
- Rede operacional da loja separada do Wi-Fi de visitantes

### Na rede local (DNS interno)
Configure dois registros `A` no DNS interno da loja (roteador, Pi-hole, dnsmasq, Unbound ou servidor DNS da rede) apontando para o IP estático do servidor da loja:

```text
estoque.<loja>.internal  ->  192.168.10.10
login.<loja>.internal    ->  192.168.10.10
```

> Use nomes estáveis (ex.: `estoque.minhaloja.internal` e `login.minhaloja.internal`). Não use `localhost`, `127.0.0.1` nem acesso por IP em HTTP: o código exige contexto seguro HTTPS fora de `localhost` (cookies `__Host-`, HSTS e `crypto.randomUUID()`).

---

## 1. Preparação das imagens (etapa ONLINE, separada da loja)

Em uma máquina com acesso à internet, construa a imagem da versão e empacote as 4 imagens (`app`, `postgres:17`, `keycloak/keycloak:26.4`, `caddy:2.11`) em um arquivo portátil com manifesto e SHA-256:

```bash
cd /caminho/para/vapt-vupt
deploy/intranet/ops/package-images.sh build 0.3.0 \
  --out deploy/intranet/bundles/vapt-vupt-0.3.0.tar.gz
```

Transfira os três arquivos gerados (`vapt-vupt-0.3.0.tar.gz`, `.manifest.txt` e `.sha256`) para o servidor da loja (ex.: pendrive ou cópia pela LAN).

### Carga no servidor da loja (100% SEM internet)

```bash
deploy/intranet/ops/package-images.sh load /caminho/vapt-vupt-0.3.0.tar.gz
```

O comando confere o `.sha256` e executa `docker load`. A partir deste ponto a máquina não precisa mais de internet.

---

## 2. Certificados HTTPS e confiança nos dispositivos

### Opção A — CA interna da loja (padrão para equipamentos administrados)

Gere a CA raiz da loja fora do repositório (ex.: `/etc/vapt-vupt/tls`):

```bash
deploy/intranet/ops/init-ca.sh \
  --dir /etc/vapt-vupt/tls \
  --name "Vapt-Vupt Loja Centro CA"
```

Isso cria:
- `/etc/vapt-vupt/tls/root.crt` (`chmod 644`): certificado público a instalar nos dispositivos da loja;
- `/etc/vapt-vupt/tls/root.key` (`chmod 600`): chave privada da CA. **Guarde uma cópia cifrada no cofre da loja; nunca versione no Git.**

#### Instalar `root.crt` nos clientes (para abrir sem aviso de certificado)
- **Windows (Chrome / Edge):** abra `root.crt` → *Instalar Certificado* → *Máquina Local* → *Autoridades de Certificação Raiz Confiáveis*.
- **Linux (Ubuntu/Debian + Chrome/Chromium):**
  ```bash
  sudo cp root.crt /usr/local/share/ca-certificates/vapt-vupt-loja-ca.crt
  sudo update-ca-certificates
  # Para Chrome/Chromium (NSS DB do usuário):
  mkdir -p "$HOME/.pki/nssdb"
  certutil -d "sql:$HOME/.pki/nssdb" -A -t "C,," -n "Vapt-Vupt Loja CA" -i root.crt
  ```
- **Android:** *Configurações* → *Segurança* → *Criptografia e credenciais* → *Instalar certificado* → *Certificado CA* → selecione `root.crt`.
- **iPhone / iPad (Safari):** transfira `root.crt` → *Ajustes* → *Perfil Baixado* → *Instalar* → depois em *Ajustes* → *Geral* → *Sobre* → *Ajustes de Confiança de Certificado* → ative a confiança total para a CA da loja.

### Opção B — Certificados pré-emitidos (para celulares pessoais sem instalar CA)

Se a loja usar um domínio próprio com DNS interno apontando para o servidor da LAN e certificados emitidos previamente (ex.: via DNS-01), coloque `app.crt`, `app.key`, `auth.crt` e `auth.key` (`chmod 600` nas `.key`) em `VV_TLS_DIR` e ajuste no `.env`:

```bash
VV_TLS_MODE=certfiles
VV_CADDYFILE=./caddy/Caddyfile.certfiles
VV_CA_CERT=
```

Defina um responsável e lembrete de renovação antes do vencimento.

---

## 3. Configuração do `.env` e instalação

```bash
cd deploy/intranet
cp .env.example .env
chmod 600 .env
```

Edite `deploy/intranet/.env` preenchendo:
- `VV_APP_IMAGE=vapt-vupt-app:0.3.0` (a versão carregada na etapa 1);
- `VV_APP_ORIGIN=https://estoque.<loja>.internal` e `VV_AUTH_ORIGIN=https://login.<loja>.internal`;
- `VV_LISTEN_IP=192.168.10.10` (IP estático da interface LAN do servidor);
- `VV_TLS_DIR=/etc/vapt-vupt/tls` e `VV_CA_CERT=/etc/vapt-vupt/tls/root.crt`;
- Os 6 segredos individuais (um valor diferente por variável, gerado com `../cloud/ops/gen-secret.sh` e escrito **entre aspas simples**):

```bash
for v in VV_POSTGRES_PASSWORD VV_MIGRATOR_PASSWORD VV_RUNTIME_PASSWORD \
         VV_KEYCLOAK_DB_PASSWORD VV_KEYCLOAK_BOOTSTRAP_PASSWORD VV_OIDC_CLIENT_SECRET; do
  printf "%s='%s'\n" "$v" "$(../cloud/ops/gen-secret.sh)"
done
```

> Guarde uma cópia cifrada de `deploy/intranet/.env` fora do servidor. O `.env` nunca entra no Git.

### Validar e instalar (100% sem WAN)

```bash
cd deploy/intranet
ops/preflight.sh
ops/install.sh
```

O `install.sh` roda o preflight, sobe o PostgreSQL, aplica as migrations com `vv_migrator`, sobe Keycloak (`start`), API e Caddy (`VV_PULL_POLICY=never`), e executa `ops/verify.sh` conferindo:
- banco e API sem porta publicada; Keycloak preso a `127.0.0.1`;
- `/ready` em HTTPS confiável (sem `-k`) + cabeçalho HSTS;
- descoberta OIDC coerente com `VV_AUTH_ORIGIN/realms/vapt` e redirect PKCE S256 para `VV_APP_ORIGIN/auth/callback`;
- `/admin/` respondendo HTTP `404` pela LAN;
- API conectada ao PostgreSQL exclusivamente como `vv_runtime`.

> Se o próprio servidor ainda não tiver o DNS interno configurado para os nomes da loja, você pode validar passando `VV_CURL_RESOLVE="estoque.<loja>.internal:443:127.0.0.1 login.<loja>.internal:443:127.0.0.1" ops/verify.sh`.

---

## 4. Criar empresa e contas nominais (provisionamento explícito)

A instalação começa vazia. Crie cada pessoa no Keycloak local e vincule-a à empresa:

```bash
cd deploy/intranet

# 1. Criar conta do proprietário (gera senha temporária em arquivo chmod 600)
ops/provision.sh create-user \
  --username maria.silva --first-name Maria --last-name Silva \
  --email maria@loja.internal --password-out /tmp/maria.pw
# Anote o campo "subject" retornado (UUID) e entregue a senha com segurança; depois remova /tmp/maria.pw.

# 2. Provisionar a empresa e vincular a proprietária
ops/provision.sh provision-org \
  --name "Mercado da Esquina" --segment market --unit "Loja Centro" \
  --owner-subject <SUBJECT_MARIA>
# Anote o "organizationId" retornado.

# 3. Criar conta do operador e conceder função
ops/provision.sh create-user \
  --username joao.balcao --first-name Joao --last-name Balcao \
  --password-out /tmp/joao.pw
ops/provision.sh grant \
  --org <ORGANIZATION_ID> --subject <SUBJECT_JOAO> --role operator
```

Outras operações administrativas:
- Revogar acesso à empresa: `ops/provision.sh revoke --org <ORG_ID> --subject <SUB>`
- Encerrar sessões imediatamente: `ops/provision.sh revoke-sessions --subject <SUB>`
- Exportar dados da empresa em JSON: `ops/provision.sh export --org <ORG_ID> > empresa.json`

### Endurecer o console administrativo do Keycloak
Acesse localmente no servidor (ou por túnel SSH `ssh -L 8081:127.0.0.1:8081 usuario@192.168.10.10`):
`http://127.0.0.1:8081/admin`
Crie um administrador nominal no realm `master` e desative o usuário temporário `bootstrap-admin`.

---

## 5. Verificação, reinício e retirada de ambiente de ensaio

```bash
cd deploy/intranet

# Verificar estado dos serviços e saúde HTTPS/OIDC/banco
docker compose --env-file .env ps
ops/verify.sh

# Reiniciar todos os serviços preservando os volumes (pgdata e caddy_data)
docker compose --env-file .env restart postgres keycloak app caddy
ops/verify.sh

# Desligamento controlado (mantém os volumes de dados!)
docker compose --env-file .env stop
docker compose --env-file .env start
```

> **Atenção:** `docker compose down -v` **apaga o banco da loja e as contas do Keycloak**. Use `-v` **apenas** em projetos descartáveis de ensaio (como `VV_PROJECT=vv-lan-drill`), nunca no projeto da loja.

---

## 6. Ensaio repetível sem WAN (autonomia local)

Para comprovar a autonomia local em uma máquina com Docker (sem mexer na rede real da loja):

```bash
# Completo (constrói a imagem da aplicação e do cliente virtual, depois roda tudo sem WAN):
bash deploy/intranet/test/drill.sh

# Opcional: testar também o ciclo salvar/carregar pacote offline (.tar.gz + SHA-256):
VV_TEST_BUNDLE=1 bash deploy/intranet/test/drill.sh

# Somente fase offline (usando imagens já construídas/carregadas localmente):
VV_OFFLINE_ONLY=1 VV_DRILL_IMAGE=vapt-vupt-app:intranet-<sha> bash deploy/intranet/test/drill.sh
```

O ensaio executa todos os serviços e dois contêineres clientes independentes em redes Docker `internal: true` (sem rota default / sem WAN), valida controle negativo TLS (cliente sem CA falha), confiança TLS real (Chromium sem `ignoreHTTPSErrors`), login OIDC, cadastro, entrada, consulta pelo segundo cliente em viewport móvel, replay de `eventId`, reconciliação de resposta perdida, conflito de versão entre os dois clientes, RBAC, logout, reinício preservando volumes e ausência de segredos nos logs. Ao final, remove **somente** o projeto descartável `vv-lan-drill`.

---

## 7. Como testar hoje no seu computador e no celular (mesma rede Wi-Fi)

1. Descubra o IP LAN do seu computador (ex.: `ip -4 addr`, suponha `192.168.1.50`).
2. Prepare a imagem uma vez (online): `deploy/intranet/ops/package-images.sh build local-teste`.
3. Gere a CA interna: `deploy/intranet/ops/init-ca.sh --dir /tmp/vv-lan-tls --name "Vapt-Vupt Teste LAN CA"`.
4. Configure dois nomes apontando para `192.168.1.50` no DNS do roteador (ou no `/etc/hosts` do computador + DNS local do roteador para o celular): `estoque.teste.internal` e `login.teste.internal`.
5. Instale `/tmp/vv-lan-tls/root.crt` no computador e no celular (seção 2).
6. Preencha `deploy/intranet/.env` com `VV_LISTEN_IP=192.168.1.50`, `VV_APP_IMAGE=vapt-vupt-app:local-teste`, `VV_APP_ORIGIN=https://estoque.teste.internal`, `VV_AUTH_ORIGIN=https://login.teste.internal`, `VV_TLS_DIR=/tmp/vv-lan-tls`, `VV_CA_CERT=/tmp/vv-lan-tls/root.crt` e os 6 segredos gerados.
7. Rode `cd deploy/intranet && ops/install.sh` e provisione uma massa descartável de teste:
   `ops/provision.sh drill --out /tmp/vv-lan-creds.env`
8. Desconecte o cabo/link de internet do roteador (mantendo o Wi-Fi/LAN ativos):
   - No computador, abra `https://estoque.teste.internal/app`, entre com `gestor.ensaio`, crie um produto e registre uma entrada.
   - No celular (mesmo Wi-Fi), abra `https://estoque.teste.internal/app`, entre com `operador.ensaio` e consulte o mesmo saldo e histórico.
   - No computador, rode `docker compose --env-file .env restart postgres keycloak app caddy` e confirme no celular que a movimentação continua lá uma única vez.
9. Ao terminar o teste descartável, limpe somente o ambiente de teste:
   `docker compose --env-file .env down -v && rm -rf /tmp/vv-lan-tls /tmp/vv-lan-creds.env`
