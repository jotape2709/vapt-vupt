import { test, expect, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { api, assertNoTokensInStorage, signIn, signInOnPage } from './helpers';

/*
 * Fluxo real com Keycloak, API e PostgreSQL do ambiente local (docs/LOCAL-DEV.md), semeado por
 * `npm run seed:local`: Mercado Aurora (ana proprietária, bruno operador, davi consulta) e
 * Adega Vértice (carla proprietária, ana consulta); eva sem acesso. Nada aqui é simulado no
 * servidor: o único artifício é page.route para perder uma resposta ou atrasá-la.
 *
 * Parametrização: E2E_BASE_URL e E2E_AUTH_ORIGIN (padrão http://localhost:8080) preservam o modo
 * de desenvolvimento em localhost e permitem apontar o mesmo fluxo para outro host/HTTPS.
 */
const enabled = !!process.env.E2E_BASE_URL;
test.skip(!enabled, 'E2E_BASE_URL ausente: fluxo real NÃO executado.');
test.describe.configure({ mode: 'serial' });

const run = Date.now().toString(36).toUpperCase();
const product = { name: `Café especial ${run}`, sku: `E2E-${run}` };
const stateFile = process.env.E2E_STATE_FILE ?? join(tmpdir(), 'vv-e2e-real-state.json');
const shots = process.env.E2E_SCREENSHOTS_DIR;
const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: join(shots, name + '.png') }); };

const ids: { aurora?: string; vertice?: string; auroraUnit?: string; verticeUnit?: string; productId?: string } = {};
let ana: Page, bruno: Page;

test('1. login pelo Keycloak e apenas empresas autorizadas', async ({ browser }) => {
 ana = (await signIn(browser, 'ana')).page;
 await expect(ana.locator('.demo-pill')).toHaveText('OPERAÇÃO REAL');
 const options = await ana.getByLabel('Selecionar empresa').locator('option').allTextContents();
 expect(options).toEqual(['Adega Vértice · Consulta', 'Mercado Aurora · Proprietário']);
 // A primeira empresa abre por ordem alfabética (ou a última usada); Ana escolhe o Mercado.
 await ana.getByLabel('Selecionar empresa').selectOption({ label: 'Mercado Aurora · Proprietário' });
 await expect(ana.locator('.topbar')).toContainText('Mercado Aurora');
 const me = (await api(ana, 'GET', '/api/me')).body;
 ids.aurora = me.organizations.find((o: { displayName: string }) => o.displayName.startsWith('Mercado'))?.id;
 ids.vertice = me.organizations.find((o: { displayName: string }) => o.displayName.startsWith('Adega'))?.id;
 ids.auroraUnit = (await api(ana, 'GET', `/api/orgs/${ids.aurora}/context`)).body.unit.id;
 // Nenhum token de autenticação no armazenamento do navegador.
 await assertNoTokensInStorage(ana);
 await shot(ana, '01-ana-overview');
});

test('2. proprietária configura a identidade e a configuração persiste no servidor', async () => {
 const verticeBefore = (await api(ana, 'GET', `/api/orgs/${ids.vertice}/context`)).body.settings;
 await ana.getByRole('button', { name: 'Personalização', exact: true }).click();
 // Logotipo fictício desenhado no próprio navegador (sol nascente "MA"), enviado como PNG real.
 const logo = Buffer.from(await ana.evaluate(async () => {
  const c = new OffscreenCanvas(128, 128); const g = c.getContext('2d')!;
  g.fillStyle = '#0b3aa8'; g.fillRect(0, 0, 128, 128);
  g.fillStyle = '#ffb547'; g.beginPath(); g.arc(64, 84, 40, Math.PI, 0); g.fill();
  g.fillStyle = '#fff'; g.font = 'bold 34px sans-serif'; g.textAlign = 'center'; g.fillText('MA', 64, 120);
  return [...new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer())];
 }));
 await ana.getByLabel(/^Logotipo/).setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: logo });
 await expect(ana.getByRole('img', { name: 'Logotipo em prévia' })).toBeVisible();
 await ana.getByLabel('Página inicial').selectOption('inventory');
 await ana.getByRole('button', { name: 'Salvar personalização' }).click();
 await expect(ana.getByRole('status').filter({ hasText: /Personalização salva no servidor \(versão \d+\)/ })).toBeVisible();
 await shot(ana, '02-ana-settings');
 // Alterar a empresa A não modifica a empresa B (Ana é consulta na Adega e pode ler a configuração dela).
 const vertice = (await api(ana, 'GET', `/api/orgs/${ids.vertice}/context`)).body;
 expect({ version: vertice.settings.version, settings: vertice.settings.settings }).toEqual({ version: verticeBefore.version, settings: verticeBefore.settings });
 expect(vertice.settings.settings.identity.logoAssetId).toBeNull();
 // E a personalização da empresa não é aceita como permissão: Ana segue consulta na Adega.
 expect(vertice.role).toBe('viewer');
 await ana.reload();
 // Abrir o contexto da Adega acima tornou-a a "última empresa usada"; Ana volta ao Mercado.
 await ana.getByLabel('Selecionar empresa').selectOption({ label: 'Mercado Aurora · Proprietário' });
 await expect(ana.locator('.business-box img')).toBeVisible();
 await expect(ana.getByRole('heading', { level: 1, name: 'Estoque' })).toBeVisible();
});

