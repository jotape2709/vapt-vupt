import { z } from 'zod';
import { MovementCreateSchema, type MovementCreate } from '../../../packages/domain/contracts';
import { ProductSchema } from '../../../packages/domain';

export const PENDING_KEY_PREFIX = 'vv.pending_move.v1.';
/** Validade máxima de uma pendência local em terminal compartilhado (24 h). */
export const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

export type PendingScope = {
 origin: string;
 issuer: string;
 subject: string;
 organizationId: string;
 unitId: string;
};

export const PendingMovementSchema = z.object({
 v: z.literal(1),
 payload: MovementCreateSchema,
 productName: z.string().min(1).max(120),
 productSku: z.string().min(1).max(40),
 measure: ProductSchema.shape.unit,
 createdAt: z.string(),
 expiresAt: z.string(),
 status: z.enum(['sending', 'unknown', 'not-recorded'])
}).strict();

export type PendingMovement = z.infer<typeof PendingMovementSchema>;

/* ---------- SHA-256 síncrono (FIPS 180-4) para chaves opacas sem corrida assíncrona ---------- */

const K = new Uint32Array([
 0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

export function sha256Hex(text: string): string {
 const data = new TextEncoder().encode(text);
 const bitLen = data.length * 8;
 const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
 const buf = new Uint8Array(paddedLen);
 buf.set(data);
 buf[data.length] = 0x80;
 const view = new DataView(buf.buffer);
 view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
 view.setUint32(paddedLen - 4, bitLen >>> 0, false);

 let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
 let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
 const w = new Uint32Array(64);

 for (let offset = 0; offset < paddedLen; offset += 64) {
  for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
  for (let i = 16; i < 64; i++) {
   const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
   const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
   w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
  }
  let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
  for (let i = 0; i < 64; i++) {
   const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
   const ch = (e & f) ^ (~e & g);
   const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
   const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
   const maj = (a & b) ^ (a & c) ^ (b & c);
   const t2 = (S0 + maj) >>> 0;
   h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
  }
  h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
  h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
 }
 return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => v.toString(16).padStart(8, '0')).join('');
}

/**
 * Chave opaca com escopo por instalação (origin), provedor+pessoa (issuer, subject),
 * empresa (organizationId) e unidade (unitId). Nenhum identificador bruto vai para a chave.
 */
export function pendingScopeKey(scope: PendingScope): string {
 const canonical = [scope.origin, scope.issuer, scope.subject, scope.organizationId, scope.unitId].join('\u0000');
 return PENDING_KEY_PREFIX + sha256Hex(canonical);
}

export function createPendingMovement(
 input: { payload: MovementCreate; productName: string; productSku: string; measure: PendingMovement['measure'] },
 nowMs = Date.now(),
 ttlMs = PENDING_TTL_MS
): PendingMovement {
 return PendingMovementSchema.parse({
  v: 1,
  payload: input.payload,
  productName: input.productName,
  productSku: input.productSku,
  measure: input.measure,
  createdAt: new Date(nowMs).toISOString(),
  expiresAt: new Date(nowMs + ttlMs).toISOString(),
  status: 'sending'
 });
}

export type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

function defaultStorage(): KeyValueStorage | null {
 try { return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null; }
 catch { return null; }
}

function isExpired(record: PendingMovement, nowMs: number): boolean {
 const exp = Date.parse(record.expiresAt);
 return !Number.isFinite(exp) || exp <= nowMs;
}

/**
 * Armazenamento mínimo da movimentação em trânsito ou de resultado incerto.
 * Nunca guarda catálogo, saldo, cookie ou token; grava antes do envio e remove ao confirmar.
 */
export class PendingMovementStore {
 constructor(private readonly getStorage: () => KeyValueStorage | null = defaultStorage) {}

 save(scope: PendingScope, record: PendingMovement): boolean {
  const storage = this.getStorage();
  if (!storage) return false;
  try {
   const valid = PendingMovementSchema.parse(record);
   storage.setItem(pendingScopeKey(scope), JSON.stringify(valid));
   return true;
  } catch {
   return false;
  }
 }

 load(scope: PendingScope, nowMs = Date.now()): PendingMovement | null {
  const storage = this.getStorage();
  if (!storage) return null;
  const key = pendingScopeKey(scope);
  try {
   const raw = storage.getItem(key);
   if (!raw) return null;
   const parsed = PendingMovementSchema.safeParse(JSON.parse(raw));
   if (!parsed.success || isExpired(parsed.data, nowMs)) {
    storage.removeItem(key);
    return null;
   }
   return parsed.data;
  } catch {
   try { storage.removeItem(key); } catch { /* ignore */ }
   return null;
  }
 }

 updateStatus(scope: PendingScope, eventId: string, status: PendingMovement['status'], nowMs = Date.now()): void {
  const current = this.load(scope, nowMs);
  if (!current || current.payload.eventId !== eventId) return;
  this.save(scope, { ...current, status });
 }

 clear(scope: PendingScope, eventId?: string): void {
  const storage = this.getStorage();
  if (!storage) return;
  const key = pendingScopeKey(scope);
  try {
   if (eventId) {
    const raw = storage.getItem(key);
    if (!raw) return;
    const parsed = PendingMovementSchema.safeParse(JSON.parse(raw));
    if (parsed.success && parsed.data.payload.eventId !== eventId) return;
   }
   storage.removeItem(key);
  } catch { /* ignore */ }
 }

 /** Remove pendências vencidas ou corrompidas de qualquer escopo no navegador compartilhado. */
 purgeExpired(nowMs = Date.now()): number {
  const storage = this.getStorage();
  if (!storage) return 0;
  const keys: string[] = [];
  try {
   for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k && k.startsWith(PENDING_KEY_PREFIX)) keys.push(k);
   }
  } catch { return 0; }
  let removed = 0;
  for (const key of keys) {
   try {
    const raw = storage.getItem(key);
    const parsed = raw ? PendingMovementSchema.safeParse(JSON.parse(raw)) : null;
    if (!parsed?.success || isExpired(parsed.data, nowMs)) {
     storage.removeItem(key);
     removed++;
    }
   } catch {
    try { storage.removeItem(key); removed++; } catch { /* ignore */ }
   }
  }
  return removed;
 }
}

export const pendingMovementStore = new PendingMovementStore();
