import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useEscapeKey } from '../hooks/useEscapeKey';
import modal from './shared/modal.module.css';
import tc from './ToolCall.module.css';

interface Props {
  title: string;
  content: string;
  /** The opener's `data-preview-key`, where focus returns on close. */
  previewKey?: string;
  onClose: () => void;
}

/** A tool's full response as selectable literal text. */
export function ToolResponseModal({ title, content, previewKey, onClose }: Props) {
  useEscapeKey(onClose);
  const overlay = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLPreElement>(null);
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
            <button className={modal.close} aria-label="Close" onClick={onClose}>×</button>
          </div>
        </div>
        <div className={modal.body}>
          <pre ref={text} className={tc.responseText} tabIndex={0}>{content}</pre>
        </div>
      </div>
    </div>,
    document.body,
  );
}