test('3. cadastro pela busca e primeira entrada confirmada pelo servidor', async () => {
 await ana.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.name);
 await ana.getByRole('button', { name: `Cadastrar “${product.name}”` }).click();
 const dialog = ana.getByRole('dialog', { name: 'Novo produto' });
 await dialog.getByLabel('Código interno').fill(product.sku);
 await dialog.getByLabel('Categoria').fill('Mercearia');
 await dialog.getByLabel('Estoque mínimo').fill('10');
 await dialog.getByRole('button', { name: 'Salvar produto' }).click();
 const created = ana.getByRole('status').filter({ hasText: `${product.name} cadastrado com saldo 0 un. Cadastro confirmado pelo servidor.` });
 await expect(created).toBeVisible();
 await created.getByRole('button', { name: 'Registrar entrada' }).click();
 const move = ana.getByRole('dialog', { name: 'Registrar movimentação' });
 await move.getByLabel(/^Quantidade/).fill('12');
 await move.getByRole('button', { name: 'Recebimento de fornecedor' }).click();
 await shot(ana, '03-ana-movement-form');
 await move.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
 const confirmed = ana.getByRole('status').filter({ hasText: 'Entrada confirmada pelo servidor' });
 await expect(confirmed).toContainText(`+12 un de ${product.name}. Saldo 0 → 12 un.`);
 await expect(confirmed).toContainText('por Ana Proprietária');
 await expect(ana.getByRole('row').filter({ hasText: product.sku })).toContainText('12 un');
 await shot(ana, '04-ana-confirmed');
 ids.productId = (await api(ana, 'GET', `/api/orgs/${ids.aurora}/units/${ids.auroraUnit}/stock?q=${product.sku}`)).body.items[0].id;
});

test('4. segunda sessão autorizada vê produto e movimentação; só a própria empresa', async ({ browser }) => {
 bruno = (await signIn(browser, 'bruno')).page;
 await expect(bruno.locator('.topbar')).toContainText('Mercado Aurora');
 expect(await bruno.getByLabel('Selecionar empresa').locator('option').allTextContents()).toEqual(['Mercado Aurora · Operador']);
 await bruno.getByRole('button', { name: /^Movimentações/ }).click();
 await expect(bruno.locator('.movement-list li').filter({ hasText: product.name }).first()).toContainText('Ana Proprietária');
 await bruno.getByRole('button', { name: /^Estoque/ }).click();
 await bruno.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.sku);
 await expect(bruno.getByRole('row').filter({ hasText: product.sku })).toContainText('12 un');
 // Operador movimenta, mas não cadastra nem altera a empresa (o servidor também recusa).
 await bruno.getByRole('button', { name: /^Produtos/ }).click();
 await expect(bruno.getByRole('button', { name: 'Novo produto' })).toHaveCount(0);
 expect((await api(bruno, 'POST', `/api/orgs/${ids.aurora}/products`, { id: crypto.randomUUID(), name: 'Tentativa', sku: 'X-' + run, unit: 'un', minimum: 0, category: 'X' })).status).toBe(403);
 await shot(bruno, '05-bruno-history');
});

test('5. reenviar a mesma operação não duplica o estoque', async () => {
 const stock = async () => (await api(bruno, 'GET', `/api/orgs/${ids.aurora}/units/${ids.auroraUnit}/stock?q=${product.sku}`)).body.items[0];
 const before = await stock();
 const body = { eventId: crypto.randomUUID(), productId: ids.productId, expectedVersion: before.stockVersion, kind: 'issue', quantity: 2, reason: 'Venda no balcão' };
 const first = await api(bruno, 'POST', `/api/orgs/${ids.aurora}/units/${ids.auroraUnit}/movements`, body);
 const again = await api(bruno, 'POST', `/api/orgs/${ids.aurora}/units/${ids.auroraUnit}/movements`, body);
 expect([first.status, first.body.replayed, again.status, again.body.replayed]).toEqual([200, false, 200, true]);
 expect(again.body.movement.eventId).toBe(body.eventId);
 expect((await stock()).quantity).toBe(before.quantity - 2);
 const divergent = await api(bruno, 'POST', `/api/orgs/${ids.aurora}/units/${ids.auroraUnit}/movements`, { ...body, quantity: 3 });
 expect(divergent.status).toBe(409);
});

