import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { SendApprovalRequest } from '../../../src/shared/sendApproval';
import { ApprovalHostError, sendApprovalHost } from './sendApprovalHost';
import action from './shared/actionButton.module.css';
import styles from './SendApprovals.module.css';

interface CardProps {
  preview: SendApprovalRequest;
  disabled: boolean;
  onDecision: (decision: 'send' | 'reject') => void;
}

function visibleIdentity(value: string, prose = false) {
  return Array.from(value, char => {
    const code = char.codePointAt(0)!;
    if (code >= (prose ? 0x20 : 0x21) && code <= 0x7e && char !== '\\') return char;
    return `\\u{${code.toString(16).toUpperCase().padStart(4, '0')}}`;
  }).join('');
}

function ApprovalCard({ preview, disabled, onDecision }: CardProps) {
  const { company, channel, destination, replyTo, text, referencedHeads, checks } = preview.envelope;
  const unsupported = checks.some(check => check.result === 'unsupported');
  return (
    <article className={styles.card} aria-label="Send approval">
      <h2>{channel} · {destination.alias}</h2>
      <dl className={styles.details}>
        <dt>Company</dt><dd>{company}</dd>
        <dt>Account</dt><dd>{destination.account}</dd>
        <dt>Destination</dt><dd>{destination.resource}</dd>
        {destination.thread !== null && <><dt>Thread</dt><dd>{destination.thread}</dd></>}
        {replyTo !== null && <><dt>Reply to</dt><dd>{replyTo}</dd></>}
      </dl>
      <h3>Message</h3>
      <pre className={styles.text}>{text}</pre>
      {referencedHeads.length > 0 && <>
        <h3>Revisions</h3>
        <ul>{referencedHeads.map(({ pr, headSha, base }, index) => (
          <li key={index} className={styles.revision}>
            {pr.channel} · <code>{visibleIdentity(pr.repo)}</code> #{pr.number}<br />
            Base <code>{visibleIdentity(base)}</code><br />
            Head <code>{headSha}</code>
          </li>
        ))}</ul>
      </>}
      {checks.length > 0 && <>
        <h3>Checks</h3>
        <ul>{checks.map(({ claim, result, observedAt }, index) => (
          <li key={index} className={result === 'unsupported' ? styles.warning : undefined}>
            {result === 'unsupported' ? 'Unsupported' : 'Supported'} · <span className={styles.check}>{visibleIdentity(claim, true)}</span><br />
            <time dateTime={observedAt}>{observedAt}</time>
          </li>
        ))}</ul>
      </>}
      {unsupported && <p className={styles.warning}>Send is unavailable because a check is unsupported.</p>}
      <div className={styles.actions}>
        <button type="button" className={`${action.button} ${action.secondary}`} disabled={disabled}
          onClick={() => onDecision('reject')}>Reject</button>
        <button type="button" className={`${action.button} ${action.primary}`} disabled={disabled || unsupported}
          onClick={() => onDecision('send')}>Send</button>
      </div>
    </article>
  );
}

type WatchState =
  | { status: 'loading' | 'sign-in' | 'disconnected' }
  | { status: 'ready'; previews: SendApprovalRequest[] };

export function SendApprovals() {
  const [watch, setWatch] = useState<WatchState>({ status: 'loading' });
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let retired = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const previews = await sendApprovalHost.watch();
        if (retired) return;
        setWatch({ status: 'ready', previews });
        timer = setTimeout(read, 3000);
      } catch (error) {
        if (!retired) setWatch({ status: error instanceof ApprovalHostError && error.status === 401 ? 'sign-in' : 'disconnected' });
      }
    }
    void read();
    return () => { retired = true; clearTimeout(timer); };
  }, [revision]);

  function refresh() {
    setWatch({ status: 'loading' });
    setRevision(current => current + 1);
  }

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    inFlight.current = true;
    setPending(true);
    setNotice('');
    try {
      await sendApprovalHost.login(String(fields.get('user')), String(fields.get('password')));
      refresh();
    } catch (error) {
      setNotice(error instanceof ApprovalHostError && error.status === 429
        ? 'Too many sign-in attempts. Try again shortly.' : 'Sign-in failed. Check your credentials and connection.');
    } finally {
      form.reset();
      inFlight.current = false;
      setPending(false);
    }
  }

  async function decide(preview: SendApprovalRequest, decision: 'send' | 'reject') {
    if (watch.status !== 'ready' || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setNotice('Verify with your authenticator to record this decision.');
    try {
      await sendApprovalHost.decide(preview, decision);
      setNotice(decision === 'send' ? 'Grant approved.' : 'Request rejected.');
    } catch {
      setNotice('Decision could not be confirmed. Review the refreshed requests before acting again.');
    } finally {
      refresh();
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <div className={styles.surface}>
      <main className={styles.page}>
        <h1>Send approvals</h1>
        <div role="status">{notice}</div>
        {watch.status === 'loading' && <p role="status">Checking for requests…</p>}
        {watch.status === 'disconnected' && <p>
          Connection unavailable. <button type="button" className={`${action.button} ${action.secondary}`}
            onClick={refresh}>Retry</button>
        </p>}
        {watch.status === 'sign-in' && <form className={styles.card} onSubmit={signIn}>
          <label>Operator<input name="user" autoComplete="username" required /></label>
          <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
          <button type="submit" className={`${action.button} ${action.primary}`} disabled={pending}>Sign in</button>
        </form>}
        {watch.status === 'ready' && (watch.previews.length ? watch.previews.map(preview => (
          <ApprovalCard key={preview.requestId} preview={preview} disabled={pending}
            onDecision={decision => { void decide(preview, decision); }} />
        )) : <p>No pending requests.</p>)}
      </main>
    </div>
  );
}
