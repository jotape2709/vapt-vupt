import { test, expect } from '@playwright/test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { api, assertNoTokensInStorage, signIn, signInOnPage } from './helpers';

/*
 * Ensaio de intranet autônoma (Entrega A) com dois clientes virtuais em contêineres/redes
 * independentes e SEM acesso à internet (deploy/intranet/test/drill.sh).
 *
 * Nunca usa ignoreHTTPSErrors: a confiança TLS precisa vir da CA interna instalada no SO/NSS
 * do cliente. O papel 'untrusted-tls' comprova que um cliente sem a CA falha no handshake TLS.
 */
const role = process.env.E2E_INTRANET_ROLE;
const baseUrl = process.env.E2E_BASE_URL;
test.skip(!role || !baseUrl, 'E2E_INTRANET_ROLE ou E2E_BASE_URL ausente: ensaio intranet NÃO executado.');

const syncDir = process.env.E2E_SYNC_DIR || '/tmp';
const shotsDir = process.env.E2E_SCREENSHOTS_DIR;
const shot = async (page: import('@playwright/test').Page, name: string) => {
 if (shotsDir) await page.screenshot({ path: join(shotsDir, name + '.png') });
};

async function waitForFile(path: string, timeoutMs = 120_000, pollMs = 100) {
 const deadline = Date.now() + timeoutMs;
 while (!existsSync(path)) {
  if (Date.now() > deadline) throw new Error(`Timeout aguardando arquivo de sincronização: ${path}`);
  await new Promise(r => setTimeout(r, pollMs));
 }
}

type Step1State = {
 sku: string;
 name: string;
 orgId: string;
 orgName: string;
 unitId: string;
 productId: string;
 expectedBalance: number;
 receiptEventId: string;
 replayEventId: string;
 reconciledEventId: string;
};

type FinalState = {
 sku: string;
 name: string;
 orgId: string;
 orgName: string;
 unitId: string;
 productId: string;
 finalBalance: number;
 expectedMovements: number;
 eventIds: string[];
};