test('6. servidor rejeita outra organização, mesmo com IDs trocados à mão', async () => {
 expect((await api(bruno, 'GET', `/api/orgs/${ids.vertice}/context`)).status).toBe(403);
 expect((await api(bruno, 'GET', `/api/orgs/${ids.vertice}/units/${ids.auroraUnit}/stock`)).status).toBe(403);
 expect((await api(bruno, 'POST', `/api/orgs/${ids.vertice}/products`, { id: crypto.randomUUID(), name: 'Intruso', sku: 'I-' + run, unit: 'un', minimum: 0, category: 'X' })).status).toBe(403);
 // Sem token CSRF a escrita é recusada mesmo com a sessão válida.
 const noCsrf = await bruno.evaluate(async path => (await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, `/api/orgs/${ids.aurora}/units/${ids.auroraUnit}/movements`);
 expect(noCsrf).toBe(403);
});

test('7. resposta perdida: resultado desconhecido e reconciliação pelo identificador', async () => {
 await bruno.getByRole('button', { name: /^Estoque/ }).click();
 await bruno.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.sku);
 const row = bruno.getByRole('row').filter({ hasText: product.sku });
 await expect(row).toContainText('10 un');
 // O servidor recebe e grava; a resposta é descartada antes de chegar ao navegador.
 await bruno.route('**/units/*/movements', async route => {
  if (route.request().method() !== 'POST') return route.continue();
  await route.fetch();
  await route.abort('connectionreset');
 }, { times: 1 });
 await row.getByRole('button', { name: `Registrar entrada de ${product.name}` }).click();
 const move = bruno.getByRole('dialog', { name: 'Registrar movimentação' });
 await move.getByLabel(/^Quantidade/).fill('5');
 await move.getByLabel('Motivo', { exact: true }).fill('Recebimento parcial');
 await move.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
 await expect(move.getByText('Não sabemos se a operação foi registrada.')).toBeVisible();
 await expect(move.getByLabel(/^Quantidade/)).toHaveAttribute('readonly', '');
 await shot(bruno, '06-bruno-unknown-outcome');
 await move.getByRole('button', { name: 'Verificar registro' }).click();
 await expect(bruno.getByRole('status').filter({ hasText: 'já estava registrada no servidor' })).toContainText('Saldo 10 → 15 un.');
 await expect(row).toContainText('15 un');
});

test('8. duas sessões no mesmo produto: segunda tela atualiza e conflito em formulário aberto orienta revisar o saldo', async () => {
 // A tela de Ana ficou aberta desde o teste 3 (12 un) e já deve refletir automaticamente os 15 un após as movimentações de Bruno.
 const anaRow = ana.getByRole('row').filter({ hasText: product.sku });
 await expect(anaRow).toContainText('15 un', { timeout: 5_000 });
 await anaRow.getByRole('button', { name: `Registrar saída de ${product.name}` }).click();
 const anaMove = ana.getByRole('dialog', { name: 'Registrar movimentação' });
 await anaMove.getByLabel(/^Quantidade/).fill('4');
 await anaMove.getByRole('button', { name: 'Venda no balcão' }).click();
 // Enquanto o formulário de Ana está aberto, Bruno registra no mesmo produto (-1 un -> 14 un).
 const brunoRow = bruno.getByRole('row').filter({ hasText: product.sku });
 await brunoRow.getByRole('button', { name: `Registrar saída de ${product.name}` }).click();
 const brunoMove = bruno.getByRole('dialog', { name: 'Registrar movimentação' });
 await brunoMove.getByLabel(/^Quantidade/).fill('1');
 await brunoMove.getByRole('button', { name: 'Consumo interno' }).click();
 await brunoMove.getByRole('button', { name: 'Registrar saída', exact: true }).click();
 await expect(bruno.getByRole('status').filter({ hasText: 'Saída confirmada pelo servidor' })).toBeVisible();
 // Aguarda um ciclo da sincronização leve: o formulário aberto de Ana deve permanecer preservado.
 await ana.waitForTimeout(2300);
 await expect(anaMove).toBeVisible();
 await expect(anaMove.getByLabel(/^Quantidade/)).toHaveValue('4');
 await expect(anaMove.getByLabel('Motivo', { exact: true })).toHaveValue('Venda no balcão');
 await anaMove.getByRole('button', { name: 'Registrar saída', exact: true }).click();
 await expect(anaMove.getByRole('alert').filter({ hasText: 'O saldo deste produto mudou' })).toContainText('Saldo atual: 14 un');
 await expect(anaMove.locator('.balance-preview')).toContainText('Saldo atual14 un');
 await shot(ana, '07-ana-conflict');
 await anaMove.getByRole('button', { name: 'Registrar saída', exact: true }).click();
 await expect(ana.getByRole('status').filter({ hasText: 'Saída confirmada pelo servidor' })).toContainText('Saldo 14 → 10 un.');
});

