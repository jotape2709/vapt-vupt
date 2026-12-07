import { test, expect, type Browser, type Page } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Verificação de navegador do ensaio de backup e recuperação da intranet (Entrega C).
 * Executado dentro de contêineres clientes virtuais na LAN isolada (sem WAN, TLS estrito sem
 * ignoreHTTPSErrors), em 3 papéis selecionados por E2E_INTRANET_ROLE:
 *   - recovery-seed        : cria produto e 3 movimentações pré-backup (+12, -3, +5 -> 14 un) e confere viewer
 *   - recovery-post-backup : registra 2 movimentações pós-backup (+4, -1 -> 17 un) para medir RPO
 *   - recovery-verify      : na instalação limpa restaurada, entra com contas recuperadas (operator, viewer, owner),
 *                            confere permissões, saldo (14 un), registra nova entrada (+2 -> 16 un) e histórico
 */

const role = process.env.E2E_INTRANET_ROLE ?? '';
const syncDir = process.env.E2E_SYNC_DIR ?? '/sync';
const run = process.env.E2E_RUN_ID ?? 'REC';

type RecordedMovement = {
 eventId: string;
 kind: 'receipt' | 'issue';
 quantity: number;
 balanceBefore: number;
 balanceAfter: number;
 recordedAt: string;
 actorName: string;
 reason: string;
};

type PreBackupState = {
 orgId: string;
 orgName: string;
 unitId: string;
 productId: string;
 sku: string;
 name: string;
 balance: number;
 movements: RecordedMovement[];
};

type PostBackupRpo = {
 totalBalanceBeforeLoss: number;
 totalMovementsBeforeLoss: number;
 postBackupMovements: RecordedMovement[];
};

