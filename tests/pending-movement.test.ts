import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
 PENDING_KEY_PREFIX, PENDING_TTL_MS, PendingMovementStore, createPendingMovement,
 pendingScopeKey, sha256Hex, type KeyValueStorage, type PendingScope
} from '../apps/web/data/pendingMovement';

function memoryStorage(): KeyValueStorage & { dump(): Record<string, string> } {
 const map = new Map<string, string>();
 return {
  get length() { return map.size; },
  key: i => [...map.keys()][i] ?? null,
  getItem: k => map.get(k) ?? null,
  setItem: (k, v) => { map.set(k, v); },
  removeItem: k => { map.delete(k); },
  dump: () => Object.fromEntries(map.entries())
 };
}

const baseScope: PendingScope = {
 origin: 'https://estoque.loja.internal',
 issuer: 'https://login.loja.internal/realms/vapt',
 subject: 'a0000000-0000-4000-8000-0000000000a1',
 organizationId: 'b0000000-0000-4000-8000-00000000a001',
 unitId: 'c0000000-0000-4000-8000-00000000c001'
};

const samplePayload = {
 eventId: '11111111-1111-4111-8111-111111111111',
 productId: '22222222-2222-4222-8222-222222222222',
 expectedVersion: 4,
 kind: 'receipt' as const,
 quantity: 12,
 reason: 'Recebimento de fornecedor'
};

test('sha256Hex coincide com node:crypto e chave de escopo é opaca', () => {
 for (const sample of ['', 'abc', 'vapt-vupt intranet çãõ 🚀']) {
  assert.equal(sha256Hex(sample), createHash('sha256').update(sample).digest('hex'));
 }
 const key = pendingScopeKey(baseScope);
 assert.ok(key.startsWith(PENDING_KEY_PREFIX));
 assert.equal(key.length, PENDING_KEY_PREFIX.length + 64);
 for (const raw of [baseScope.subject, baseScope.organizationId, baseScope.unitId, baseScope.issuer]) {
  assert.equal(key.includes(raw), false);
 }
});

test('isolamento por usuário, empresa, unidade e origem em navegador compartilhado', () => {
 const mem = memoryStorage();
 const store = new PendingMovementStore(() => mem);
 const record = createPendingMovement({ payload: samplePayload, productName: 'Café 500g', productSku: 'CAF-01', measure: 'un' }, 1_000_000);
 assert.equal(store.save(baseScope, record), true);

 // Mesmo usuário, mesma empresa e mesma unidade recupera exatamente o mesmo eventId e conteúdo
 const loaded = store.load(baseScope, 1_000_500);
 assert.deepEqual(loaded, record);

 // Outro usuário no mesmo computador compartilhado NÃO vê a pendência
 assert.equal(store.load({ ...baseScope, subject: 'a0000000-0000-4000-8000-0000000000b2' }, 1_000_500), null);
 // Outra empresa NÃO vê a pendência
 assert.equal(store.load({ ...baseScope, organizationId: 'b0000000-0000-4000-8000-00000000b002' }, 1_000_500), null);
 // Outra unidade NÃO vê a pendência
 assert.equal(store.load({ ...baseScope, unitId: 'c0000000-0000-4000-8000-00000000c002' }, 1_000_500), null);
 // Outro emissor ou origem NÃO vê a pendência
 assert.equal(store.load({ ...baseScope, issuer: 'https://outro.internal/realms/vapt' }, 1_000_500), null);
 assert.equal(store.load({ ...baseScope, origin: 'https://outra-loja.internal' }, 1_000_500), null);

 // Nenhum token ou cookie de sessão é gravado no armazenamento
 const serialized = JSON.stringify(mem.dump());
 assert.doesNotMatch(serialized, /eyJ|vv_session|token/i);
});

test('atualização de estado, limpeza por eventId, expiração e storage indisponível', () => {
 const mem = memoryStorage();
 const store = new PendingMovementStore(() => mem);
 const now = 10_000_000;
 const record = createPendingMovement({ payload: samplePayload, productName: 'Arroz 5kg', productSku: 'ARR-05', measure: 'kg' }, now);
 store.save(baseScope, record);

 store.updateStatus(baseScope, samplePayload.eventId, 'unknown', now + 500);
 assert.equal(store.load(baseScope, now + 1000)?.status, 'unknown');
 store.updateStatus(baseScope, samplePayload.eventId, 'not-recorded', now + 600);
 assert.equal(store.load(baseScope, now + 1000)?.status, 'not-recorded');

 // clear com outro eventId não apaga a pendência atual
 store.clear(baseScope, '99999999-9999-4999-8999-999999999999');
 assert.ok(store.load(baseScope, now + 1000));

 // clear com o mesmo eventId apaga
 store.clear(baseScope, samplePayload.eventId);
 assert.equal(store.load(baseScope, now + 1000), null);

 // Expiração (TTL 24h) e limpeza de entradas corrompidas
 store.save(baseScope, record);
 mem.setItem(PENDING_KEY_PREFIX + 'corrompida', '{nao-eh-json');
 assert.equal(store.load(baseScope, now + PENDING_TTL_MS + 1), null);
 assert.equal(store.purgeExpired(now + PENDING_TTL_MS + 1), 1);
 assert.equal(mem.length, 0);

 // Storage bloqueado/indisponível não quebra a aplicação
 const broken: KeyValueStorage = {
  get length(): number { throw new Error('blocked'); },
  key: () => { throw new Error('blocked'); },
  getItem: () => { throw new Error('blocked'); },
  setItem: () => { throw new Error('blocked'); },
  removeItem: () => { throw new Error('blocked'); }
 };
 const safeStore = new PendingMovementStore(() => broken);
 assert.equal(safeStore.save(baseScope, record), false);
 assert.equal(safeStore.load(baseScope), null);
 assert.equal(safeStore.purgeExpired(), 0);
});
