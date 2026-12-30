import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEscapeKey } from '../hooks/useEscapeKey';
import modal from './shared/modal.module.css';
import tc from './ToolCall.module.css';
import styles from './ToolResponseModal.module.css';
import { Markdown } from '../utils/markdown';

interface Props {
  title: string;
  content: string;
  /** The opener's `data-preview-key`, where focus returns on close. */
  previewKey?: string;
  onClose: () => void;
}

/** The parsed response when the whole of it is a JSON object or array; otherwise undefined. */
export function parseJsonResponse(content: string): { value: unknown } | undefined {
  const trimmed = content.trim();
  if (!/^[[{]/.test(trimmed)) return;
  try { return { value: JSON.parse(trimmed) }; } catch { return; }
}

// A string that reads as prose (several lines or a long passage) is shown as rendered Markdown.
const isProse = (value: string) => value.includes('\n') || value.length > 160;

function JsonValue({ value }: { value: unknown }): React.ReactElement {
  if (typeof value === 'string' && isProse(value)) {
    return <div className={styles.prose} data-json-prose><Markdown breaks>{value}</Markdown></div>;
  }
  if (value === null || typeof value !== 'object') return <span className={styles.literal}>{JSON.stringify(value)}</span>;
  const entries: Array<[string | undefined, unknown]> = Array.isArray(value) ? value.map(item => [undefined, item]) : Object.entries(value);
  const [open, close] = Array.isArray(value) ? ['[', ']'] : ['{', '}'];
  if (!entries.length) return <span className={styles.punct}>{open + close}</span>;
  return <>
    <span className={styles.punct}>{open}</span>
    <div className={styles.children}>
      {entries.map(([key, item], index) => <div key={key ?? index} className={styles.entry}>
        {key !== undefined && <><span className={styles.key}>{JSON.stringify(key)}</span><span className={styles.punct}>: </span></>}
        <JsonValue value={item} />
        {index < entries.length - 1 && <span className={styles.punct}>,</span>}
      </div>)}
    </div>
    <span className={styles.punct}>{close}</span>
  </>;
}

/** A tool's full response: a JSON document as a tree with prose strings rendered as Markdown, the literal text one click away. */
export function ToolResponseModal({ title, content, previewKey, onClose }: Props) {
  useEscapeKey(onClose);
  const overlay = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLElement>(null);
  const json = useMemo(() => parseJsonResponse(content), [content]);
  const [raw, setRaw] = useState(false);
  // Focus moves into the response, so keys scroll it and cannot reach the opener behind the
  // overlay, and returns on close. Everything else on the page is inert meanwhile: a question
  // that arrives behind the overlay focuses itself on mount and would otherwise take the keys.
  // The opener is found by key: a streaming row remounts as a committed message when its turn ends.
  useEffect(() => {
    const behind = Array.from(document.body.children).filter((el): el is HTMLElement => el instanceof HTMLElement && el !== overlay.current);
    behind.forEach(el => { el.inert = true; });
    text.current?.focus();
    return () => {
      behind.forEach(el => { el.inert = false; });
      if (previewKey) document.querySelector<HTMLElement>(`[data-preview-key="${CSS.escape(previewKey)}"]`)?.focus();
    };
  }, [previewKey]);
  function keepTab(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'Tab') return;
    e.preventDefault();
    const stops = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button, [tabindex="0"]'));
    const at = stops.indexOf(document.activeElement as HTMLElement);
    stops[(at + (e.shiftKey ? stops.length - 1 : 1)) % stops.length]?.focus();
  }
  return createPortal(
    <div ref={overlay} className={modal.overlay} onClick={onClose}>
      <div className={modal.modal} role="dialog" aria-modal="true" aria-label={title} onClick={e => e.stopPropagation()} onKeyDown={keepTab}>
        <div className={modal.header}>
          <div className={modal.titleRow}><span className={modal.title} title={title}>{title}</span></div>
          <div className={modal.actions}>
            {json && (
              <button type="button" className={modal.btnOpen} aria-pressed={!raw} onClick={() => setRaw(value => !value)}
                title={raw ? 'Show the response formatted, with text fields rendered as Markdown' : 'Show the response exactly as received'}>
                {raw ? 'Formatted' : 'Raw'}
              </button>
            )}
            <button className={modal.close} aria-label="Close" onClick={onClose}>×</button>
          </div>
        </div>
        <div className={modal.body}>
          {json && !raw
            ? <div ref={text as React.RefObject<HTMLDivElement>} className={`${tc.responseText} ${styles.tree}`} tabIndex={0}><JsonValue value={json.value} /></div>
            : <pre ref={text as React.RefObject<HTMLPreElement>} className={tc.responseText} tabIndex={0}>{content}</pre>}
        </div>
      </div>
    </div>,
    document.body,
  );
}