test('8b. atualização automática em segunda tela aberta (<=5s sem F5), preservando busca/filtro/foco e reconexão', async () => {
 // Bruno mantém o estoque aberto com busca, filtro e foco ativos antes da movimentação de Ana.
 const brunoSearch = bruno.getByRole('searchbox', { name: 'Buscar produto' });
 await bruno.getByRole('button', { name: /^Estoque/ }).click();
 await brunoSearch.fill(product.sku);
 await bruno.getByRole('button', { name: /^Suficiente/ }).click();
 const brunoRow = bruno.getByRole('row').filter({ hasText: product.sku });
 await expect(brunoRow).toContainText('10 un', { timeout: 5_000 });
 await brunoSearch.focus();

 // Ana confirma entrada (+2 un -> 12 un) em outra sessão independente.
 const anaRow = ana.getByRole('row').filter({ hasText: product.sku });
 await expect(anaRow).toContainText('10 un');
 await anaRow.getByRole('button', { name: `Registrar entrada de ${product.name}` }).click();
 const anaMove = ana.getByRole('dialog', { name: 'Registrar movimentação' });
 await anaMove.getByLabel(/^Quantidade/).fill('2');
 await anaMove.getByLabel('Motivo', { exact: true }).fill('Entrada refletida sem F5');
 await anaMove.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
 await expect(ana.getByRole('status').filter({ hasText: 'Entrada confirmada pelo servidor' })).toContainText('Saldo 10 → 12 un.');
 const confirmedAt = Date.now();

 // Segunda tela (Bruno) atualiza automaticamente sem F5 dentro de 5 s preservando busca, filtro e foco.
 await expect(brunoRow).toContainText('12 un', { timeout: 5_000 });
 const elapsedMs = Math.max(0, Date.now() - confirmedAt);
 expect(elapsedMs).toBeLessThanOrEqual(5_000);
 await expect(brunoSearch).toHaveValue(product.sku);
 await expect(bruno.getByRole('button', { name: /^Suficiente/ })).toHaveAttribute('aria-pressed', 'true');
 expect(await bruno.evaluate(() => document.activeElement?.getAttribute('type'))).toBe('search');
 console.log(`  ✓ Atualização automática sem F5 (dev e2e-real): 10 un → 12 un em ${elapsedMs} ms (meta <= 5000 ms)`);

 // Simula queda de conexão em Bruno: tabela permanece visível com aviso; após reconectar consulta novamente e traz o novo saldo.
 await bruno.route('**/units/*/freshness', route => route.abort('failed'));
 await expect(bruno.locator('.sync-banner')).toContainText('Sem conexão com o servidor.', { timeout: 6_000 });
 await expect(brunoRow).toContainText('12 un');
 await expect(brunoSearch).toHaveValue(product.sku);

 // Enquanto Bruno está desconectado, Ana registra saída (-2 un -> 10 un).
 await anaRow.getByRole('button', { name: `Registrar saída de ${product.name}` }).click();
 const anaIssue = ana.getByRole('dialog', { name: 'Registrar movimentação' });
 await anaIssue.getByLabel(/^Quantidade/).fill('2');
 await anaIssue.getByLabel('Motivo', { exact: true }).fill('Saída durante queda de rede');
 await anaIssue.getByRole('button', { name: 'Registrar saída', exact: true }).click();
 await expect(ana.getByRole('status').filter({ hasText: 'Saída confirmada pelo servidor' })).toContainText('Saldo 12 → 10 un.');

 // Conexão de Bruno volta: consulta imediatamente o servidor e exibe 10 un sem F5.
 await bruno.unroute('**/units/*/freshness');
 await bruno.evaluate(() => window.dispatchEvent(new Event('online')));
 await expect(bruno.locator('.sync-banner')).toHaveCount(0, { timeout: 5_000 });
 await expect(brunoRow).toContainText('10 un', { timeout: 5_000 });
 await expect(brunoSearch).toHaveValue(product.sku);
});

