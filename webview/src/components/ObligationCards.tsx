import { useId, useState } from 'react';
import type { HubObligationCard } from '../../../src/shared/workdayObligations';
import type { GraphSnapshot } from '../hooks/useAgentGraph';
import { orderObligationCards, readObligationOrder, saveObligationOrder } from '../utils/obligationLayout';
import { obligationSessions } from '../utils/obligationSessions';
import { isVsCode, postMessage } from '../vscode';
import styles from './ObligationsOverlay.module.css';

interface CardProps {
  card: HubObligationCard;
  snapshot: GraphSnapshot | null;
  onOpenSession(workspace: string, id: string): void;
}

function ObligationDetails({ card, snapshot, onOpenSession }: CardProps) {
  if (!snapshot && card.goalKeys.length) return <p>Session graph unavailable.</p>;
  const sessions = snapshot ? obligationSessions(card, snapshot) : [];
  if (!sessions.length) return <p>No linked Work or Review sessions.</p>;
  return <ul className={styles.sessions} aria-label="Linked sessions">{sessions.map(session => <li key={session.id}>
    <button type="button" onClick={() => onOpenSession(session.workspace, session.id)}>
      {session.role === 'work' ? 'Work' : 'Review'} · {session.title || 'Untitled session'}
    </button>
  </li>)}</ul>;
}

function ObligationCard({ card, snapshot, onOpenSession }: CardProps) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  return <>
    <button type="button" className={styles.cardTitle} aria-expanded={expanded} aria-controls={detailsId}
      onClick={() => setExpanded(current => !current)}>{card.text}</button>
    <p>{card.company} · {card.kind} · {card.state}</p>
    {card.taskRef && <p>{card.taskRef.url
      ? <a href={card.taskRef.url} target="_blank" rel="noopener noreferrer"
        onClick={isVsCode ? event => {
          event.preventDefault();
          postMessage({ type: 'openUrl', url: card.taskRef?.url });
        } : undefined}>{card.taskRef.id}</a>
      : card.taskRef.id}</p>}
    <div id={detailsId} hidden={!expanded}>
      {expanded && <ObligationDetails card={card} snapshot={snapshot} onOpenSession={onOpenSession} />}
    </div>
  </>;
}

interface GroupProps extends Pick<CardProps, 'snapshot' | 'onOpenSession'> {
  title: string;
  group: string;
  cards: HubObligationCard[];
}

export function ObligationCards({ title, group, cards, snapshot, onOpenSession }: GroupProps) {
  const [order, setOrder] = useState(() => readObligationOrder(group));
  const [dragged, setDragged] = useState<string | null>(null);
  const headingId = useId();
  const ordered = orderObligationCards(cards, order);

  function move(from: number, to: number) {
    if (to < 0 || to >= ordered.length || to === from) return;
    const ids = ordered.map(card => card.id);
    const [id] = ids.splice(from, 1);
    ids.splice(to, 0, id);
    setOrder(ids);
    saveObligationOrder(group, ids);
  }

  return <section aria-labelledby={headingId}>
    <h4 id={headingId}>{title}</h4>
    {ordered.length ? <ul className={styles.cards}>{ordered.map((card, index) => <li
      className={styles.card} key={card.id} data-obligation-card={card.id} data-dragging={dragged === card.id}>
      <ObligationCard card={card} snapshot={snapshot} onOpenSession={onOpenSession} />
      {ordered.length > 1 && <button type="button" className={styles.drag}
        aria-label={`Move ${card.text}`} aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
        title="Drag or use the arrow keys to reorder"
        onPointerDown={event => {
          if (event.button !== 0 || !event.isPrimary) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragged(card.id);
        }}
        onPointerUp={event => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const item = event.currentTarget.closest('li');
          const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-obligation-card]');
          if (target && item?.parentElement === target.parentElement) {
            move(index, ordered.findIndex(candidate => candidate.id === target.dataset.obligationCard));
          }
          setDragged(null);
        }}
        onLostPointerCapture={() => setDragged(null)}
        onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
          event.preventDefault();
          move(index, index + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1));
        }}>↕</button>}
    </li>)}</ul> : <p>No obligations.</p>}
  </section>;
}