test.describe('intranet sem WAN (clientes independentes e TLS confiável)', () => {
 test.setTimeout(180_000);

 test('untrusted-tls: navegador sem a CA interna recusa o certificado', async ({ browser }) => {
  test.skip(role !== 'untrusted-tls');
  const context = await browser.newContext(); // ignoreHTTPSErrors = false (padrão estrito)
  const page = await context.newPage();
  let err: Error | null = null;
  try {
   await page.goto('/app', { timeout: 15_000 });
  } catch (e) {
   err = e instanceof Error ? e : new Error(String(e));
  } finally {
   await context.close();
  }
  expect(err, 'navegador sem a CA instalada deveria recusar o TLS').not.toBeNull();
  expect(err!.message).toMatch(/ERR_CERT|SSL|certificate|TLS/i);
 });

 test('client-a: login HTTPS, cadastro, entrada, replay eventId, reconciliação, conflito com client-b e logout', async ({ browser }) => {
  test.skip(role !== 'client-a');
  const ownerUser = process.env.E2E_OWNER_USER!;
  const ownerPassword = process.env.E2E_OWNER_PASSWORD!;
  const operatorUser = process.env.E2E_OPERATOR_USER!;
  const operatorPassword = process.env.E2E_OPERATOR_PASSWORD!;
  const run = process.env.E2E_RUN_ID || Date.now().toString(36).toUpperCase();
  const product = { name: `Café Intranet ${run}`, sku: `LAN-${run}` };

  const { context, page: initialPage, first } = await signIn(browser, ownerUser, ownerPassword, {
   viewport: { width: 1440, height: 1000 },
   locale: 'pt-BR'
  });
  let page = initialPage;

  try {
   // 1. Confiança TLS efetiva (sem ignoreHTTPSErrors), HSTS e cookie __Host-
   expect(first?.headers()['strict-transport-security'] ?? '').toMatch(/max-age=\d+/);
   await expect(page.locator('.demo-pill')).toHaveText('OPERAÇÃO REAL');
   const cookies = await context.cookies(baseUrl!);
   const sessionCookie = cookies.find(c => c.name === '__Host-vv_session');
   expect(sessionCookie?.secure).toBe(true);
   expect(sessionCookie?.httpOnly).toBe(true);
   expect(sessionCookie?.sameSite).toBe('Lax');
   await assertNoTokensInStorage(page);

   const me = (await api(page, 'GET', '/api/me')).body;
   expect(me.organizations.length).toBeGreaterThanOrEqual(1);
   const org = me.organizations[0];
   const ctxBody = (await api(page, 'GET', `/api/orgs/${org.id}/context`)).body;
   const unitId: string = ctxBody.unit.id;

   // 2. Cadastro de produto com saldo zero e primeira entrada (+12 un) via interface
   await page.getByRole('button', { name: /^Estoque/ }).click();
   await page.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.name);
   await page.getByRole('button', { name: `Cadastrar “${product.name}”` }).click();
   const prodDialog = page.getByRole('dialog', { name: 'Novo produto' });
   await prodDialog.getByLabel('Código interno').fill(product.sku);
   await prodDialog.getByLabel('Categoria').fill('Mercearia');
   await prodDialog.getByLabel('Estoque mínimo').fill('10');
   await prodDialog.getByRole('button', { name: 'Salvar produto' }).click();
   const created = page.getByRole('status').filter({ hasText: `${product.name} cadastrado com saldo 0 un. Cadastro confirmado pelo servidor.` });
   await expect(created).toBeVisible();
   await created.getByRole('button', { name: 'Registrar entrada' }).click();

   const moveDialog = page.getByRole('dialog', { name: 'Registrar movimentação' });
   await moveDialog.getByLabel(/^Quantidade/).fill('12');
   await moveDialog.getByRole('button', { name: 'Recebimento de fornecedor' }).click();
   await moveDialog.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
   const confirmed = page.getByRole('status').filter({ hasText: 'Entrada confirmada pelo servidor' });
   await expect(confirmed).toContainText(`+12 un de ${product.name}. Saldo 0 → 12 un.`);
   await expect(confirmed).toContainText('por Gestor Ensaio');
   await expect(page.getByRole('row').filter({ hasText: product.sku })).toContainText('12 un');
   await shot(page, 'intranet-01-client-a-receipt');

   const stockItem = () => api(page, 'GET', `/api/orgs/${org.id}/units/${unitId}/stock?q=${encodeURIComponent(product.sku)}`).then(r => r.body.items[0]);
   const itemAfterReceipt = await stockItem();
   const productId: string = itemAfterReceipt.id;
   const histAfterReceipt = (await api(page, 'GET', `/api/orgs/${org.id}/units/${unitId}/movements?productId=${productId}`)).body.items;
   const receiptEventId: string = histAfterReceipt[0].eventId;

   // 3. Idempotência por eventId (repetição idêntica devolve o mesmo evento sem duplicar; divergente dá 409)
   const replayEventId = crypto.randomUUID();
   const replayBody = { eventId: replayEventId, productId, expectedVersion: itemAfterReceipt.stockVersion, kind: 'issue', quantity: 2, reason: 'Saída repetida (ensaio LAN)' };
   const firstMove = await api(page, 'POST', `/api/orgs/${org.id}/units/${unitId}/movements`, replayBody);
   const secondMove = await api(page, 'POST', `/api/orgs/${org.id}/units/${unitId}/movements`, replayBody);
   expect([firstMove.status, firstMove.body.replayed, secondMove.status, secondMove.body.replayed]).toEqual([200, false, 200, true]);
   expect(secondMove.body.movement.eventId).toBe(replayEventId);
   expect((await stockItem()).quantity).toBe(10);
   const divergent = await api(page, 'POST', `/api/orgs/${org.id}/units/${unitId}/movements`, { ...replayBody, quantity: 3 });
   expect(divergent.status).toBe(409);

   // 4. Resposta perdida após commit e reconciliação pelo identificador na interface (+5 un -> 15 un)
   await page.reload();
   await page.getByRole('button', { name: /^Estoque/ }).click();
   await page.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.sku);
   const row = page.getByRole('row').filter({ hasText: product.sku });
   await expect(row).toContainText('10 un');

   await page.route('**/units/*/movements', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fetch();
    await route.abort('connectionreset');
   }, { times: 1 });
   await row.getByRole('button', { name: `Registrar entrada de ${product.name}` }).click();
   const lostMove = page.getByRole('dialog', { name: 'Registrar movimentação' });
   await lostMove.getByLabel(/^Quantidade/).fill('5');
   await lostMove.getByLabel('Motivo', { exact: true }).fill('Recebimento com resposta perdida');
   await lostMove.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
   await expect(lostMove.getByText('Não sabemos se a operação foi registrada.')).toBeVisible();
   await expect(lostMove.getByLabel(/^Quantidade/)).toHaveAttribute('readonly', '');
   await lostMove.getByRole('button', { name: 'Verificar registro' }).click();
   await expect(page.getByRole('status').filter({ hasText: 'já estava registrada no servidor' })).toContainText('Saldo 10 → 15 un.');
   await expect(row).toContainText('15 un');

   const hist3 = (await api(page, 'GET', `/api/orgs/${org.id}/units/${unitId}/movements?productId=${productId}`)).body.items;
   expect(hist3.length).toBe(3);
   const reconciledEventId: string = hist3[0].eventId;

   // Sinaliza ao Cliente B (outro contêiner na LAN) para consultar o estoque e o histórico
   const step1: Step1State = {
    sku: product.sku, name: product.name, orgId: org.id, orgName: org.displayName, unitId,
    productId, expectedBalance: 15, receiptEventId, replayEventId, reconciledEventId
   };
   writeFileSync(join(syncDir, 'step1-ready.json'), JSON.stringify(step1));

   // 4b. Entrega B (item 2): Cliente B deixa o estoque aberto (15 un) ANTES da movimentação.
   // Cliente A confirma entrada (+6 un -> 21 un) e registra o instante exato da confirmação.
   await waitForFile(join(syncDir, 'client-b-watching.json'), 120_000, 50);
   await row.getByRole('button', { name: `Registrar entrada de ${product.name}` }).click();
   const liveDialog = page.getByRole('dialog', { name: 'Registrar movimentação' });
   await liveDialog.getByLabel(/^Quantidade/).fill('6');
   await liveDialog.getByLabel('Motivo', { exact: true }).fill('Entrada refletida sem F5 na intranet');
   await liveDialog.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
   await expect(page.getByRole('status').filter({ hasText: 'Entrada confirmada pelo servidor' })).toContainText('Saldo 15 → 21 un.');
   writeFileSync(join(syncDir, 'client-a-live-confirmed.json'), JSON.stringify({ confirmedAt: Date.now(), expectedBalance: 21 }));
   await expect(row).toContainText('21 un');

   // Aguarda Cliente B comprovar a atualização automática (<= 5 s sem F5) e a reconexão
   await waitForFile(join(syncDir, 'client-b-live-verified.flag'), 120_000, 50);

   // 4c. Atualização recebida durante paginação (loadMore): cria > 50 itens para gerar página 2,
   // aguarda Cliente B iniciar a paginação e confirma UMA única entrada (+7 un) no item da página 2.
   const zzzName = `ZZZ Paginado ${run}`;
   const zzzSku = `ZZZ-${run}`;
   for (let i = 1; i <= 50; i++) {
    const n = String(i).padStart(2, '0');
    const created = await api(page, 'POST', `/api/orgs/${org.id}/products`, {
     id: crypto.randomUUID(), name: `Item Paginação ${run} ${n}`, sku: `PAG-${run}-${n}`, unit: 'un', minimum: 0, category: 'Paginação'
    });
    expect(created.status).toBe(201);
   }
   const zzzCreated = await api(page, 'POST', `/api/orgs/${org.id}/products`, {
    id: crypto.randomUUID(), name: zzzName, sku: zzzSku, unit: 'un', minimum: 0, category: 'Paginação'
   });
   expect(zzzCreated.status).toBe(201);
   const zzzId: string = zzzCreated.body.id;
   writeFileSync(join(syncDir, 'pagination-ready.json'), JSON.stringify({ zzzId, zzzName, zzzSku }));

   await waitForFile(join(syncDir, 'client-b-paginating.flag'), 120_000, 25);
   let singleEventId: string | null = null;
   await page.route('**/units/*/movements', async route => {
    if (!singleEventId && route.request().method() === 'POST') {
     singleEventId = JSON.parse(route.request().postData() ?? '{}').eventId ?? null;
    }
    await route.continue();
   });

   await page.getByRole('searchbox', { name: 'Buscar produto' }).fill(zzzSku);
   const zzzRowA = page.getByRole('row').filter({ hasText: zzzSku });
   await expect(zzzRowA).toContainText('0 un');
   await zzzRowA.getByRole('button', { name: `Registrar entrada de ${zzzName}` }).click();
   const singleMoveDialog = page.getByRole('dialog', { name: 'Registrar movimentação' });
   await singleMoveDialog.getByLabel(/^Quantidade/).fill('7');
   await singleMoveDialog.getByLabel('Motivo', { exact: true }).fill('Entrada única durante paginação LAN');
   await singleMoveDialog.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
   await expect(page.getByRole('status').filter({ hasText: 'Entrada confirmada pelo servidor' })).toContainText('Saldo 0 → 7 un.');
   await page.unroute('**/units/*/movements');
   expect(singleEventId).toBeTruthy();
   writeFileSync(join(syncDir, 'client-a-single-move.json'), JSON.stringify({ eventId: singleEventId }));

   await waitForFile(join(syncDir, 'client-b-pagination-verified.flag'), 120_000, 50);
   await page.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.sku);
   await expect(row).toContainText('21 un');

   // 5. Conflito de versão entre Cliente A e Cliente B (dois contêineres distintos na LAN)
   // Cliente A abre o diálogo segurando a versão com saldo 21 un.
   await row.getByRole('button', { name: `Registrar saída de ${product.name}` }).click();
   const conflictDialog = page.getByRole('dialog', { name: 'Registrar movimentação' });
   await conflictDialog.getByLabel(/^Quantidade/).fill('4');
   await conflictDialog.getByRole('button', { name: 'Venda no balcão' }).click();
   writeFileSync(join(syncDir, 'client-a-dialog-open.flag'), 'ready');

   // Aguarda Cliente B movimentar (-1 un -> 20 un) a partir do outro equipamento virtual na LAN
   await waitForFile(join(syncDir, 'client-b-moved.flag'));
   // Aguarda um ciclo da sincronização leve: o formulário aberto de Cliente A permanece preservado
   await page.waitForTimeout(2300);
   await expect(conflictDialog).toBeVisible();
   await expect(conflictDialog.getByLabel(/^Quantidade/)).toHaveValue('4');
   await expect(conflictDialog.getByLabel('Motivo', { exact: true })).toHaveValue('Venda no balcão');

   // Cliente A tenta gravar com expectedVersion desatualizada -> conflito explícito (409)
   await conflictDialog.getByRole('button', { name: 'Registrar saída', exact: true }).click();
   await expect(conflictDialog.getByRole('alert').filter({ hasText: 'O saldo deste produto mudou' })).toContainText('Saldo atual: 20 un');
   await expect(conflictDialog.locator('.balance-preview')).toContainText('Saldo atual20 un');
   await shot(page, 'intranet-03-client-a-conflict');

   // Após revisar o saldo atualizado (20 un), confirma novamente -> 20 -> 16 un
   await conflictDialog.getByRole('button', { name: 'Registrar saída', exact: true }).click();
   await expect(page.getByRole('status').filter({ hasText: 'Saída confirmada pelo servidor' })).toContainText('Saldo 20 → 16 un.');
   await expect(row).toContainText('16 un');

   // 5b. Entrega B (item 1): entrada gravada com resposta perdida, fecha a aba e reabre -> comprovante sem duplicar (+3 un -> 19 un)
   let closeTabPayload: Record<string, unknown> | null = null;
   await page.route('**/units/*/movements', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    closeTabPayload = JSON.parse(route.request().postData() ?? '{}');
    await route.fetch();
    await route.abort('connectionreset');
   }, { times: 1 });

   await row.getByRole('button', { name: `Registrar entrada de ${product.name}` }).click();
   const closeTabMove = page.getByRole('dialog', { name: 'Registrar movimentação' });
   await closeTabMove.getByLabel(/^Quantidade/).fill('3');
   await closeTabMove.getByLabel('Motivo', { exact: true }).fill('Entrada intranet com aba fechada');
   await closeTabMove.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
   await expect(closeTabMove.getByText('Não sabemos se a operação foi registrada.')).toBeVisible();
   expect(closeTabPayload).not.toBeNull();
   const closeTabEventId = String(closeTabPayload!.eventId);
   await expect(closeTabMove.locator('code')).toHaveText(closeTabEventId);
   await assertNoTokensInStorage(page);

   await page.close();
   page = await context.newPage();
   await page.goto('/app');
   const recovery = page.getByRole('region', { name: 'Conferir movimentação' });
   await expect(recovery).toBeVisible();
   await expect(recovery.getByText('Comprovante de movimentação')).toBeVisible();
   await expect(recovery).toContainText('Esta movimentação já foi gravada no servidor. O saldo não foi alterado de novo.');
   await expect(recovery).toContainText('Saldo 16 → 19 un');
   await expect(recovery).toContainText('Gestor Ensaio');
   await expect(recovery.locator('code')).toHaveText(closeTabEventId);
   await shot(page, 'intranet-05-reopen-comprovante');
   await recovery.getByRole('button', { name: 'Fechar comprovante' }).click();
   await expect(recovery).toHaveCount(0);

   // 5c. Entrega B (item 1): 404 pendente de conferência, isolamento em computador compartilhado e reenvio idempotente (+4 un -> 23 un)
   await page.getByRole('button', { name: /^Estoque/ }).click();
   await page.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.sku);
   const rowAfterReopen = page.getByRole('row').filter({ hasText: product.sku });
   await expect(rowAfterReopen).toContainText('19 un');

   let pendingPayload: Record<string, unknown> | null = null;
   await page.route('**/units/*/movements', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    pendingPayload = JSON.parse(route.request().postData() ?? '{}');
    await route.abort('failed');
   }, { times: 1 });

   await rowAfterReopen.getByRole('button', { name: `Registrar entrada de ${product.name}` }).click();
   const pendingMove = page.getByRole('dialog', { name: 'Registrar movimentação' });
   await pendingMove.getByLabel(/^Quantidade/).fill('4');
   await pendingMove.getByLabel('Motivo', { exact: true }).fill('Reenvio intranet sem duplicar');
   await pendingMove.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
   await expect(pendingMove.getByText('Não sabemos se a operação foi registrada.')).toBeVisible();
   expect(pendingPayload).not.toBeNull();
   const pendingEventId = String(pendingPayload!.eventId);
   await expect(pendingMove.locator('code')).toHaveText(pendingEventId);

   // Recarrega a página: servidor devolve 404 e mantém como pendente de conferência
   await page.reload();
   await expect(recovery).toBeVisible();
   await expect(recovery).toContainText('Pendente de conferência: esta movimentação ainda não aparece no servidor.');
   await expect(recovery.locator('code')).toHaveText(pendingEventId);
   await shot(page, 'intranet-06-pending-404');

   // Aguarda client-b encerrar, faz logout e entra com outra conta no MESMO navegador (computador compartilhado)
   await waitForFile(join(syncDir, 'client-b-done.flag'));
   await page.getByRole('button', { name: 'Sair', exact: true }).click();
   await page.waitForURL(/\/app\?signed_out=1/);
   await signInOnPage(page, operatorUser, operatorPassword);
   await expect(page.locator('.topbar')).toContainText(org.displayName);
   await expect(page.getByRole('region', { name: 'Conferir movimentação' })).toHaveCount(0);
   await assertNoTokensInStorage(page);
   await page.getByRole('button', { name: 'Sair', exact: true }).click();
   await page.waitForURL(/\/app\?signed_out=1/);

   // Gestor entra novamente no mesmo navegador: pendência reaparece com o mesmo eventId e conteúdo original
   await signInOnPage(page, ownerUser, ownerPassword);
   await expect(page.locator('.topbar')).toContainText(org.displayName);
   await expect(recovery).toBeVisible();
   await expect(recovery).toContainText('Pendente de conferência: esta movimentação ainda não aparece no servidor.');
   await expect(recovery.locator('code')).toHaveText(pendingEventId);

   // Reenvio 1 grava (+4 un -> 23 un) mas perde a resposta; Reenvio 2 repete mesmo payload/eventId sem duplicar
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
   await expect(recovery.locator('code')).toHaveText(pendingEventId);

   await recovery.getByRole('button', { name: 'Reenviar o mesmo registro' }).click();
   await expect(recovery.getByText('Comprovante de movimentação')).toBeVisible();
   await expect(recovery).toContainText('Esta movimentação já foi gravada no servidor. O saldo não foi alterado de novo.');
   await expect(recovery).toContainText('Saldo 19 → 23 un');
   await expect(recovery.locator('code')).toHaveText(pendingEventId);

   expect(resentPayloads.length).toBe(2);
   expect(resentPayloads[0]).toEqual(pendingPayload);
   expect(resentPayloads[1]).toEqual(pendingPayload);
   expect((await stockItem()).quantity).toBe(23);

   const finalHistory = (await api(page, 'GET', `/api/orgs/${org.id}/units/${unitId}/movements?productId=${productId}`)).body.items;
   expect(finalHistory.length).toBe(8);
   expect(finalHistory.filter((m: { eventId: string }) => m.eventId === closeTabEventId).length).toBe(1);
   expect(finalHistory.filter((m: { eventId: string }) => m.eventId === pendingEventId).length).toBe(1);
   const finalState: FinalState = {
    sku: product.sku, name: product.name, orgId: org.id, orgName: org.displayName, unitId,
    productId, finalBalance: 23, expectedMovements: 8,
    eventIds: finalHistory.map((m: { eventId: string }) => m.eventId)
   };
   writeFileSync(join(syncDir, 'final-state.json'), JSON.stringify(finalState));

   // 6. Logout encerra sessão na API e no Keycloak
   await page.getByRole('button', { name: 'Sair', exact: true }).click();
   await page.waitForURL(/\/app\?signed_out=1/);
   await expect(page.getByText('Você saiu.')).toBeVisible();
   expect(await page.evaluate(async () => (await fetch('/api/session')).status)).toBe(401);
   await page.getByRole('button', { name: 'Entrar com a conta da empresa' }).click();
   await expect(page.locator('#password')).toBeVisible();
  } finally {
   await context.close();
  }
 });

 test('client-b: segundo cliente na LAN (viewport móvel) consulta saldo/histórico, atualiza sem F5 (<=5s), confere RBAC e gera conflito', async ({ browser }) => {
  test.skip(role !== 'client-b');
  const operatorUser = process.env.E2E_OPERATOR_USER!;
  const operatorPassword = process.env.E2E_OPERATOR_PASSWORD!;
  const step1File = join(syncDir, 'step1-ready.json');
  await waitForFile(step1File);
  const step1 = JSON.parse(readFileSync(step1File, 'utf8')) as Step1State;

  const { context, page, first } = await signIn(browser, operatorUser, operatorPassword, {
   viewport: { width: 390, height: 844 },
   deviceScaleFactor: 2,
   isMobile: true,
   hasTouch: true,
   locale: 'pt-BR'
  });

  try {
   expect(first?.headers()['strict-transport-security'] ?? '').toMatch(/max-age=\d+/);
   const cookies = await context.cookies(baseUrl!);
   const sessionCookie = cookies.find(c => c.name === '__Host-vv_session');
   expect(sessionCookie?.secure).toBe(true);
   expect(sessionCookie?.httpOnly).toBe(true);
   await assertNoTokensInStorage(page);

   // Layout móvel sem rolagem horizontal
   const hasOverflow = () => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
   await expect(page.locator('.topbar')).toContainText(step1.orgName);
   expect(await hasOverflow()).toBe(false);

   // Consulta o mesmo produto e saldo (15 un) gravados pelo Cliente A
   await page.getByRole('button', { name: /^Estoque/ }).click();
   await page.getByRole('searchbox', { name: 'Buscar produto' }).fill(step1.sku);
   const row = page.getByRole('row').filter({ hasText: step1.sku });
   await expect(row).toContainText(`${step1.expectedBalance} un`);
   await shot(page, 'intranet-02-client-b-mobile-stock');

   // Confere histórico com autor e eventIds idênticos
   await page.getByRole('button', { name: /^Movimentações/ }).click();
   await expect(page.locator('.movement-list li').filter({ hasText: step1.name }).first()).toContainText('Gestor Ensaio');
   const hist = (await api(page, 'GET', `/api/orgs/${step1.orgId}/units/${step1.unitId}/movements?productId=${step1.productId}`)).body.items;
   const seenIds = new Set(hist.map((m: { eventId: string }) => m.eventId));
   expect(seenIds.has(step1.receiptEventId)).toBe(true);
   expect(seenIds.has(step1.replayEventId)).toBe(true);
   expect(seenIds.has(step1.reconciledEventId)).toBe(true);

   // RBAC e CSRF: operador não cadastra produto (403) e escrita sem CSRF falha (403)
   await page.getByRole('button', { name: /^Produtos/ }).click();
   await expect(page.getByRole('button', { name: 'Novo produto' })).toHaveCount(0);
   const forbidden = await api(page, 'POST', `/api/orgs/${step1.orgId}/products`, {
    id: crypto.randomUUID(), name: 'Tentativa Operador', sku: 'NOPE-' + Date.now(), unit: 'un', minimum: 0, category: 'X'
   });
   expect(forbidden.status).toBe(403);
   const noCsrf = await page.evaluate(async path => (await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, `/api/orgs/${step1.orgId}/units/${step1.unitId}/movements`);
   expect(noCsrf).toBe(403);

   // Entrega B (item 2): deixa o estoque aberto (15 un) com busca, filtro e foco ANTES da movimentação do Cliente A
   await page.getByRole('button', { name: /^Estoque/ }).click();
   const searchBox = page.getByRole('searchbox', { name: 'Buscar produto' });
   await searchBox.fill(step1.sku);
   await page.getByRole('button', { name: /^Suficiente/ }).click();
   await expect(row).toContainText('15 un');
   await searchBox.focus();
   writeFileSync(join(syncDir, 'client-b-watching.json'), JSON.stringify({ readyAt: Date.now() }));

   // Sem F5 nem clique: aguarda o novo saldo (21 un) aparecer automaticamente na segunda tela
   await expect(row).toContainText('21 un', { timeout: 25_000 });
   const seenAt = Date.now();
   await waitForFile(join(syncDir, 'client-a-live-confirmed.json'), 10_000, 25);
   const { confirmedAt } = JSON.parse(readFileSync(join(syncDir, 'client-a-live-confirmed.json'), 'utf8')) as { confirmedAt: number };
   const elapsedMs = Math.max(0, seenAt - confirmedAt);
   expect(elapsedMs, `saldo atualizado levou ${elapsedMs} ms (meta <= 5000 ms)`).toBeLessThanOrEqual(5_000);
   await expect(searchBox).toHaveValue(step1.sku);
   await expect(page.getByRole('button', { name: /^Suficiente/ })).toHaveAttribute('aria-pressed', 'true');
   expect(await page.evaluate(() => document.activeElement?.getAttribute('type'))).toBe('search');
   expect(await hasOverflow()).toBe(false);
   writeFileSync(join(syncDir, 'live-sync-metric.json'), JSON.stringify({ elapsedMs, before: 15, after: 21, targetMs: 5000 }));
   console.log(`  ✓ Atualização automática sem F5 no cliente B (móvel 390px): 15 un → 21 un em ${elapsedMs} ms (meta <= 5000 ms; busca, filtro e foco preservados)`);
   await shot(page, 'intranet-02b-client-b-live-updated');

   // Queda de conexão na consulta leve preserva a tabela; ao reconectar consulta novamente e volta a sincronizar
   await page.route('**/units/*/freshness', route => route.abort('failed'));
   await expect(page.locator('.sync-banner')).toContainText('Sem conexão com o servidor.', { timeout: 6_000 });
   await expect(row).toContainText('21 un');
   await expect(searchBox).toHaveValue(step1.sku);
   expect(await hasOverflow()).toBe(false);
   await page.unroute('**/units/*/freshness');
   await page.evaluate(() => window.dispatchEvent(new Event('online')));
   await expect(page.locator('.sync-banner')).toHaveCount(0, { timeout: 5_000 });
   await expect(page.locator('.workspace')).toHaveAttribute('data-sync-status', 'synced');
   writeFileSync(join(syncDir, 'client-b-live-verified.flag'), 'done');

   // Entrega B (revalidação durante paginação): carrega página 2 enquanto Cliente A confirma UMA única entrada (+7 un)
   const pagFile = join(syncDir, 'pagination-ready.json');
   await waitForFile(pagFile, 120_000, 50);
   const { zzzId, zzzSku } = JSON.parse(readFileSync(pagFile, 'utf8')) as { zzzId: string; zzzName: string; zzzSku: string };
   await searchBox.fill('');
   await page.getByRole('button', { name: /^Todos/ }).click();
   const loadMoreBtn = page.getByRole('button', { name: 'Carregar mais produtos' });
   await expect(loadMoreBtn).toBeVisible({ timeout: 5_000 });
   await expect(page.getByRole('row').filter({ hasText: zzzSku })).toHaveCount(0);

   let releasePage2Resolve!: () => void;
   const releasePage2 = new Promise<void>(r => { releasePage2Resolve = r; });
   let freshnessSeenResolve!: () => void;
   const freshnessSeen = new Promise<void>(r => { freshnessSeenResolve = r; });
   let expectedSingleEventId: string | null = null;
   const observedEventIds = new Set<string>();
   let interceptedPage2 = false;

   await page.route('**/units/*/stock*', async route => {
    if (interceptedPage2 || !route.request().url().includes('cursor=')) return route.continue();
    interceptedPage2 = true;
    const stalePage2 = await route.fetch();
    writeFileSync(join(syncDir, 'client-b-paginating.flag'), 'in-flight');
    await releasePage2;
    await route.fulfill({ response: stalePage2 });
   });

   await page.route('**/units/*/freshness*', async route => {
    const res = await route.fetch();
    const body = await res.json().catch(() => null) as { latestEventId?: string | null } | null;
    await route.fulfill({ response: res });
    if (body?.latestEventId) {
     observedEventIds.add(body.latestEventId);
     if (expectedSingleEventId && observedEventIds.has(expectedSingleEventId)) freshnessSeenResolve();
    }
   });

   try {
    await loadMoreBtn.click();
    await expect(page.getByRole('button', { name: 'Carregando…' })).toBeVisible();
    await waitForFile(join(syncDir, 'client-a-single-move.json'), 120_000, 25);
    const { eventId } = JSON.parse(readFileSync(join(syncDir, 'client-a-single-move.json'), 'utf8')) as { eventId: string };
    expectedSingleEventId = eventId;
    if (observedEventIds.has(eventId)) freshnessSeenResolve();

    await Promise.race([
     freshnessSeen,
     new Promise((_, reject) => setTimeout(() => reject(new Error('freshness do Cliente B não observou o evento durante loadMore')), 8_000))
    ]);
    await expect(page.getByRole('button', { name: 'Carregando…' })).toBeVisible();
    await page.waitForTimeout(200);

    releasePage2Resolve();
    const zzzRowB = page.getByRole('row').filter({ hasText: zzzSku });
    await expect(zzzRowB).toContainText('7 un', { timeout: 5_000 });
    expect(await page.locator('tbody tr').count()).toBeGreaterThan(50);
    expect(await hasOverflow()).toBe(false);

    const zzzHist = (await api(page, 'GET', `/api/orgs/${step1.orgId}/units/${step1.unitId}/movements?productId=${zzzId}`)).body.items;
    expect(zzzHist.length).toBe(1);
    expect(zzzHist[0].eventId).toBe(eventId);
    console.log('  ✓ Atualização durante paginação sem F5 no cliente B (móvel 390px): página 2 exibiu 7 un após 1 única movimentação (sem novo lançamento)');
   } finally {
    releasePage2Resolve();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
   }

   await searchBox.fill(step1.sku);
   await expect(row).toContainText('21 un');
   writeFileSync(join(syncDir, 'client-b-pagination-verified.flag'), 'done');

   // Aguarda Cliente A abrir o formulário com a versão antiga (21 un), e movimenta -1 un (21 -> 20 un)
   await waitForFile(join(syncDir, 'client-a-dialog-open.flag'));
   await row.getByRole('button', { name: `Registrar saída de ${step1.name}` }).click();
   const move = page.getByRole('dialog', { name: 'Registrar movimentação' });
   expect(await hasOverflow()).toBe(false);
   await move.getByLabel(/^Quantidade/).fill('1');
   await move.getByRole('button', { name: 'Consumo interno' }).click();
   await move.getByRole('button', { name: 'Registrar saída', exact: true }).click();
   await expect(page.getByRole('status').filter({ hasText: 'Saída confirmada pelo servidor' })).toContainText('Saldo 21 → 20 un.');
   writeFileSync(join(syncDir, 'client-b-moved.flag'), 'done');

   await page.getByRole('button', { name: 'Sair', exact: true }).click();
   await page.waitForURL(/\/app\?signed_out=1/);
   writeFileSync(join(syncDir, 'client-b-done.flag'), 'done');
  } finally {
   await context.close();
  }
 });

 test('after-restart: sessão limpa após reiniciar todos os serviços mantém produto, saldo e histórico únicos', async ({ browser }) => {
  test.skip(role !== 'after-restart');
  const operatorUser = process.env.E2E_OPERATOR_USER!;
  const operatorPassword = process.env.E2E_OPERATOR_PASSWORD!;
  const finalState = JSON.parse(readFileSync(join(syncDir, 'final-state.json'), 'utf8')) as FinalState;

  const { context, page, first } = await signIn(browser, operatorUser, operatorPassword, {
   viewport: { width: 1440, height: 1000 },
   locale: 'pt-BR'
  });

  try {
   expect(first?.headers()['strict-transport-security'] ?? '').toMatch(/max-age=\d+/);
   await expect(page.locator('.topbar')).toContainText(finalState.orgName);
   await page.getByRole('button', { name: /^Estoque/ }).click();
   await page.getByRole('searchbox', { name: 'Buscar produto' }).fill(finalState.sku);
   const row = page.getByRole('row').filter({ hasText: finalState.sku });
   await expect(row).toContainText(`${finalState.finalBalance} un`);

   await page.getByRole('button', { name: /^Produtos/ }).click();
   await page.getByRole('searchbox', { name: 'Buscar produto' }).fill(finalState.sku);
   await page.getByRole('row').filter({ hasText: finalState.sku }).getByRole('button', { name: `Ver histórico de ${finalState.name}` }).click();
   await expect(page.locator('.movement-list li')).toHaveCount(finalState.expectedMovements);
   await expect(page.getByRole('status').filter({ hasText: `Mostrando ${finalState.expectedMovements} de ${finalState.expectedMovements} registros` })).toBeVisible();
   await shot(page, 'intranet-04-after-restart-history');

   const hist = (await api(page, 'GET', `/api/orgs/${finalState.orgId}/units/${finalState.unitId}/movements?productId=${finalState.productId}`)).body.items;
   const gotIds = hist.map((m: { eventId: string }) => m.eventId);
   expect(gotIds).toEqual(finalState.eventIds);
   const authors = new Set(hist.map((m: { actorName: string }) => m.actorName));
   expect(authors.has('Gestor Ensaio')).toBe(true);
   expect(authors.has('Operador Ensaio')).toBe(true);

   await page.getByRole('button', { name: 'Sair', exact: true }).click();
   await page.waitForURL(/\/app\?signed_out=1/);
  } finally {
   await context.close();
  }
 });
});
