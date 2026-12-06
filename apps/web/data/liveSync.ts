import type { UnitFreshness } from '../../../packages/domain/contracts';
import { isAbort, RequestError } from './http';

export type SyncStatus = 'synced' | 'reconnecting';

export const LIVE_SYNC_INTERVAL_MS = 2_000;
export const LIVE_SYNC_MAX_BACKOFF_MS = 4_000;

type PollReason = 'initial' | 'timer' | 'visible' | 'online' | 'manual';

export type LiveSyncOptions = {
 checkFreshness: (signal: AbortSignal) => Promise<UnitFreshness>;
 onUpdate: (fresh: UnitFreshness) => void;
 onStatus?: (status: SyncStatus) => void;
 isVisible?: () => boolean;
 intervalMs?: number;
 maxBackoffMs?: number;
 minTriggerGapMs?: number;
 now?: () => number;
};

/**
 * Controlador de sincronização leve por unidade (Entrega B, item 2).
 *
 * Faz consultas leves periódicas apenas enquanto a aba está visível, revalida imediatamente ao
 * retornar à aba ou após queda de conexão, e cancela/descarta qualquer resposta ao desmontar
 * ou trocar de empresa/unidade.
 */
export class LiveSyncController {
 private disposed = false;
 private inFlight: AbortController | null = null;
 private timer: ReturnType<typeof setTimeout> | null = null;
 private lastRevision: string | null = null;
 private lastAttemptAt = 0;
 private consecutiveErrors = 0;
 private hadDisconnection = false;
 private pendingImmediate = false;
 private status: SyncStatus = 'synced';

 private readonly intervalMs: number;
 private readonly maxBackoffMs: number;
 private readonly minTriggerGapMs: number;
 private readonly isVisible: () => boolean;
 private readonly now: () => number;

 constructor(private readonly options: LiveSyncOptions) {
  this.intervalMs = options.intervalMs ?? LIVE_SYNC_INTERVAL_MS;
  this.maxBackoffMs = options.maxBackoffMs ?? LIVE_SYNC_MAX_BACKOFF_MS;
  this.minTriggerGapMs = options.minTriggerGapMs ?? 400;
  this.isVisible = options.isVisible ?? (() => typeof document === 'undefined' || document.visibilityState === 'visible');
  this.now = options.now ?? (() => Date.now());
 }

 get currentStatus(): SyncStatus { return this.status; }

 start(): void {
  if (this.disposed) return;
  if (this.isVisible()) void this.poll('initial');
 }

 onVisibilityChange(): void {
  if (this.disposed) return;
  if (this.isVisible()) {
   void this.poll('visible');
  } else {
   this.clearTimer();
   this.inFlight?.abort();
   this.inFlight = null;
  }
 }

 onOffline(): void {
  if (this.disposed) return;
  this.hadDisconnection = true;
  this.setStatus('reconnecting');
 }

 onOnline(): void {
  if (this.disposed) return;
  this.hadDisconnection = true;
  if (this.isVisible()) void this.poll('online');
 }

 checkNow(): void {
  if (this.disposed) return;
  void this.poll('manual');
 }

 dispose(): void {
  this.disposed = true;
  this.clearTimer();
  this.inFlight?.abort();
  this.inFlight = null;
 }

 private setStatus(next: SyncStatus): void {
  if (this.status === next) return;
  this.status = next;
  this.options.onStatus?.(next);
 }

 private clearTimer(): void {
  if (this.timer !== null) {
   clearTimeout(this.timer);
   this.timer = null;
  }
 }

 private scheduleNext(): void {
  this.clearTimer();
  if (this.disposed || !this.isVisible()) return;
  const delay = this.consecutiveErrors === 0
   ? this.intervalMs
   : Math.min(this.intervalMs + this.consecutiveErrors * 1000, this.maxBackoffMs);
  this.timer = setTimeout(() => {
   this.timer = null;
   void this.poll('timer');
  }, delay);
 }

 private async poll(reason: PollReason): Promise<void> {
  if (this.disposed) return;
  if (reason !== 'manual' && !this.isVisible()) {
   this.clearTimer();
   return;
  }
  if (this.inFlight) {
   if (reason === 'visible' || reason === 'online' || reason === 'manual') this.pendingImmediate = true;
   return;
  }
  const nowMs = this.now();
  if (reason === 'visible' && !this.hadDisconnection && this.lastRevision !== null && nowMs - this.lastAttemptAt < this.minTriggerGapMs) {
   this.scheduleNext();
   return;
  }

  this.clearTimer();
  this.lastAttemptAt = nowMs;
  const controller = new AbortController();
  this.inFlight = controller;

  try {
   const fresh = await this.options.checkFreshness(controller.signal);
   if (this.disposed || controller.signal.aborted) return;
   this.inFlight = null;
   const recovered = this.hadDisconnection || this.consecutiveErrors > 0;
   this.consecutiveErrors = 0;
   this.hadDisconnection = false;
   this.setStatus('synced');

   const changed = this.lastRevision !== null && fresh.revision !== this.lastRevision;
   const shouldRefreshOnBaseline = this.lastRevision === null && (recovered || reason === 'visible' || reason === 'online' || reason === 'manual');
   this.lastRevision = fresh.revision;

   if (changed || recovered || shouldRefreshOnBaseline) {
    this.options.onUpdate(fresh);
   }

   if (this.pendingImmediate) {
    this.pendingImmediate = false;
    void this.poll('manual');
   } else {
    this.scheduleNext();
   }
  } catch (e) {
   if (this.inFlight === controller) this.inFlight = null;
   if (this.disposed || controller.signal.aborted || isAbort(e)) return;
   if (e instanceof RequestError && (e.kind === 'unauthenticated' || e.kind === 'session_expired')) {
    this.dispose();
    return;
   }
   this.consecutiveErrors++;
   this.hadDisconnection = true;
   this.setStatus('reconnecting');
   if (this.pendingImmediate) {
    this.pendingImmediate = false;
    this.clearTimer();
    this.timer = setTimeout(() => { this.timer = null; void this.poll('online'); }, 300);
   } else {
    this.scheduleNext();
   }
  }
 }
}
