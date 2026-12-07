import { useCallback, useEffect, useRef, useState } from 'react';
import type { Gateway } from './gateway';
import { isAbort, RequestError } from './http';
import { LiveSyncController, type SyncStatus } from './liveSync';

export type Paged<T, Extra> = {
 items: T[]; extra: Extra | null; nextCursor: string | null;
 loading: boolean; refreshing: boolean; loadingMore: boolean; error: RequestError | null;
 loadMore: () => void; retry: () => void;
};

/**
 * Lista paginada com cancelamento: cada mudança de filtro (key) cancela a carga anterior e
 * ignora respostas atrasadas. "Carregar mais" acumula páginas da mesma consulta.
 * `silentRefresh` revalida em segundo plano preservando foco, páginas já abertas e dados em tela.
 */
export function usePaged<T, Extra>(
 key: string,
 refresh: number,
 load: (cursor: string | undefined, signal: AbortSignal) => Promise<{ items: T[]; nextCursor: string | null; extra: Extra }>,
 silentRefresh = 0
): Paged<T, Extra> {
 const [state, setState] = useState<{ key: string; items: T[]; extra: Extra | null; nextCursor: string | null; loading: boolean; loadingMore: boolean; error: RequestError | null }>(
  { key, items: [], extra: null, nextCursor: null, loading: true, loadingMore: false, error: null });
 const [attempt, setAttempt] = useState(0);
 const loadRef = useRef(load);
 loadRef.current = load;
 const moreController = useRef<AbortController | null>(null);
 const silentController = useRef<AbortController | null>(null);
 const pagesLoadedRef = useRef(1);

 useEffect(() => {
  const controller = new AbortController();
  moreController.current?.abort();
  silentController.current?.abort();
  pagesLoadedRef.current = 1;
  setState(s => ({ ...s, key, loading: true, error: null, ...(s.key !== key ? { items: [], extra: null, nextCursor: null } : {}) }));
  loadRef.current(undefined, controller.signal).then(page => {
   if (controller.signal.aborted) return;
   setState({ key, items: page.items, extra: page.extra, nextCursor: page.nextCursor, loading: false, loadingMore: false, error: null });
  }, e => {
   if (controller.signal.aborted || isAbort(e)) return;
   setState(s => ({ ...s, loading: false, error: e instanceof RequestError ? e : new RequestError('server_error', 'Falha inesperada.') }));
  });
  return () => controller.abort();
 }, [key, attempt, refresh]);

 const stateRef = useRef(state);
 stateRef.current = state;

 // Revalidação silenciosa disparada por sincronização em segundo plano: mantém busca, filtros,
 // foco, páginas já carregadas e dados existentes caso haja oscilação transitória de rede.
 useEffect(() => {
  if (silentRefresh === 0) return;
  const s = stateRef.current;
  if (s.key !== key || s.loading || s.loadingMore) return;
  silentController.current?.abort();
  const controller = new AbortController();
  silentController.current = controller;
  const forKey = key;
  const targetPages = Math.max(1, pagesLoadedRef.current);

  void (async () => {
   try {
    const merged: T[] = [];
    let cursor: string | undefined;
    let nextCursor: string | null = null;
    let extra: Extra | null = null;
    for (let p = 0; p < targetPages; p++) {
     const page = await loadRef.current(cursor, controller.signal);
     if (controller.signal.aborted) return;
     merged.push(...page.items);
     extra = page.extra;
     nextCursor = page.nextCursor;
     if (!nextCursor) break;
     cursor = nextCursor;
    }
    if (controller.signal.aborted) return;
    setState(cur => cur.key !== forKey ? cur : { ...cur, items: merged, extra, nextCursor, loading: false, error: null });
   } catch (e) {
    if (controller.signal.aborted || isAbort(e)) return;
    // Em falha transitória da revalidação silenciosa, preserva os dados em tela;
    // o aviso de reconexão fica a cargo do controlador de sincronização.
   }
  })();

  return () => controller.abort();
 }, [key, silentRefresh]);

 const loadMore = useCallback(() => {
  const s = stateRef.current;
  if (!s.nextCursor || s.loadingMore || s.loading) return;
  silentController.current?.abort();
  const controller = new AbortController();
  moreController.current = controller;
  const forKey = s.key;
  setState(cur => ({ ...cur, loadingMore: true }));
  loadRef.current(s.nextCursor, controller.signal).then(page => {
   if (controller.signal.aborted) return;
   pagesLoadedRef.current += 1;
   setState(cur => cur.key !== forKey ? cur : { ...cur, items: [...cur.items, ...page.items], extra: page.extra, nextCursor: page.nextCursor, loadingMore: false });
  }, e => {
   if (controller.signal.aborted || isAbort(e)) return;
   setState(cur => ({ ...cur, loadingMore: false, error: e instanceof RequestError ? e : null }));
  });
 }, []);

 useEffect(() => () => {
  moreController.current?.abort();
  silentController.current?.abort();
 }, []);

 return {
  items: state.key === key ? state.items : [], extra: state.key === key ? state.extra : null, nextCursor: state.nextCursor,
  loading: state.key !== key || (state.loading && state.items.length === 0 && !state.extra), refreshing: state.loading, loadingMore: state.loadingMore, error: state.error,
  loadMore, retry: () => setAttempt(n => n + 1)
 };
}

/**
 * Sincronização leve da unidade ativa em operação real: consulta periodicamente enquanto a aba
 * está visível, revalida ao voltar para a aba e após reconexão, sem afetar a demonstração.
 */
export function useUnitSync(gateway: Gateway, onChanged: () => void): { status: SyncStatus; checkNow: () => void } {
 const [status, setStatus] = useState<SyncStatus>('synced');
 const onChangedRef = useRef(onChanged);
 onChangedRef.current = onChanged;
 const controllerRef = useRef<LiveSyncController | null>(null);

 useEffect(() => {
  if (gateway.mode !== 'live' || !gateway.unitFreshness) {
   setStatus('synced');
   return;
  }
  const checkFreshness = (signal: AbortSignal) => gateway.unitFreshness!(signal);
  const controller = new LiveSyncController({
   checkFreshness,
   onUpdate: () => onChangedRef.current(),
   onStatus: next => setStatus(next)
  });
  controllerRef.current = controller;
  setStatus('synced');
  controller.start();

  const onVisible = () => controller.onVisibilityChange();
  const onFocus = () => { if (document.visibilityState === 'visible') controller.onVisibilityChange(); };
  const onOffline = () => controller.onOffline();
  const onOnline = () => controller.onOnline();

  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('focus', onFocus);
  window.addEventListener('offline', onOffline);
  window.addEventListener('online', onOnline);

  return () => {
   document.removeEventListener('visibilitychange', onVisible);
   window.removeEventListener('focus', onFocus);
   window.removeEventListener('offline', onOffline);
   window.removeEventListener('online', onOnline);
   controller.dispose();
   controllerRef.current = null;
  };
 }, [gateway]);

 const checkNow = useCallback(() => { controllerRef.current?.checkNow(); }, []);
 return { status, checkNow };
}

/** Atraso para busca digitada: evita uma requisição por tecla. */
export function useDebounced<T>(value: T, ms = 250) {
 const [current, setCurrent] = useState(value);
 useEffect(() => { const t = setTimeout(() => setCurrent(value), ms); return () => clearTimeout(t); }, [value, ms]);
 return current;
}
