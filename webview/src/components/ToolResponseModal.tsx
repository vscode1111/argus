import React from 'react';
import { createPortal } from 'react-dom';
import { useEscapeKey } from '../hooks/useEscapeKey';
import modal from './shared/modal.module.css';
import tc from './ToolCall.module.css';

interface Props {
  title: string;
  content: string;
  onClose: () => void;
}

/** A tool's full response as selectable literal text. */
export function ToolResponseModal({ title, content, onClose }: Props) {
  useEscapeKey(onClose);
  return createPortal(
    <div className={modal.overlay} onClick={onClose}>
      <div className={modal.modal} role="dialog" aria-modal="true" aria-label={title} onClick={e => e.stopPropagation()}>
        <div className={modal.header}>
          <div className={modal.titleRow}><span className={modal.title} title={title}>{title}</span></div>
          <div className={modal.actions}>
            <button className={modal.close} aria-label="Close" onClick={onClose}>×</button>
          </div>
        </div>
        <div className={modal.body}>
          <pre className={tc.responseText}>{content}</pre>
        </div>
      </div>
    </div>,
    document.body,
  );
}