async function api(page: Page, method: string, path: string, body?: unknown) {
 return page.evaluate(async ({ method: m, path: p, body: b }) => {
  const s = await fetch('/api/session').then(r => r.ok ? r.json() : null);
  const headers: Record<string, string> = {};
  if (b !== undefined) headers['Content-Type'] = 'application/json';
  if (s?.csrfToken && m !== 'GET') headers['X-CSRF-Token'] = s.csrfToken;
  const r = await fetch(p, { method: m, headers, body: b !== undefined ? JSON.stringify(b) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
 }, { method, path, body });
}

async function signIn(browser: Browser, username: string, password: string, viewport = { width: 1440, height: 1000 }) {
 const context = await browser.newContext({
  baseURL: process.env.E2E_BASE_URL,
  viewport,
  locale: 'pt-BR',
  ignoreHTTPSErrors: false
 });
 const page = await context.newPage();
 const first = await page.goto('/app');
 await page.getByRole('button', { name: 'Entrar com a conta da empresa' }).click();
 await page.locator('#username').fill(username);
 await page.locator('#password').fill(password);
 await page.locator('#kc-login').click();
 await page.waitForURL(u => u.origin === new URL(process.env.E2E_BASE_URL!).origin && u.pathname.startsWith('/app'));
 await expect(page.locator('.topbar')).toBeVisible();
 return { context, page, first };
}

test.describe('intranet recuperação pós-backup (Entrega C, TLS estrito sem WAN)', () => {
 test.describe.configure({ mode: 'serial' });

 test('recovery-seed: cria catálogo, registra 3 movimentações pré-backup e confere papéis iniciais', async ({ browser }) => {
  test.skip(role !== 'recovery-seed');
  const ownerUser = process.env.E2E_OWNER_USER!;
  const ownerPw = process.env.E2E_OWNER_PASSWORD!;
  const operatorUser = process.env.E2E_OPERATOR_USER!;
  const operatorPw = process.env.E2E_OPERATOR_PASSWORD!;
  const viewerUser = process.env.E2E_VIEWER_USER!;
  const viewerPw = process.env.E2E_VIEWER_PASSWORD!;

  const product = { sku: `REC-${run}-01`, name: `Café Torrado Recuperação ${run}` };

  // 1. Proprietária entra, cadastra produto e faz +12 un e -3 un (saldo 9 un); deixa sessão ativa para provar revogação pós-restore
  const owner = await signIn(browser, ownerUser, ownerPw);
  let orgId = '';
  let orgName = '';
  let unitId = '';
  let productId = '';
  try {
   expect(owner.first?.headers()['strict-transport-security'] ?? '').toMatch(/max-age=\d+/);
   const me = (await api(owner.page, 'GET', '/api/me')).body;
   expect(me.organizations.length).toBe(1);
   orgId = me.organizations[0].id;
   orgName = me.organizations[0].displayName;
   const ctx = (await api(owner.page, 'GET', `/api/orgs/${orgId}/context`)).body;
   unitId = ctx.unit.id;

   await owner.page.getByRole('button', { name: /^Produtos/ }).click();
   await owner.page.getByRole('button', { name: 'Novo produto' }).click();
   const create = owner.page.getByRole('dialog', { name: 'Novo produto' });
   await create.getByLabel('Nome do produto').fill(product.name);
   await create.getByLabel('Código interno').fill(product.sku);
   await create.getByLabel('Categoria').fill('Mercearia');
   await create.getByLabel('Estoque mínimo').fill('4');
   await create.getByRole('button', { name: 'Salvar produto' }).click();
   await expect(owner.page.getByRole('status').filter({ hasText: 'cadastrado com saldo 0 un' })).toBeVisible();

   const stock = (await api(owner.page, 'GET', `/api/orgs/${orgId}/units/${unitId}/stock?q=${encodeURIComponent(product.sku)}`)).body;
   productId = stock.items[0].id;

   // Movimento 1: +12 un (0 -> 12)
   await owner.page.getByRole('button', { name: /^Estoque/ }).click();
   await owner.page.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.sku);
   const rowOwner = owner.page.getByRole('row').filter({ hasText: product.sku });
   await rowOwner.getByRole('button', { name: `Registrar entrada de ${product.name}` }).click();
   const m1 = owner.page.getByRole('dialog', { name: 'Registrar movimentação' });
   await m1.getByLabel(/^Quantidade/).fill('12');
   await m1.getByLabel('Motivo', { exact: true }).fill('Entrada inicial pré-backup');
   await m1.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
   await expect(owner.page.getByRole('status').filter({ hasText: 'Entrada confirmada pelo servidor' })).toContainText('Saldo 0 → 12 un.');

   // Movimento 2: -3 un (12 -> 9)
   await rowOwner.getByRole('button', { name: `Registrar saída de ${product.name}` }).click();
   const m2 = owner.page.getByRole('dialog', { name: 'Registrar movimentação' });
   await m2.getByLabel(/^Quantidade/).fill('3');
   await m2.getByRole('button', { name: 'Consumo interno' }).click();
   await m2.getByRole('button', { name: 'Registrar saída', exact: true }).click();
   await expect(owner.page.getByRole('status').filter({ hasText: 'Saída confirmada pelo servidor' })).toContainText('Saldo 12 → 9 un.');
  } finally {
   await owner.context.close();
  }

  // 2. Operador entra (viewport móvel 390px) e registra +5 un (9 -> 14 un)
  const op = await signIn(browser, operatorUser, operatorPw, { width: 390, height: 844 });
  try {
   await op.page.getByRole('button', { name: /^Estoque/ }).click();
   await op.page.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.sku);
   const rowOp = op.page.getByRole('row').filter({ hasText: product.sku });
   await expect(rowOp).toContainText('9 un');
   await rowOp.getByRole('button', { name: `Registrar entrada de ${product.name}` }).click();
   const m3 = op.page.getByRole('dialog', { name: 'Registrar movimentação' });
   await m3.getByLabel(/^Quantidade/).fill('5');
   await m3.getByLabel('Motivo', { exact: true }).fill('Reposição operador pré-backup');
   await m3.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
   await expect(op.page.getByRole('status').filter({ hasText: 'Entrada confirmada pelo servidor' })).toContainText('Saldo 9 → 14 un.');

   const hist = (await api(op.page, 'GET', `/api/orgs/${orgId}/units/${unitId}/movements?productId=${productId}`)).body.items as RecordedMovement[];
   expect(hist.length).toBe(3);

   const state: PreBackupState = {
    orgId,
    orgName,
    unitId,
    productId,
    sku: product.sku,
    name: product.name,
    balance: 14,
    movements: hist
   };
   writeFileSync(join(syncDir, 'pre-backup-state.json'), JSON.stringify(state, null, 2));
   console.log(`  ✓ Seed pré-backup pronto: ${product.sku} com saldo 14 un e 3 movimentações registradas`);
  } finally {
   await op.context.close();
  }

  // 3. Consulta entra e valida leitura (14 un) sem permissão de escrita
  const viewer = await signIn(browser, viewerUser, viewerPw);
  try {
   await viewer.page.getByRole('button', { name: /^Estoque/ }).click();
   await viewer.page.getByRole('searchbox', { name: 'Buscar produto' }).fill(product.sku);
   await expect(viewer.page.getByRole('row').filter({ hasText: product.sku })).toContainText('14 un');
   await expect(viewer.page.getByRole('button', { name: 'Registrar movimentação' })).toHaveCount(0);
   const denied = await api(viewer.page, 'POST', `/api/orgs/${orgId}/units/${unitId}/movements`, {
    eventId: crypto.randomUUID(), productId, expectedVersion: 3, kind: 'receipt', quantity: 1, reason: 'Teste viewer'
   });
   expect(denied.status).toBe(403);
  } finally {
   await viewer.context.close();
  }
 });

 test('recovery-post-backup: registra 2 movimentações após o backup para medir RPO na perda total', async ({ browser }) => {
  test.skip(role !== 'recovery-post-backup');
  const operatorUser = process.env.E2E_OPERATOR_USER!;
  const operatorPw = process.env.E2E_OPERATOR_PASSWORD!;
  const pre = JSON.parse(readFileSync(join(syncDir, 'pre-backup-state.json'), 'utf8')) as PreBackupState;
  const preIds = new Set(pre.movements.map(m => m.eventId));

  const op = await signIn(browser, operatorUser, operatorPw);
  try {
   await op.page.getByRole('button', { name: /^Estoque/ }).click();
   await op.page.getByRole('searchbox', { name: 'Buscar produto' }).fill(pre.sku);
   const row = op.page.getByRole('row').filter({ hasText: pre.sku });
   await expect(row).toContainText('14 un');

   // Movimento 4 (pós-backup): +4 un (14 -> 18)
   await row.getByRole('button', { name: `Registrar entrada de ${pre.name}` }).click();
   const m4 = op.page.getByRole('dialog', { name: 'Registrar movimentação' });
   await m4.getByLabel(/^Quantidade/).fill('4');
   await m4.getByLabel('Motivo', { exact: true }).fill('Entrada pós-backup 1 (janela RPO)');
   await m4.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
   await expect(op.page.getByRole('status').filter({ hasText: 'Entrada confirmada pelo servidor' })).toContainText('Saldo 14 → 18 un.');

   // Movimento 5 (pós-backup): -1 un (18 -> 17)
   await row.getByRole('button', { name: `Registrar saída de ${pre.name}` }).click();
   const m5 = op.page.getByRole('dialog', { name: 'Registrar movimentação' });
   await m5.getByLabel(/^Quantidade/).fill('1');
   await m5.getByLabel('Motivo', { exact: true }).fill('Saída pós-backup 1 (janela RPO)');
   await m5.getByRole('button', { name: 'Registrar saída', exact: true }).click();
   await expect(op.page.getByRole('status').filter({ hasText: 'Saída confirmada pelo servidor' })).toContainText('Saldo 18 → 17 un.');

   const all = (await api(op.page, 'GET', `/api/orgs/${pre.orgId}/units/${pre.unitId}/movements?productId=${pre.productId}`)).body.items as RecordedMovement[];
   expect(all.length).toBe(5);
   const postOnly = all.filter(m => !preIds.has(m.eventId));
   expect(postOnly.length).toBe(2);

   const rpo: PostBackupRpo = {
    totalBalanceBeforeLoss: 17,
    totalMovementsBeforeLoss: 5,
    postBackupMovements: postOnly
   };
   writeFileSync(join(syncDir, 'post-backup-rpo.json'), JSON.stringify(rpo, null, 2));
   console.log(`  ✓ Pós-backup (janela RPO): 2 movimentações gravadas (+4 un, -1 un; saldo 17 un antes da perda total)`);
  } finally {
   await op.context.close();
  }
 });

 test('recovery-verify: entra com contas recuperadas na instalação limpa, confere permissões, saldo, histórico e retoma operação', async ({ browser }) => {
  test.skip(role !== 'recovery-verify');
  const ownerUser = process.env.E2E_OWNER_USER!;
  const ownerPw = process.env.E2E_OWNER_PASSWORD!;
  const operatorUser = process.env.E2E_OPERATOR_USER!;
  const operatorPw = process.env.E2E_OPERATOR_PASSWORD!;
  const viewerUser = process.env.E2E_VIEWER_USER!;
  const viewerPw = process.env.E2E_VIEWER_PASSWORD!;

  const pre = JSON.parse(readFileSync(join(syncDir, 'pre-backup-state.json'), 'utf8')) as PreBackupState;
  const rpo = JSON.parse(readFileSync(join(syncDir, 'post-backup-rpo.json'), 'utf8')) as PostBackupRpo;

  let operationalReadyEpochSec = 0;
  let postRecoveryEventId = '';

  // 1. Operador entra na instalação limpa restaurada, confere saldo (14 un), valida RBAC e registra nova entrada (+2 -> 16 un)
  const op = await signIn(browser, operatorUser, operatorPw, { width: 390, height: 844 });
  try {
   expect(op.first?.headers()['strict-transport-security'] ?? '').toMatch(/max-age=\d+/);
   await expect(op.page.locator('.topbar')).toContainText(pre.orgName);
   await op.page.getByRole('button', { name: /^Estoque/ }).click();
   await op.page.getByRole('searchbox', { name: 'Buscar produto' }).fill(pre.sku);
   const rowOp = op.page.getByRole('row').filter({ hasText: pre.sku });
   await expect(rowOp).toContainText('14 un');
   expect(await op.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);

   // RBAC de operador mantido após recuperação: não pode cadastrar produto nem alterar personalização
   const deniedProd = await api(op.page, 'POST', `/api/orgs/${pre.orgId}/products`, {
    id: crypto.randomUUID(), name: 'Proibido Pós-Restore', sku: 'NO-REC', unit: 'un', minimum: 0, category: 'Teste'
   });
   expect(deniedProd.status).toBe(403);

   // Registra nova entrada pós-recuperação (+2 un -> 16 un) provando volta efetiva à operação
   await rowOp.getByRole('button', { name: `Registrar entrada de ${pre.name}` }).click();
   const mPost = op.page.getByRole('dialog', { name: 'Registrar movimentação' });
   await mPost.getByLabel(/^Quantidade/).fill('2');
   await mPost.getByLabel('Motivo', { exact: true }).fill('Entrada pós-recuperação (volta à operação)');
   await mPost.getByRole('button', { name: 'Registrar entrada', exact: true }).click();
   await expect(op.page.getByRole('status').filter({ hasText: 'Entrada confirmada pelo servidor' })).toContainText('Saldo 14 → 16 un.');
   operationalReadyEpochSec = Math.floor(Date.now() / 1000);

   const histOp = (await api(op.page, 'GET', `/api/orgs/${pre.orgId}/units/${pre.unitId}/movements?productId=${pre.productId}`)).body.items as RecordedMovement[];
   expect(histOp.length).toBe(4);
   postRecoveryEventId = histOp[0].eventId;
   console.log(`  ✓ Conta recuperada [operador]: login HTTPS, RBAC preservado, saldo 14 un confirmado e nova entrada +2 un (16 un) gravada`);

   await op.page.getByRole('button', { name: 'Sair', exact: true }).click();
   await op.page.waitForURL(/\/app\?signed_out=1/);
  } finally {
   await op.context.close();
  }

  // 2. Consulta entra na instalação restaurada e confirma permissão somente-leitura
  const viewer = await signIn(browser, viewerUser, viewerPw);
  try {
   await expect(viewer.page.locator('.topbar')).toContainText(pre.orgName);
   await viewer.page.getByRole('button', { name: /^Estoque/ }).click();
   await viewer.page.getByRole('searchbox', { name: 'Buscar produto' }).fill(pre.sku);
   await expect(viewer.page.getByRole('row').filter({ hasText: pre.sku })).toContainText('16 un');
   await expect(viewer.page.getByRole('button', { name: 'Registrar movimentação' })).toHaveCount(0);
   await expect(viewer.page.getByRole('button', { name: 'Novo produto' })).toHaveCount(0);
   const deniedMove = await api(viewer.page, 'POST', `/api/orgs/${pre.orgId}/units/${pre.unitId}/movements`, {
    eventId: crypto.randomUUID(), productId: pre.productId, expectedVersion: 4, kind: 'receipt', quantity: 1, reason: 'Teste viewer pós-restore'
   });
   expect(deniedMove.status).toBe(403);
   console.log('  ✓ Conta recuperada [consulta]: login HTTPS, saldo 16 un legível e escrita bloqueada (HTTP 403)');
   await viewer.page.getByRole('button', { name: 'Sair', exact: true }).click();
   await viewer.page.waitForURL(/\/app\?signed_out=1/);
  } finally {
   await viewer.context.close();
  }

  // 3. Proprietária entra, confere permissão de gestão, histórico completo (3 pré-backup + 1 pós-recuperação) e fronteira RPO
  const owner = await signIn(browser, ownerUser, ownerPw);
  try {
   await expect(owner.page.locator('.topbar')).toContainText(pre.orgName);
   await expect(owner.page.getByRole('button', { name: 'Personalização' })).toBeVisible();
   await owner.page.getByRole('button', { name: /^Produtos/ }).click();
   await expect(owner.page.getByRole('button', { name: 'Novo produto' })).toBeVisible();
   await owner.page.getByRole('searchbox', { name: 'Buscar produto' }).fill(pre.sku);
   await owner.page.getByRole('row').filter({ hasText: pre.sku }).getByRole('button', { name: `Ver histórico de ${pre.name}` }).click();
   await expect(owner.page.locator('.movement-list li')).toHaveCount(4);

   const hist = (await api(owner.page, 'GET', `/api/orgs/${pre.orgId}/units/${pre.unitId}/movements?productId=${pre.productId}`)).body.items as RecordedMovement[];
   expect(hist.length).toBe(4);
   const gotIds = new Set(hist.map(m => m.eventId));
   for (const m of pre.movements) expect(gotIds.has(m.eventId)).toBe(true);
   expect(gotIds.has(postRecoveryEventId)).toBe(true);

   // Confirma que exatamente as 2 movimentações gravadas após o último backup não existem no servidor restaurado (fronteira RPO)
   for (const lost of rpo.postBackupMovements) {
    expect(gotIds.has(lost.eventId)).toBe(false);
    const lookup = await api(owner.page, 'GET', `/api/orgs/${pre.orgId}/movements/${lost.eventId}`);
    expect(lookup.status).toBe(404);
   }

   writeFileSync(join(syncDir, 'recovery-verified.json'), JSON.stringify({
    operationalReadyEpochSec,
    recoveredPreBackupCount: pre.movements.length,
    postRecoveryEventId,
    finalBalance: 16,
    lostMovements: rpo.postBackupMovements
   }, null, 2));
   console.log('  ✓ Conta recuperada [proprietária]: login HTTPS, permissões de gestão, 3 eventos pré-backup + 1 pós-recuperação e fronteira RPO (2 eventos pós-cópia ausentes) conferidos');

   await owner.page.getByRole('button', { name: 'Sair', exact: true }).click();
   await owner.page.waitForURL(/\/app\?signed_out=1/);
  } finally {
   await owner.context.close();
  }
 });
});
