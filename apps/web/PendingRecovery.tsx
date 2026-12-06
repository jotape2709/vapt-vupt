import { useEffect, useState } from 'react';
import type { MovementRecord } from '../../packages/domain/contracts';
import { Icon } from './components';
import type { PendingMovement } from './data/pendingMovement';
import { formatQuantity, kindLabel } from './inventory';
import { formatTime } from './pages';

export type RecoveryState =
 | { name: 'checking' }
 | { name: 'confirmed'; movement: MovementRecord; replayed: boolean }
 | { name: 'pending'; detail?: string }
 | { name: 'resending' }
 | { name: 'check-error'; message: string }
 | { name: 'rejected'; message: string; currentBalance?: number };

export type PendingRecoverySession = {
 attempt: PendingMovement;
 state: RecoveryState;
};

export function isRecoveryUnresolved(state: RecoveryState): boolean {
 return state.name === 'checking' || state.name === 'pending' || state.name === 'resending' || state.name === 'check-error';
}

export function PendingRecovery({ session, canMove, onRecheck, onResend, onDiscard, onDismiss, onOpenHistory }: {
 session: PendingRecoverySession;
 canMove: boolean;
 onRecheck: () => void;
 onResend: () => void;
 onDiscard: () => void;
 onDismiss: () => void;
 onOpenHistory: (product: { id: string; name: string }) => void;
}) {
 const { attempt, state } = session;
 const [confirmDiscard, setConfirmDiscard] = useState(false);

 useEffect(() => {
  setConfirmDiscard(false);
 }, [attempt.payload.eventId, state.name]);

 const toneClass = state.name === 'confirmed' ? 'confirmed' : state.name === 'rejected' ? 'rejected' : 'pending';
 const badge =
  state.name === 'confirmed' ? { cls: 'ok', label: 'Comprovante confirmado' }
   : state.name === 'rejected' ? { cls: 'danger', label: 'Não registrada' }
    : state.name === 'checking' ? { cls: '', label: 'Consultando o servidor' }
     : state.name === 'resending' ? { cls: '', label: 'Reenviando registro' }
      : { cls: 'warning', label: 'Pendente de conferência' };

 const p = attempt.payload;
 const attemptSign = p.kind === 'receipt' ? '+' : '−';

 return <section id="pending-recovery" className={'panel pending-recovery ' + toneClass} aria-labelledby="pending-recovery-title" tabIndex={-1}
  aria-busy={state.name === 'checking' || state.name === 'resending'}>
  <div className="pending-head">
   <div>
    <p className="eyebrow">RETOMADA DE MOVIMENTAÇÃO</p>
    <h2 id="pending-recovery-title">Conferir movimentação</h2>
   </div>
   <span className={'status ' + badge.cls}>{badge.label}</span>
  </div>

  <div className="pending-body">
   {state.name === 'confirmed' ? (() => {
    const m = state.movement;
    const sign = m.kind === 'receipt' ? '+' : '−';
    return <div className="pending-receipt" role="status">
     <div className="pending-receipt-title"><Icon name="check" /><strong>Comprovante de movimentação</strong></div>
     <p>{state.replayed
      ? 'Esta movimentação já foi gravada no servidor. O saldo não foi alterado de novo.'
      : 'Movimentação confirmada pelo servidor com o identificador e o conteúdo originais.'}</p>
     <dl className="pending-details">
      <dt>Operação</dt>
      <dd><strong>{kindLabel[m.kind]}</strong> · {sign}{formatQuantity(m.quantity)} {m.measure} de {m.productName} ({m.productSku})</dd>
      <dt>Saldo</dt>
      <dd>Saldo {formatQuantity(m.balanceBefore)} → {formatQuantity(m.balanceAfter)} {m.measure}</dd>
      <dt>Motivo</dt>
      <dd>{m.reason}</dd>
      <dt>Registro</dt>
      <dd><time dateTime={m.recordedAt}>{formatTime(m.recordedAt)}</time>{m.actorName ? ` · por ${m.actorName}` : ''}</dd>
      <dt>Identificador</dt>
      <dd><code>{m.eventId}</code></dd>
     </dl>
     <div className="pending-actions">
      <button type="button" className="primary" onClick={() => onOpenHistory({ id: m.productId, name: m.productName })}>Ver histórico</button>
      <button type="button" onClick={onDismiss}>Fechar comprovante</button>
     </div>
    </div>;
   })() : <>
    <dl className="pending-details">
     <dt>Operação</dt>
     <dd><strong>{kindLabel[p.kind]}</strong> · {attemptSign}{formatQuantity(p.quantity)} {attempt.measure} de {attempt.productName} ({attempt.productSku})</dd>
     <dt>Motivo</dt>
     <dd>{p.reason}</dd>
     <dt>Identificador</dt>
     <dd><code>{p.eventId}</code></dd>
    </dl>

    {state.name === 'checking' && <p className="pending-status" role="status" aria-live="polite">
     <span className="spinner" aria-hidden="true" />Consultando o servidor pelo identificador original…
    </p>}

    {state.name === 'resending' && <p className="pending-status" role="status" aria-live="polite">
     <span className="spinner" aria-hidden="true" />Reenviando o mesmo identificador e conteúdo original ao servidor…
    </p>}

    {state.name === 'pending' && <>
     <div className="pending-callout" role="alert">
      <strong>Pendente de conferência: esta movimentação ainda não aparece no servidor.</strong>
      <p>{state.detail ? `${state.detail} ` : ''}O envio anterior pode ainda estar em trânsito ou não ter chegado ao servidor. Confira novamente ou reenvie exatamente o mesmo registro sem duplicar o saldo.</p>
      {!canMove && <p className="fine">Sua função atual permite apenas consultar o servidor; não permite reenviar movimentações.</p>}
     </div>
     {confirmDiscard ? <div className="pending-discard-box" role="alert">
      <p>Só descarte se você não quiser reenviar esta operação. Se o envio anterior ainda estiver em trânsito, ele poderá aparecer no histórico depois.</p>
      <div className="pending-actions">
       <button type="button" className="primary danger" onClick={onDiscard}>Confirmar descarte</button>
       <button type="button" onClick={() => setConfirmDiscard(false)}>Manter pendente</button>
      </div>
     </div> : <div className="pending-actions">
      <button type="button" className="primary" onClick={onRecheck}>Conferir movimentação</button>
      {canMove && <button type="button" onClick={onResend}>Reenviar o mesmo registro</button>}
      <button type="button" className="text-button" onClick={() => setConfirmDiscard(true)}>Descartar pendência</button>
     </div>}
    </>}

    {state.name === 'check-error' && <>
     <div className="pending-callout" role="alert">
      <strong>Pendente de conferência: não foi possível consultar o servidor agora.</strong>
      <p>{state.message} O identificador original continua guardado para você conferir assim que o servidor responder.</p>
     </div>
     <div className="pending-actions">
      <button type="button" className="primary" onClick={onRecheck}>Conferir movimentação</button>
     </div>
    </>}

    {state.name === 'rejected' && <>
     <div className="pending-callout danger" role="alert">
      <strong>A movimentação não foi registrada pelo servidor.</strong>
      <p>{state.message}{state.currentBalance !== undefined ? ` Saldo atual: ${formatQuantity(state.currentBalance)} ${attempt.measure}.` : ''}</p>
      <p>Nada foi alterado por esta tentativa. Feche este aviso para revisar o saldo e, se necessário, registrar uma nova movimentação.</p>
     </div>
     <div className="pending-actions">
      <button type="button" className="primary" onClick={onDismiss}>Fechar aviso</button>
     </div>
    </>}
   </>}
  </div>
 </section>;
}
