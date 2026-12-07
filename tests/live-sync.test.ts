import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { UnitFreshness } from '../packages/domain/contracts';
import { LiveSyncController, type SyncStatus } from '../apps/web/data/liveSync';
import { canRunSilentRefresh } from '../apps/web/data/hooks';
import { RequestError } from '../apps/web/data/http';

const ORG = '30000000-0000-4000-8000-00000000000a';
const UNIT = '30000000-0000-4000-8000-0000000000f1';

function freshness(revision: string, latestEventId: string | null = null): UnitFreshness {
 return {
  organizationId: ORG,
  unitId: UNIT,
  revision,
  latestEventId,
  latestRecordedAt: latestEventId ? '2026-12-06T03:00:00.000Z' : null,
  checkedAt: '2026-12-06T03:00:01.000Z'
 };
}

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

test('consulta leve periódica só dispara atualização quando a revisão muda', async () => {
 let currentRev = 'rev-1';
 let checks = 0;
 const updates: string[] = [];

 const ctrl = new LiveSyncController({
  intervalMs: 25,
  checkFreshness: async () => {
   checks++;
   return freshness(currentRev);
  },
  onUpdate: f => updates.push(f.revision),
  isVisible: () => true
 });

 try {
  ctrl.start();
  await wait(70);
  assert.ok(checks >= 2, `esperava >= 2 consultas leves, obteve ${checks}`);
  assert.deepEqual(updates, [], 'sem mudança de revisão não dispara recarga da lista');

  currentRev = 'rev-2';
  await wait(55);
  assert.deepEqual(updates, ['rev-2']);

  await wait(55);
  assert.deepEqual(updates, ['rev-2'], 'não dispara de novo enquanto revisão permanecer rev-2');
 } finally {
  ctrl.dispose();
 }
});

test('aba oculta pausa consultas e retorno à aba revalida imediatamente', async () => {
 let visible = true;
 let currentRev = 'rev-1';
 let checks = 0;
 const updates: string[] = [];
 let fakeNow = 10_000;

 const ctrl = new LiveSyncController({
  intervalMs: 5_000, // longo de propósito: prova que o retorno à aba não espera o timer
  minTriggerGapMs: 100,
  now: () => fakeNow,
  isVisible: () => visible,
  checkFreshness: async () => {
   checks++;
   return freshness(currentRev);
  },
  onUpdate: f => updates.push(f.revision)
 });

 try {
  ctrl.start();
  await wait(15);
  assert.equal(checks, 1);
  assert.deepEqual(updates, []);

  // Aba escondida: pausa consultas mesmo após alteração no servidor
  visible = false;
  ctrl.onVisibilityChange();
  currentRev = 'rev-2';
  await wait(40);
  assert.equal(checks, 1, 'nenhuma consulta deve rodar com aba oculta');

  // Volta para a aba: consulta imediatamente sem esperar 5 s
  fakeNow += 500;
  visible = true;
  ctrl.onVisibilityChange();
  await wait(20);
  assert.equal(checks, 2);
  assert.deepEqual(updates, ['rev-2']);
 } finally {
  ctrl.dispose();
 }
});

test('queda de conexão sinaliza reconexão e força consulta ao servidor ao voltar', async () => {
 let failNetwork = false;
 let currentRev = 'rev-1';
 const statuses: SyncStatus[] = [];
 const updates: string[] = [];

 const ctrl = new LiveSyncController({
  intervalMs: 30,
  maxBackoffMs: 60,
  isVisible: () => true,
  checkFreshness: async () => {
   if (failNetwork) throw new RequestError('network', 'Sem conexão com o servidor.');
   return freshness(currentRev);
  },
  onStatus: s => statuses.push(s),
  onUpdate: f => updates.push(f.revision)
 });

 try {
  ctrl.start();
  await wait(20);
  assert.equal(ctrl.currentStatus, 'synced');
  assert.deepEqual(updates, []);

  // Simula queda de rede
  failNetwork = true;
  ctrl.onOffline();
  await wait(50);
  assert.equal(ctrl.currentStatus, 'reconnecting');
  assert.ok(statuses.includes('reconnecting'));

  // Rede volta: mesmo se revisão fosse igual ou mudada, força recarga ao recuperar conexão
  failNetwork = false;
  currentRev = 'rev-3';
  ctrl.onOnline();
  await wait(30);
  assert.equal(ctrl.currentStatus, 'synced');
  assert.deepEqual(updates, ['rev-3']);
 } finally {
  ctrl.dispose();
 }
});

test('dispose cancela consulta atrasada e 401 encerra sincronização', async () => {
 let resolvePending!: (f: UnitFreshness) => void;
 let aborted = false;
 const updates: string[] = [];

 const ctrl = new LiveSyncController({
  intervalMs: 20,
  isVisible: () => true,
  checkFreshness: signal => new Promise((resolve, reject) => {
   signal.addEventListener('abort', () => {
    aborted = true;
    reject(new RequestError('aborted', 'Cancelada'));
   });
   resolvePending = resolve;
  }),
  onUpdate: f => updates.push(f.revision)
 });

 ctrl.start();
 await wait(10);
 ctrl.dispose();
 resolvePending(freshness('rev-stale'));
 await wait(10);
 assert.equal(aborted, true);
 assert.deepEqual(updates, [], 'resposta atrasada após dispose nunca dispara atualização');

 // 401 encerra o loop sem marcar erro de reconexão
 let calls401 = 0;
 const statuses401: SyncStatus[] = [];
 const ctrl401 = new LiveSyncController({
  intervalMs: 20,
  isVisible: () => true,
  checkFreshness: async () => {
   calls401++;
   throw new RequestError('session_expired', 'Sessão encerrada.', 401);
  },
  onStatus: s => statuses401.push(s),
  onUpdate: () => undefined
 });
 ctrl401.start();
 await wait(60);
 assert.equal(calls401, 1);
 assert.deepEqual(statuses401, []);
});

test('revalidação silenciosa recebida durante carregamento ou paginação fica pendente até terminar', () => {
 // Mesmo valor já aplicado: não roda
 assert.equal(canRunSilentRefresh(0, 0, { sameKey: true, loading: false, loadingMore: false }), false);
 assert.equal(canRunSilentRefresh(2, 2, { sameKey: true, loading: false, loadingMore: false }), false);

 // Atualização (1) chega durante carregamento inicial (loading=true): aguarda sem descartar
 assert.equal(canRunSilentRefresh(1, 0, { sameKey: true, loading: true, loadingMore: false }), false);
 // Assim que loading termina, roda imediatamente sem precisar de outro incremento
 assert.equal(canRunSilentRefresh(1, 0, { sameKey: true, loading: false, loadingMore: false }), true);

 // Atualização (2) chega durante paginação (loadingMore=true): aguarda sem descartar
 assert.equal(canRunSilentRefresh(2, 1, { sameKey: true, loading: false, loadingMore: true }), false);
 // Assim que a página adicional termina, roda imediatamente
 assert.equal(canRunSilentRefresh(2, 1, { sameKey: true, loading: false, loadingMore: false }), true);

 // Chave diferente (troca de filtro/busca ainda em transição): aguarda estabilizar
 assert.equal(canRunSilentRefresh(2, 1, { sameKey: false, loading: false, loadingMore: false }), false);
});