test('8c. atualização recebida durante paginação é aplicada ao concluir, sem F5 e sem outro lançamento', async () => {
 // Cria 50 itens auxiliares + 1 item alvo (ZZZ...) na página 2 (> 50 produtos por página).
 const zzzName = `ZZZ Produto Paginado ${run}`;
 const zzzSku = `ZZZ-${run}`;
 const fillerIds: string[] = [];
 const adminUrl = process.env.E2E_ADMIN_DATABASE_URL;
 if (adminUrl) {
  const pool = new Pool({ connectionString: adminUrl, max: 1 });
  const db = await pool.connect();
  try {
   await db.query('BEGIN');
   await db.query("SELECT set_config('app.org_id', $1, true)", [ids.aurora]);
   for (let i = 1; i <= 50; i++) {
    const n = String(i).padStart(2, '0');
    const id = crypto.randomUUID();
    await db.query(
     'INSERT INTO products(organization_id, id, name, sku, unit, minimum, quantity, category) VALUES($1,$2,$3,$4,$5,$6,0,$7)',
     [ids.aurora, id, `Item Paginação ${run} ${n}`, `PAG-${run}-${n}`, 'un', 0, 'Paginação']
    );
    await db.query(
     'INSERT INTO stock_levels(organization_id, unit_id, product_id) VALUES($1,$2,$3)',
     [ids.aurora, ids.auroraUnit, id]
    );
    fillerIds.push(id);
   }
   await db.query('COMMIT');
  } finally {
   db.release();
   await pool.end();
  }
 } else {
  for (let i = 1; i <= 50; i++) {
   const n = String(i).padStart(2, '0');
   const created = await api(ana, 'POST', `/api/orgs/${ids.aurora}/products`, {
    id: crypto.randomUUID(), name: `Item Paginação ${run} ${n}`, sku: `PAG-${run}-${n}`, unit: 'un', minimum: 0, category: 'Paginação'
   });
   expect(created.status).toBe(201);
   fillerIds.push(created.body.id);
  }
 }
 const zzzCreated = await api(ana, 'POST', `/api/orgs/${ids.aurora}/products`, {
  id: crypto.randomUUID(), name: zzzName, sku: zzzSku, unit: 'un', minimum: 0, category: 'Paginação'
 });
 expect(zzzCreated.status).toBe(201);
 const zzzId: string = zzzCreated.body.id;

 // Sessão 2 (Bruno) mostra a página 1 (50 produtos) com o botão "Carregar mais produtos" visível.
 await bruno.getByRole('button', { name: /^Estoque/ }).click();
 const brunoSearch = bruno.getByRole('searchbox', { name: 'Buscar produto' });
 await brunoSearch.fill('');
 await bruno.getByRole('button', { name: /^Todos/ }).click();
 const loadMoreBtn = bruno.getByRole('button', { name: 'Carregar mais produtos' });
 await expect(loadMoreBtn).toBeVisible({ timeout: 5_000 });
 await expect(bruno.getByRole('row').filter({ hasText: zzzSku })).toHaveCount(0);

 // Intercepta a paginação de Bruno: captura a página 2 ainda com 0 un e segura a resposta em voo
 // até que Ana conclua UMA única entrada (+9 un) e o freshness de Bruno já tenha visto o novo evento.
 let page2InFlightResolve!: () => void;
 const page2InFlight = new Promise<void>(r => { page2InFlightResolve = r; });
 let releasePage2Resolve!: () => void;
 const releasePage2 = new Promise<void>(r => { releasePage2Resolve = r; });
 let freshnessSeenResolve!: () => void;
 const freshnessSeen = new Promise<void>(r => { freshnessSeenResolve = r; });
 let singleEventId: string | null = null;
 const observedEventIds = new Set<string>();

 let interceptedPage2 = false;
 await bruno.route('**/units/*/stock*', async route => {
  if (interceptedPage2 || !route.request().url().includes('cursor=')) return route.continue();
  interceptedPage2 = true;
  const stalePage2 = await route.fetch();
  page2InFlightResolve();
  await releasePage2;
  await route.fulfill({ response: stalePage2 });
 });

 await bruno.route('**/units/*/freshness*', async route => {
  const res = await route.fetch();
  const body = await res.json().catch(() => null) as { latestEventId?: string | null } | null;
  await route.fulfill({ response: res });
  if (body?.latestEventId) {
   observedEventIds.add(body.latestEventId);
   if (singleEventId && observedEventIds.has(singleEventId)) freshnessSeenResolve();
  }
 });

 try {
  // Bruno inicia a paginação (loadingMore = true)
  await loadMoreBtn.click();
  await page2InFlight;
  await expect(bruno.getByRole('button', { name: 'Carregando…' })).toBeVisible();

  // Enquanto Bruno pagina, Ana registra UMA única entrada (+9 un) no item da página 2
  let postedEventId: string | null = null;
  await ana.route('**/units/*/movements', async route => {
   if (!postedEventId && route.request().method() === 'POST') {
    postedEventId = JSON.parse(route.request().postData() ?? '{}').eventId ?? null;
   }
   await route.continue();
  });

  await ana.getByRole('button', { name: /^Estoque/ }).click();
  await ana.getByRole('searchbox', { name: 'Buscar produto' }).fill(zzzSku);
  const anaZzzRow = ana.getByRole('row').filter({ hasText: zzzSku });
  await expect(anaZzzRow).toContainText('0 un');
  await anaZzzRow.getByRole('button', { name: `Registrar entrada de ${zzzName}` }).click();
  const move = ana.getByRole('dialog', { name: 'Registrar movimentação' });
  await move.getByLabel(/^Quantidade/).fill('9');
  await move.getByLabel('Motivo', { exact: true }).fill('Entrada única durante paginação');
  await move.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
  await expect(ana.getByRole('status').filter({ hasText: 'Entrada confirmada pelo servidor' })).toContainText('Saldo 0 → 9 un.');
  await ana.unroute('**/units/*/movements');
  expect(postedEventId).toBeTruthy();
  singleEventId = postedEventId;
  if (observedEventIds.has(singleEventId!)) freshnessSeenResolve();

  // Garante que a revisão nova chegou em Bruno ANTES de a página 2 terminar (ainda em loadingMore=true)
  await Promise.race([
   freshnessSeen,
   new Promise((_, reject) => setTimeout(() => reject(new Error('freshness de Bruno não recebeu o novo evento durante loadMore')), 8_000))
  ]);
  await expect(bruno.getByRole('button', { name: 'Carregando…' })).toBeVisible();
  await bruno.waitForTimeout(200);

  // Solta a resposta atrasada da página 2 (com 0 un): usePaged deve aplicar a revalidação pendente
  // imediatamente ao concluir a paginação, sem F5 e sem precisar de outro lançamento!
  releasePage2Resolve();
  const brunoZzzRow = bruno.getByRole('row').filter({ hasText: zzzSku });
  await expect(brunoZzzRow).toContainText('9 un', { timeout: 5_000 });
  expect(await bruno.locator('tbody tr').count()).toBeGreaterThan(50);

  // Confirma no servidor que houve exatamente 1 única movimentação neste produto
  const zzzHist = (await api(ana, 'GET', `/api/orgs/${ids.aurora}/units/${ids.auroraUnit}/movements?productId=${zzzId}`)).body.items;
  expect(zzzHist.length).toBe(1);
  expect(zzzHist[0].eventId).toBe(singleEventId);
  console.log(`  ✓ Atualização durante paginação sem F5 (dev e2e-real): página 2 exibiu 9 un após 1 única movimentação (${fillerIds.length + 1} itens paginados)`);
 } finally {
  releasePage2Resolve();
  await bruno.unrouteAll({ behavior: 'ignoreErrors' });
 }
});

