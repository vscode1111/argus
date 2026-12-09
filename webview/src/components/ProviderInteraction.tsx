import React, { useEffect, useRef, useState } from 'react';
import type { ProviderInteraction as Interaction } from '../../../src/shared/provider';
import { postMessage } from '../vscode';
import { savedMode } from '../utils/permissionMode';
import styles from './ProviderSelector.module.css';
import action from './shared/actionButton.module.css';

interface Target { sessionId: string | null; workspace: string }
function AsyncQuestionDialog({ request, sessionId, workspace }: { request: Interaction } & Target) {
  const dialog = useRef<HTMLDivElement>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [submitted, setSubmitted] = useState(false);
  useEffect(() => { dialog.current?.querySelector<HTMLElement>('input:not([disabled]), button:not([disabled])')?.focus({ preventScroll: true }); }, []);
  const questions = request.questions ?? [];
  const complete = questions.length > 0 && questions.every(q => answers[q.id] === 'other' ? !!custom[q.id]?.trim() : !!answers[q.id]);
  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!complete || submitted || !sessionId || !workspace) return;
    const text = questions.map(q => `${q.question}\n${answers[q.id] === 'other' ? custom[q.id].trim() : answers[q.id]}`).join('\n\n');
    setSubmitted(true);
    postMessage({ type: 'send', text, mode: savedMode('codex'), expectedSessionId: sessionId, expectedWorkspace: workspace, expectedInteractionId: request.id });
  }
  return <div ref={dialog} role="dialog" className={styles.questionDialog} aria-labelledby="provider-question-title">
    <form onSubmit={submit}>
      <h2 id="provider-question-title">{request.title}</h2>
      {questions.map(q => <fieldset key={q.id} className={styles.questionField}>
        <legend>{q.question}</legend>
        {q.options.map(option => <label key={option} className={styles.questionOption}>
          <input type="radio" name={`question-${q.id}`} checked={answers[q.id] === option} onChange={() => setAnswers(previous => ({ ...previous, [q.id]: option }))} />
          <span>{option}</span>
        </label>)}
        {q.options.length > 0 && <label className={styles.questionOption}>
          <input type="radio" name={`question-${q.id}`} checked={answers[q.id] === 'other'} onChange={() => setAnswers(previous => ({ ...previous, [q.id]: 'other' }))} />
          <span>Other</span>
        </label>}
        {(answers[q.id] === 'other' || q.options.length === 0) && <input className={styles.customAnswer} aria-label={`Answer to ${q.question}`} value={custom[q.id] ?? ''}
          onChange={event => { setCustom(previous => ({ ...previous, [q.id]: event.target.value })); if (!q.options.length) setAnswers(previous => ({ ...previous, [q.id]: 'other' })); }} />}
      </fieldset>)}
      <button className={`${action.button} ${action.primary} ${styles.questionSubmit}`} type="submit" disabled={!complete || submitted || !sessionId || !workspace}>Submit answers</button>
    </form>
  </div>;
}

export function ProviderInteraction({ request, sessionId, workspace }: { request: Interaction } & Target) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const respond = (response: object) => { if (sessionId && workspace) postMessage({ type: 'providerResponse', id: request.id, response, expectedSessionId: sessionId, expectedWorkspace: workspace }); };
  if (request.sourceToolId) return null;
  if (request.async) return <AsyncQuestionDialog request={request} sessionId={sessionId} workspace={workspace} />;
  return <section className={styles.row} aria-label="Provider request" aria-live="polite">
    <strong>{request.title}</strong>
    {request.detail && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{request.detail}</pre>}
    {request.kind === 'question' ? <form onSubmit={e => { e.preventDefault(); respond({ answers }); }}>
      {request.questions?.map(q => <label key={q.id}>{q.question}
        <input required value={answers[q.id] || ''} list={`answers-${q.id}`} onChange={e => setAnswers(previous => ({ ...previous, [q.id]: e.target.value }))} />
        <datalist id={`answers-${q.id}`}>{q.options.map(option => <option key={option} value={option} />)}</datalist>
      </label>)}
      <button className={`${action.button} ${action.primary}`} type="submit" disabled={!sessionId || !workspace}>Submit answers</button>
    </form> : <div className={styles.approvalActions}>
      {(request.options || ['accept', 'decline']).map(decision => <button key={decision} className={[styles.approvalButton, decision === 'accept' ? styles.approvalAccept : styles.approvalDecline].join(' ')} type="button" disabled={!sessionId || !workspace} onClick={() => respond({ decision })}>{decision === 'accept' ? 'Allow once' : 'Decline'}</button>)}
    </div>}
  </section>;
}
