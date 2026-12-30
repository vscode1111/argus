import React, { useMemo, useState, useEffect, useContext } from 'react';
import { ToolCallData } from '../types';
import { postMessage } from '../vscode';
import { useSettings } from '../contexts/SettingsContext';
import { plural } from '../utils/text';
import { countUnifiedDiff } from '../utils/unifiedDiff';
import { shellCommand } from '../utils/shellCommand';
import { usePreview, type PreviewRequest } from '../contexts/PreviewContext';
import { ShellIcon } from './ShellIcon';
import styles from './ToolCall.module.css';
import { QuestionForm } from './QuestionForm';
import { TranscriptTarget } from '../contexts/TranscriptTarget';
import { builtinName, isMcpTool, mcpAwaiting } from '../utils/mcpTool';

// The CLI can deliver AskUserQuestion's `questions` as a JSON string rather than the
// declared array, so every reader has to parse it - a throw here unmounts the whole React
// tree, and a silent miss (indexing a string) yields its first character, not a question.
function parseAskQuestions(raw: unknown): unknown[] {
  const parsed = typeof raw === 'string'
    ? (() => { try { return JSON.parse(raw); } catch { return []; } })()
    : raw;
  return Array.isArray(parsed) ? parsed : [];
}

function toolSummary(name: string, input: Record<string, unknown>): string {
  switch (name) {
    case 'Read': {
      const path = (input.file_path as string) || '';
      const offset = input.offset as number | undefined;
      const limit = input.limit as number | undefined;
      if (offset !== undefined && limit !== undefined) return `${path}:${offset}-${offset + limit}`;
      if (offset !== undefined) return `${path}:${offset}`;
      if (limit !== undefined) return `${path}:1-${limit}`;
      return path;
    }
    case 'Write':
    case 'Edit':
      return (input.file_path as string) || '';
    case 'Bash':
      return (input.description as string) || (input.command as string) || '';
    case 'Glob':
    case 'Grep':
      return (input.pattern as string) || '';
    case 'WebSearch':
      return (input.query as string) || '';
    case 'WebFetch':
      return (input.url as string) || '';
    case 'TodoWrite':
      return '';
    case 'Agent':
    case 'Task':
      return (input.description as string) || '';
    case 'AskUserQuestion': {
      const qs = parseAskQuestions(input.questions) as Array<{ header?: string }>;
      return qs[0]?.header || '';
    }
    default: {
      const first = Object.values(input).find(v => typeof v === 'string' && (v as string).length > 0);
      return (first as string) || '';
    }
  }
}

interface Props {
  call: ToolCallData;
  sessionDone?: boolean;
  count?: number;
}

const BARE_ERROR = 'The tool reported an error without details.';

const detailedTools = new Set(['Read', 'Write', 'Edit', 'Bash', 'Agent', 'AskUserQuestion', 'TodoWrite']);

/**
 * A managed worker's command as a client that is not the approval host receives it: no text and no output
 * (managedApproval.ts, summarizeCommandTool). A real command always carries its text.
 */
export function isHiddenCommand(call: ToolCallData): boolean {
  const command = call.kind === 'command' || call.kind === undefined && call.name === 'commandExecution';
  return command && typeof call.input.command !== 'string' && call.result === undefined;
}

export function hiddenCommandFailed(call: ToolCallData): boolean {
  return !!call.error || call.outcome === 'failure' || call.outcome === 'cancelled';
}

function subagentSummary(input: Record<string, unknown>): string {
  const target = typeof input.agentPath === 'string' && input.agentPath ? input.agentPath
    : typeof input.agentThreadId === 'string' ? input.agentThreadId : '';
  return [typeof input.activity === 'string' ? input.activity : '', target].filter(Boolean).join(' ');
}

export function isNameOnlyTool(call: ToolCallData, showOutput: boolean): boolean {
  if (call.error || (call.kind && call.kind !== 'generic') || detailedTools.has(call.name) || isMcpTool(call)) return false;
  if (call.result && (showOutput || call.name === 'Glob' || call.name === 'Grep')) return false;
  const summary = toolSummary(call.name, call.input);
  return !summary || summary === call.name;
}

function FileChangeIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 2h9l5 5v15H5zM14 2v5h5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
      <path d="M8 12h7m-3.5-3.5v7M8 19h7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

export function ToolCall({ call, sessionDone, count = 1 }: Props) {
  const transcriptTarget = useContext(TranscriptTarget);
  const { verboseTools, showOutput } = useSettings();
  const { input, result, error } = call;
  const name = call.kind === 'command' ? 'Bash' : call.kind === 'subAgentActivity' ? 'Subagent' : call.name;
  const builtin = builtinName(call);
  const fileChanges = useMemo(() => call.kind === 'fileChange' && Array.isArray(input.changes)
    ? input.changes.filter((change): change is { path: string; diff: string; kind?: unknown } =>
      !!change && typeof change === 'object' && typeof change.path === 'string' && typeof change.diff === 'string')
      .map(change => ({ ...change,
        status: change.kind && typeof change.kind === 'object' && 'type' in change.kind ? change.kind.type : undefined,
        ...countUnifiedDiff(change.diff),
      }))
    : [], [call.kind, input.changes]);
  const firstFileDiff = fileChanges.find(change => change.diff.trim());
  const fileChangeTotals = fileChanges.reduce((total, change) => ({
    added: total.added + change.added, removed: total.removed + change.removed,
  }), { added: 0, removed: 0 });
  const isFile = ['Read', 'Write', 'Edit'].includes(builtin);
  const bashCommand = builtin === 'Bash' ? (input.command as string) || '' : '';
  const shell = builtin === 'Bash' ? shellCommand(bashCommand) : null;
  const rawSummary = call.kind === 'subAgentActivity' ? subagentSummary(input) : toolSummary(builtin, input);
  const summary = shell && rawSummary === bashCommand ? shell.display : rawSummary;
  const showSummary = !!summary && (isFile || builtin === 'Bash' || summary !== name);
  const limit = builtin === 'Bash' ? 600 : 200;
  const preview = result ? result.slice(0, limit) + (result.length > limit ? '...' : '') : undefined;
  const previewer = usePreview();
  const [activeTab, setActiveTab] = useState(0);
  // True when the row shows two summaries: Bash's own description, then the command it ran.
  const bashDesc = builtin === 'Bash' && !!bashCommand && rawSummary !== bashCommand;
  const agentType = builtin === 'Agent' ? (input.subagent_type as string) || '' : '';
  const resultLineCount = useMemo(
    () => result ? result.trim().split('\n').filter(Boolean).length : 0,
    [result]
  );
  // A resultless tool is only genuinely "working" while its turn is live. Once the turn
  // is over the tool never will come back, so it must not keep pulsing: `done` rewrites
  // such blocks via finalizeBlocks(), but only inside `state.streaming` - a transcript
  // replayed from disk never passed through it and would otherwise pulse forever.
  const mcp = isMcpTool(call);
  const pending = (mcp ? mcpAwaiting(call) : !result) && !error && !sessionDone;
  const responseKey = `${call.id}:response`;
  const hasDiff = builtin === 'Edit' && !!(input.old_string || input.new_string);
  const oldLines = hasDiff ? String(input.old_string || '').split('\n') : [];
  const newLines = hasDiff ? String(input.new_string || '').split('\n') : [];

  const IMAGE_EXTS = /\.(jpe?g|png|gif|bmp|webp|ico|tiff?)$/i;
  const filePath = (input.file_path as string) || summary;
  const isImageFile = IMAGE_EXTS.test(filePath);

  const fileViewerContent =
    builtin === 'Read' ? result :
    builtin === 'Write' ? (input.content as string) || undefined :
    builtin === 'Edit' ? (input.new_string as string) || undefined :
    undefined;

  // What this tool's file/output preview shows. An image has no content here - the
  // bytes are stripped before the result crosses the wire, so the host fetches them
  // from the transcript by tool call id (falling back to reading the file).
  function fileRequest(): PreviewRequest | null {
    if (isImageFile) return { kind: 'toolImage', key: `${call.id}:file`, path: filePath, toolUseId: call.id };
    const content = fileViewerContent ?? result;
    if (content === undefined) return null;
    return {
      kind: 'file',
      key: `${call.id}:file`,
      path: builtin === 'Bash'
        ? (bashDesc && summary ? `${summary}: ${shell?.display}` : shell?.display || summary)
        : ((input.file_path as string) || summary),
      content,
      line: builtin === 'Read' && input.offset != null ? (input.offset as number) : undefined,
      copyText: builtin === 'Bash' ? bashCommand || undefined : undefined,
    };
  }

  function openFilePreview(): void {
    const req = fileRequest();
    if (req) previewer.open(req);
  }

  function openDiff(): void {
    previewer.open({
      kind: 'diff',
      key: `${call.id}:diff`,
      path: (input.file_path as string) || summary,
      oldString: String(input.old_string || ''),
      newString: String(input.new_string || ''),
    });
  }

  function openFileChange(path: string, diff: string): void {
    previewer.open({ kind: 'diff', key: `${call.id}:${path}:diff`, path, unifiedDiff: diff });
  }

  function openChangedFile(path: string): void {
    previewer.open({ kind: 'path', key: `${call.id}:${path}:file`, path });
  }

  // A background Bash task reports its output long after the modal was opened, so
  // push the new result into the open preview instead of leaving a stale snapshot.
  useEffect(() => {
    const req = fileRequest();
    if (req && req.kind === 'file') previewer.refresh(req);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result]);

  function handleFileClick(e: React.MouseEvent) {
    e.preventDefault();
    if (isImageFile || fileViewerContent) {
      openFilePreview();
    } else {
      postMessage({ type: 'openFile', path: summary });
    }
  }

  // Say that the command is hidden instead of drawing an empty shell icon. A row stands for `count` such commands.
  if (isHiddenCommand(call)) {
    const exitCode = (call as { exitCode?: unknown }).exitCode;
    const running = !sessionDone && (call.outcome === undefined || call.outcome === 'unknown') && typeof exitCode !== 'number';
    const failed = hiddenCommandFailed(call);
    return (
      <div className={[styles.toolCall, styles.compactCommand, failed && styles.error].filter(Boolean).join(' ')}>
        <div className={styles.toolHeader}>
          <span className={[styles.toolName, running && styles.toolNamePending].filter(Boolean).join(' ')}>{count > 1 ? 'Commands' : 'Command'}</span>
          {count > 1 && <span className={styles.toolRepeatCount}>×{count}</span>}
          <span className={styles.toolSummary} title="Command text and output are shown only to the approval host">
            hidden for a managed worker{failed ? typeof exitCode === 'number' ? `, exit ${exitCode}` : ', failed' : ''}
          </span>
        </div>
      </div>
    );
  }

  if (builtin === 'AskUserQuestion') {
    type AskQuestion = {
      question: string;
      header: string;
      multiSelect?: boolean;
      options: Array<{ label: string; description?: string }>;
    };
    const questions = parseAskQuestions(input.questions) as AskQuestion[];

    const isPending = !result;
    const target = transcriptTarget?.sessionId && transcriptTarget.workspace ? { expectedSessionId: transcriptTarget.sessionId, expectedWorkspace: transcriptTarget.workspace } : null;
    if (isPending) return <QuestionForm disabled={!target} questions={questions.map((q,index) => ({...q,id:String(index),options:q.options.map(o=>o.label),optionDescriptions:q.options.map(o=>o.description ?? '')}))} onCancel={() => { if (target) postMessage({type:'toolAnswer',id:call.id,answers:{},...target}); }} onSubmit={answers => {
      const formatted: Record<string,string> = {};
      questions.forEach((q,index) => { const value=answers[String(index)]; formatted[q.question]=Array.isArray(value)?value.join(', '):value; });
      if (target) postMessage({type:'toolAnswer',id:call.id,answers:formatted,...target});
    }} />;

    let answeredMap: Record<string, string> = {}, isCancelled = false;
    try { const parsed = JSON.parse(result || '{}'); answeredMap = parsed.answers ?? {}; isCancelled = !!parsed.cancelled; } catch { /* Non-JSON native output remains available in the tool result. */ }
    const q = questions[activeTab] ?? questions[0], rawAnswer: unknown = answeredMap[q?.question] || answeredMap[q?.header];
    const value = Array.isArray(rawAnswer) ? rawAnswer.map(String).join(', ') : typeof rawAnswer === 'string' ? rawAnswer : '';
    const selected = q?.multiSelect ? value.split(', ') : [value];
    const custom = selected.filter(v => !q?.options.some(o => o.label === v)).join(', ');
    return <div className={styles.askDialog}>
      <div className={styles.askTabBar}>{questions.map((tab,index)=><button key={index} type="button" className={[styles.askTab,activeTab===index&&styles.askTabActive].filter(Boolean).join(' ')} onClick={()=>setActiveTab(index)}>{tab.header}</button>)}</div>
      {q&&<div className={styles.askTabContent}><div className={styles.questionText}>{q.question}</div><div className={styles.questionOptions}>{[...q.options.filter(o=>o.label!=='Other'),{label:'Other'}].map(option=><div key={option.label} className={[styles.questionOption,(selected.includes(option.label)||option.label==='Other'&&!!custom)&&styles.questionOptionSelected].filter(Boolean).join(' ')}><div><div className={styles.questionOptionLabel}>{option.label}</div>{option.description&&<div className={styles.questionOptionDesc}>{option.description}</div>}{option.label==='Other'&&custom&&<div className={styles.questionOptionDesc}>{custom}</div>}</div></div>)}</div></div>}
      {isCancelled&&<div className={styles.askCancelled}>Session ended</div>}
      {!isCancelled&&Object.keys(answeredMap).length>0&&<div className={styles.askResultSummary}>User has answered your questions: {Object.entries(answeredMap).map(([q,a])=>`"${q}"="${a}"`).join(', ')}</div>}
    </div>;
  }

  if (builtin === 'TodoWrite') {
    const todos = (input.todos as Array<{ id: string; content: string; status: string }>) || [];
    return (
      <div className={styles.todoList}>
        <div className={styles.todoTitle}>
          <span className={styles.todoDot} />
          Update Todos
        </div>
        {todos.map(t => (
          <div
            key={t.id}
            className={[
              styles.todoItem,
              t.status === 'completed' && styles.todoCompleted,
              t.status === 'in_progress' && styles.todoInProgress,
              t.status === 'pending' && styles.todoPending,
            ].filter(Boolean).join(' ')}
          >
            <span className={styles.todoIcon}>
              {t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '✱' : '☐'}
            </span>
            {t.content}
          </div>
        ))}
      </div>
    );
  }

  // An MCP call is one row in both layouts: its name, the arguments (compact) and its control (A10.1).
  // Verbose only boxes the row and adds the JSON below it. The row keeps its place in the tree, so a
  // focused Response or Error button keeps focus when the layout setting changes.
  if (mcp) {
    return (
      <div className={[styles.toolCall, error && styles.error].filter(Boolean).join(' ')}>
        <div className={verboseTools ? styles.toolInput : undefined}>
          <div className={styles.toolHeader}>
            <span className={[styles.toolName, styles.mcpName, pending && styles.toolNamePending].filter(Boolean).join(' ')} title={name}>
              {name}
            </span>
            {!verboseTools && showSummary && (
              <span className={[styles.toolSummary, styles.mcpSummary].join(' ')} title={summary}>{summary}</span>
            )}
            {/* Literal text: an MCP card opens no file, whatever its arguments look like. */}
            {!pending && (result || error && result === '' ? (
              <button
                type="button"
                className={[styles.toolOutLink, error && styles.mcpError].filter(Boolean).join(' ')}
                data-preview-key={responseKey}
                onClick={() => previewer.open({
                  kind: 'text',
                  key: responseKey,
                  path: `${name} ${error ? 'error' : 'response'}`,
                  content: result || BARE_ERROR,
                })}
              >
                {error ? 'Error' : 'Response'}
              </button>
            ) : result === '' ? (
              <span className={styles.toolResultInline}>Empty response</span>
            ) : (
              <span className={styles.toolResultEmpty}>Response unavailable</span>
            ))}
          </div>
          {verboseTools && JSON.stringify(input, null, 2)}
        </div>
        {showOutput && preview !== undefined && (
          <div className={styles.toolResult}>{preview}</div>
        )}
      </div>
    );
  }

  return (
    <>
      <div className={[styles.toolCall, shell && !verboseTools && styles.compactCommand, error && styles.error].filter(Boolean).join(' ')}>
        {verboseTools ? (
          <pre className={styles.toolInput}>
            {firstFileDiff ? (
              <a className={[styles.fileChangeIcon, styles.toolFileLink, pending && styles.toolNamePending].filter(Boolean).join(' ')} href="#" aria-label="File changes" title="Open file diff" onClick={e => { e.preventDefault(); openFileChange(firstFileDiff.path, firstFileDiff.diff); }}><FileChangeIcon /></a>
            ) : call.kind === 'fileChange' ? (
              <span className={styles.fileChangeIcon} role="img" aria-label="File changes" title="File changes"><FileChangeIcon /></span>
            ) : shell ? (
                <ShellIcon shell={shell.shell} command={bashCommand} className={pending ? styles.toolNamePending : undefined} />
            ) : isFile && fileViewerContent ? (
              <a className={[styles.toolName, styles.toolFileLink, pending && styles.toolNamePending].filter(Boolean).join(' ')} href="#" onClick={handleFileClick}>{name}</a>
            ) : (
              <span className={[styles.toolName, builtin === 'js' && styles.toolNameJs, pending && styles.toolNamePending].filter(Boolean).join(' ')}>{name}</span>
            )}
            {fileChangeTotals.added > 0 && <> <span className={styles.statsAdded}>+{fileChangeTotals.added}</span></>}
            {fileChangeTotals.removed > 0 && <> <span className={styles.statsRemoved}>-{fileChangeTotals.removed}</span></>}
            {'\n'}{JSON.stringify(input, null, 2)}
          </pre>
        ) : (
          <div className={styles.toolHeader}>
            {firstFileDiff ? (
              <a className={[styles.fileChangeIcon, styles.toolFileLink, pending && styles.toolNamePending].filter(Boolean).join(' ')} href="#" aria-label="File changes" title="Open file diff" onClick={e => { e.preventDefault(); openFileChange(firstFileDiff.path, firstFileDiff.diff); }}><FileChangeIcon /></a>
            ) : call.kind === 'fileChange' ? (
              <span className={styles.fileChangeIcon} role="img" aria-label="File changes" title="File changes"><FileChangeIcon /></span>
            ) : shell ? (
                <ShellIcon shell={shell.shell} command={bashCommand} className={pending ? styles.toolNamePending : undefined} />
            ) : (
              <span className={[styles.toolName, builtin === 'js' && styles.toolNameJs, pending && styles.toolNamePending].filter(Boolean).join(' ')}>{name}</span>
            )}
            {count > 1 && <span className={styles.toolRepeatCount}>×{count}</span>}
            {fileChanges.length > 0 && (
              fileChanges.length === 1 ? (
                fileChanges[0].status === 'delete' ? (
                  <span className={[styles.toolSummary, styles.fileChangeDeleted].join(' ')} title={fileChanges[0].path}>{fileChanges[0].path}</span>
                ) : (
                  <a className={[styles.toolSummary, styles.toolFileLink, fileChanges[0].status === 'add' && styles.fileChangeAdded].filter(Boolean).join(' ')} href="#" title={fileChanges[0].path}
                    onClick={e => { e.preventDefault(); openChangedFile(fileChanges[0].path); }}>
                    {fileChanges[0].path}
                  </a>
                )
              ) : (
                <span className={styles.toolSummary} title={fileChanges.map(change => change.path).join('\n')}>{fileChanges.length} files</span>
              )
            )}
            {fileChangeTotals.added > 0 && <span className={styles.statsAdded}>+{fileChangeTotals.added}</span>}
            {fileChangeTotals.removed > 0 && <span className={styles.statsRemoved}>-{fileChangeTotals.removed}</span>}
            {fileChanges.length === 1 && firstFileDiff && (
              <a className={styles.toolOutLink} href="#" onClick={e => { e.preventDefault(); openFileChange(fileChanges[0].path, fileChanges[0].diff); }}>Diff</a>
            )}
            {builtin === 'Agent' && agentType && (
              <span className={styles.toolAgentType}>{agentType}</span>
            )}
            {showSummary && (
              isFile ? (
                <a
                  className={[styles.toolSummary, styles.toolFileLink].join(' ')}
                  href="#"
                  onClick={handleFileClick}
                  title={summary}
                >
                  {summary}
                </a>
              ) : (
                <span className={[styles.toolSummary, builtin === 'Bash' && !bashDesc && styles.toolSummaryBash, bashDesc && styles.toolSummaryDesc].filter(Boolean).join(' ')} title={builtin === 'Bash' ? bashCommand : summary}>{summary}</span>
              )
            )}
            {bashDesc && (
              <span className={[styles.toolSummary, styles.toolSummaryBash].join(' ')} title={bashCommand}>{shell?.display}</span>
            )}
            {builtin === 'Bash' && result && (
              <a
                className={[styles.toolOutLink, !sessionDone && result.startsWith('Command running in background') && styles.toolOutLinkRunning].filter(Boolean).join(' ')}
                href="#"
                onClick={e => { e.preventDefault(); openFilePreview(); }}
              >
                Out
              </a>
            )}
            {(builtin === 'Glob' || builtin === 'Grep') && result && (
              /^No (?:files|matches) found/i.test(result.trim()) ? (
                <span className={styles.toolResultEmpty}>{result!.trim()}</span>
              ) : resultLineCount <= 1 ? (
                <span className={styles.toolResultInline}>{result!.trim()}</span>
              ) : (
                <a
                  className={styles.toolResultCount}
                  href="#"
                  onClick={e => { e.preventDefault(); openFilePreview(); }}
                >
                  {plural(resultLineCount, builtin === 'Glob' ? 'file' : 'line of output', builtin === 'Glob' ? 'files' : 'lines of output')}
                </a>
              )
            )}
            {hasDiff && (
              <>
                <span className={styles.statsAdded}>+{newLines.length}</span>
                <span className={styles.statsRemoved}>-{oldLines.length}</span>
                <a
                  className={styles.toolOutLink}
                  href="#"
                  onClick={e => { e.preventDefault(); openDiff(); }}
                >
                  Diff
                </a>
              </>
            )}
          </div>
        )}
        {(fileChanges.length > 1 || (verboseTools && fileChanges.length > 0)) && (
          <div className={styles.fileChanges}>
            {fileChanges.map((change, index) => (
              <div key={`${change.path}:${index}`} className={styles.fileChangeRow}>
                {change.status === 'delete' ? (
                  <span className={[styles.fileChangePath, styles.fileChangeDeleted].join(' ')} title={change.path}>{change.path}</span>
                ) : (
                  <a className={[styles.toolFileLink, styles.fileChangePath, change.status === 'add' && styles.fileChangeAdded].filter(Boolean).join(' ')} href="#" title={change.path}
                    onClick={e => { e.preventDefault(); openChangedFile(change.path); }}>
                    {change.path}
                  </a>
                )}
                {change.added > 0 && <span className={styles.statsAdded}>+{change.added}</span>}
                {change.removed > 0 && <span className={styles.statsRemoved}>-{change.removed}</span>}
                {!!change.diff.trim() && <a className={styles.toolOutLink} href="#" onClick={e => { e.preventDefault(); openFileChange(change.path, change.diff); }}>Diff</a>}
              </div>
            ))}
          </div>
        )}
        {showOutput && preview !== undefined && call.kind !== 'fileChange' && (
          <div className={styles.toolResult}>{preview}</div>
        )}
      </div>
    </>
  );
}