test('9. troca de empresa descarta respostas atrasadas da empresa anterior', async () => {
 await ana.route(`**/api/orgs/${ids.aurora}/units/*/stock*`, async route => { await new Promise(r => setTimeout(r, 2500)); await route.continue().catch(() => undefined); });
 await ana.route(`**/api/orgs/${ids.aurora}/units/*/freshness*`, async route => { await new Promise(r => setTimeout(r, 2500)); await route.continue().catch(() => undefined); });
 await ana.getByRole('button', { name: /^Produtos/ }).click();
 await ana.getByLabel('Selecionar empresa').selectOption(ids.vertice!);
 await expect(ana.locator('.topbar')).toContainText('Adega Vértice');
 await ana.waitForTimeout(3500);
 await expect(ana.locator('.topbar')).toContainText('Adega Vértice');
 await expect(ana.getByText(product.sku)).toHaveCount(0);
 await expect(ana.locator('.workspace')).toHaveAttribute('data-accent', 'navy');
 // Ana é só Consulta na Adega: sem ações de escrita.
 await expect(ana.getByRole('button', { name: 'Registrar movimentação' })).toHaveCount(0);
 await shot(ana, '08-ana-vertice-viewer');
 await ana.unrouteAll({ behavior: 'ignoreErrors' });
});

test('10. outra empresa com identidade própria; conta sem empresa não acessa nada', async ({ browser }) => {
 const carla = (await signIn(browser, 'carla')).page;
 await expect(carla.locator('.topbar')).toContainText('Adega Vértice');
 expect(await carla.getByLabel('Selecionar empresa').locator('option').allTextContents()).toEqual(['Adega Vértice · Proprietário']);
 await expect(carla.locator('.workspace')).toHaveClass(/dark/);
 await expect(carla.getByText(product.sku)).toHaveCount(0);
 expect((await api(carla, 'GET', `/api/orgs/${ids.aurora}/movements/${crypto.randomUUID()}`)).status).toBe(403);
 await shot(carla, '09-carla-vertice');
 const eva = (await signIn(browser, 'eva')).page;
 await expect(eva.getByRole('heading', { name: 'Sua conta ainda não tem acesso a uma empresa' })).toBeVisible();
 await expect(eva.locator('.identity-box')).toContainText('a0000000-0000-4000-8000-0000000000e5');
 await shot(eva, '10-eva-no-access');
});

test('10b. celular: operador consulta e abre o registro em 390 px sem rolagem horizontal', async ({ browser }) => {
 const { context, page } = await signIn(browser, 'bruno', undefined, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
 await expect(page.locator('.topbar')).toContainText('Mercado Aurora');
 const overflow = () => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
 expect(await overflow()).toBe(false);
 await page.getByRole('button', { name: 'Registrar movimentação', exact: true }).first().click();
 const dialog = page.getByRole('dialog', { name: 'Registrar movimentação' });
 await expect(dialog).toBeVisible();
 expect(await overflow()).toBe(false);
 await shot(page, '10b-bruno-mobile-form');
 await page.keyboard.press('Escape');
 await expect(dialog).not.toBeVisible();
 await context.close();
});

test('10c. retomada após fechar a aba: entrada gravada com resposta perdida mostra comprovante sem duplicar', async ({ browser }) => {
 const { context, page } = await signIn(browser, 'ana');
 try {
  await page.getByLabel('Selecionar empresa').selectOption({ label: 'Mercado Aurora · Proprietário' });
  await expect(page.locator('.topbar')).toContainText('Mercado Aurora');
  await page.getByRole('button', { name: /^Estoque/ }).click();
  await page.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.sku);
  const row = page.getByRole('row').filter({ hasText: product.sku });
  await expect(row).toContainText('10 un');

  // O servidor recebe e grava (+3 un -> 13 un), mas a resposta se perde antes de chegar ao navegador.
  let sentPayload: Record<string, unknown> | null = null;
  await page.route('**/units/*/movements', async route => {
   if (route.request().method() !== 'POST') return route.continue();
   sentPayload = JSON.parse(route.request().postData() ?? '{}');
   await route.fetch();
   await route.abort('connectionreset');
  }, { times: 1 });

  await row.getByRole('button', { name: `Registrar entrada de ${product.name}` }).click();
  const move = page.getByRole('dialog', { name: 'Registrar movimentação' });
  await move.getByLabel(/^Quantidade/).fill('3');
  await move.getByLabel('Motivo', { exact: true }).fill('Entrada com aba fechada');
  await move.getByRole('button', { name: 'Registrar entrada', exact: true }).click();

  await expect(move.getByText('Não sabemos se a operação foi registrada.')).toBeVisible();
  expect(sentPayload).not.toBeNull();
  const eventId = String(sentPayload!.eventId);
  await expect(move.locator('code')).toHaveText(eventId);
  await assertNoTokensInStorage(page);

  // Operadora fecha a aba sem clicar em Verificar e abre o sistema em uma nova aba.
  await page.close();
  const reopened = await context.newPage();
  await reopened.goto('/app');
  await expect(reopened.locator('.topbar')).toContainText('Mercado Aurora');

  const recovery = reopened.getByRole('region', { name: 'Conferir movimentação' });
  await expect(recovery).toBeVisible();
  await expect(recovery.getByText('Comprovante de movimentação')).toBeVisible();
  await expect(recovery).toContainText('Esta movimentação já foi gravada no servidor. O saldo não foi alterado de novo.');
  await expect(recovery).toContainText('Saldo 10 → 13 un');
  await expect(recovery).toContainText('Ana Proprietária');
  await expect(recovery.locator('code')).toHaveText(eventId);
  await shot(reopened, '10c-ana-reopen-comprovante');
  await reopened.setViewportSize({ width: 390, height: 844 });
  expect(await reopened.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
  await reopened.setViewportSize({ width: 1280, height: 720 });

  await recovery.getByRole('button', { name: 'Fechar comprovante' }).click();
  await expect(recovery).toHaveCount(0);
  const pendingLeft = await reopened.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('vv.pending_move.')));
  expect(pendingLeft).toEqual([]);

  await reopened.getByRole('button', { name: /^Estoque/ }).click();
  await reopened.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.sku);
  await expect(reopened.getByRole('row').filter({ hasText: product.sku })).toContainText('13 un');
  await assertNoTokensInStorage(reopened);
 } finally {
  await context.close();
 }
});

test('10d. pendente de conferência (404), isolamento em computador compartilhado e reenvio sem duplicar saldo', async ({ browser }) => {
 const { context, page } = await signIn(browser, 'ana');
 try {
  await expect(page.locator('.topbar')).toContainText('Mercado Aurora');
  await page.getByRole('button', { name: /^Estoque/ }).click();
  await page.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.sku);
  const row = page.getByRole('row').filter({ hasText: product.sku });
  await expect(row).toContainText('13 un');

  // A requisição falha ANTES de chegar ao servidor: nenhum registro no banco ainda.
  let firstPayload: Record<string, unknown> | null = null;
  await page.route('**/units/*/movements', async route => {
   if (route.request().method() !== 'POST') return route.continue();
   firstPayload = JSON.parse(route.request().postData() ?? '{}');
   await route.abort('failed');
  }, { times: 1 });

  await row.getByRole('button', { name: `Registrar entrada de ${product.name}` }).click();
  const move = page.getByRole('dialog', { name: 'Registrar movimentação' });
  await move.getByLabel(/^Quantidade/).fill('4');
  await move.getByLabel('Motivo', { exact: true }).fill('Reenvio sem duplicar');
  await move.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
  await expect(move.getByText('Não sabemos se a operação foi registrada.')).toBeVisible();
  expect(firstPayload).not.toBeNull();
  const eventId = String(firstPayload!.eventId);
  await expect(move.locator('code')).toHaveText(eventId);

  // Recarrega a página: servidor devolve 404 e a tela mantém como Pendente de conferência.
  await page.reload();
  const recovery = page.getByRole('region', { name: 'Conferir movimentação' });
  await expect(recovery).toBeVisible();
  await expect(recovery).toContainText('Pendente de conferência: esta movimentação ainda não aparece no servidor.');
  await expect(recovery.locator('code')).toHaveText(eventId);
  await expect(recovery.getByRole('button', { name: 'Conferir movimentação' })).toBeVisible();
  await expect(recovery.getByRole('button', { name: 'Reenviar o mesmo registro' })).toBeVisible();
  await shot(page, '10d-ana-pending-404');

  // Impede iniciar outra movimentação enquanto a pendência da unidade não foi resolvida.
  await page.getByRole('button', { name: 'Registrar movimentação', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Registrar movimentação' })).toHaveCount(0);
  await expect(page.getByRole('alert').filter({ hasText: 'Há uma movimentação pendente de conferência nesta unidade.' })).toBeVisible();

  // Isolamento por empresa: ao trocar para a Adega Vértice, a pendência do Mercado Aurora não aparece.
  await page.getByLabel('Selecionar empresa').selectOption({ label: 'Adega Vértice · Consulta' });
  await expect(page.locator('.topbar')).toContainText('Adega Vértice');
  await expect(page.getByRole('region', { name: 'Conferir movimentação' })).toHaveCount(0);
  await page.getByLabel('Selecionar empresa').selectOption({ label: 'Mercado Aurora · Proprietário' });
  await expect(recovery).toContainText('Pendente de conferência: esta movimentação ainda não aparece no servidor.');

  // Computador compartilhado: Ana sai e Bruno entra no MESMO navegador (mesmo localStorage).
  await page.getByRole('button', { name: 'Sair' }).click();
  await page.waitForURL(/\/app\?signed_out=1/);
  await signInOnPage(page, 'bruno');
  await expect(page.locator('.topbar')).toContainText('Mercado Aurora');
  await expect(page.getByRole('region', { name: 'Conferir movimentação' })).toHaveCount(0);
  await assertNoTokensInStorage(page);
  await page.getByRole('button', { name: 'Sair' }).click();
  await page.waitForURL(/\/app\?signed_out=1/);

  // Ana entra novamente no mesmo navegador: recupera a pendência com o mesmo eventId e conteúdo original.
  await signInOnPage(page, 'ana');
  await expect(page.locator('.topbar')).toContainText('Mercado Aurora');
  await expect(recovery).toBeVisible();
  await expect(recovery).toContainText('Pendente de conferência: esta movimentação ainda não aparece no servidor.');
  await expect(recovery.locator('code')).toHaveText(eventId);

  // Reenvio 1: chega ao servidor (+4 un -> 17 un), mas a resposta se perde de novo.
  // Reenvio 2: envia o MESMO eventId e conteúdo original; o servidor devolve replayed=true sem duplicar saldo.
  const resentPayloads: Record<string, unknown>[] = [];
  let resendCalls = 0;
  await page.route('**/units/*/movements', async route => {
   if (route.request().method() !== 'POST') return route.continue();
   resendCalls++;
   resentPayloads.push(JSON.parse(route.request().postData() ?? '{}'));
   if (resendCalls === 1) {
    await route.fetch();
    await route.abort('connectionreset');
    return;
   }
   await route.continue();
  });

  await recovery.getByRole('button', { name: 'Reenviar o mesmo registro' }).click();
  await expect(recovery).toContainText('Sem conexão com o servidor.');
  await expect(recovery).toContainText('Pendente de conferência: esta movimentação ainda não aparece no servidor.');
  await expect(recovery.locator('code')).toHaveText(eventId);

  await recovery.getByRole('button', { name: 'Reenviar o mesmo registro' }).click();
  await expect(recovery.getByText('Comprovante de movimentação')).toBeVisible();
  await expect(recovery).toContainText('Esta movimentação já foi gravada no servidor. O saldo não foi alterado de novo.');
  await expect(recovery).toContainText('Saldo 13 → 17 un');
  await expect(recovery.locator('code')).toHaveText(eventId);

  expect(resentPayloads.length).toBe(2);
  expect(resentPayloads[0]).toEqual(firstPayload);
  expect(resentPayloads[1]).toEqual(firstPayload);

  // Confirma saldo final único (17 un, não 21 un) e exatamente 1 registro para este eventId no servidor.
  await page.getByRole('button', { name: /^Estoque/ }).click();
  await page.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.sku);
  await expect(page.getByRole('row').filter({ hasText: product.sku })).toContainText('17 un');
  const hist = (await api(page, 'GET', `/api/orgs/${ids.aurora}/units/${ids.auroraUnit}/movements?productId=${ids.productId}`)).body.items;
  expect(hist.length).toBe(9);
  expect(hist.filter((m: { eventId: string }) => m.eventId === eventId).length).toBe(1);
 } finally {
  await context.close();
 }
});

test('11. sessão expirada descarta os dados; logout encerra no servidor e no provedor', async () => {
 const adminUrl = process.env.E2E_ADMIN_DATABASE_URL;
 if (adminUrl) {
  const pool = new Pool({ connectionString: adminUrl, max: 1 });
  try { await pool.query("UPDATE sessions SET idle_expires_at=now() - interval '1 second' WHERE subject=$1 AND revoked_at IS NULL", ['a0000000-0000-4000-8000-0000000000b2']); }
  finally { await pool.end(); }
  const navBtn = bruno.getByRole('button', { name: /^Movimentações/ });
  if (await navBtn.isVisible()) await navBtn.click().catch(() => undefined);
  await expect(bruno.getByRole('heading', { name: 'Sua sessão terminou' })).toBeVisible();
  await shot(bruno, '11-bruno-expired');
 } else test.info().annotations.push({ type: 'não executado', description: 'expiração: E2E_ADMIN_DATABASE_URL ausente' });

 await ana.getByRole('button', { name: 'Sair' }).click();
 await ana.waitForURL(/\/app\?signed_out=1/);
 await expect(ana.getByText('Você saiu.')).toBeVisible();
 expect((await ana.evaluate(async () => (await fetch('/api/session')).status))).toBe(401);
 // A sessão do provedor também terminou: entrar de novo pede a senha.
 await ana.getByRole('button', { name: 'Entrar com a conta da empresa' }).click();
 await expect(ana.locator('#password')).toBeVisible();

 const balance = 17;
 writeFileSync(stateFile, JSON.stringify({ sku: product.sku, name: product.name, balance, expectedMovements: 9, aurora: ids.aurora, unit: ids.auroraUnit }));
});
