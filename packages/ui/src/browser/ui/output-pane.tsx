import { Fragment } from 'preact';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { OutputLineComment } from '../../contract/ui-api-contract';
import { formatUsd } from '../presentation/node-presentation';
import { inlineSpans, outputFacts, provenanceSections, tableGroups } from '../presentation/output-presentation';
import type { InlineSpan, JsonNode, MarkdownRow, OutputPlan, ProvenanceSection, SliceCard } from '../presentation/output-presentation';
import { plural, prName, stepOutputName } from '../presentation/review-presentation';
import { outputView, router } from '../services';
import { reviewLink, selectedOutput, stepNodes } from '../state/review-reducer';
import type { ReviewShown, ReviewState } from '../state/review-state';
import { canComment, commentsByLine, takesOutputComments } from '../state/output-view-reducer';
import type { OutputViewState } from '../state/output-view-state';
import { Empty, Skeleton } from './glyph';
import { TooLargeNote } from './too-large';

/** A subject of the same review, as a link that keeps the review base asked for. */
function reviewHref(state: ReviewState, shown: ReviewShown): string {
  return router.href(reviewLink(state, shown));
}

/**
 * The step output shown in the review: its header (Viewed toggle, ask buddy), and two tabs, the
 * output rendered by type (with its line comments on md and summary, and the step's overall
 * comment) and How it was made.
 */
export function OutputPane({ state }: { readonly state: ReviewState }) {
  const picked = selectedOutput(state);
  const shown = state.shown;
  useEffect(() => {
    if (picked !== undefined) {
      outputView.open(state.runId, picked.node, picked.output?.name);
    }
  }, [state.runId, picked?.node, picked?.output?.name]);
  useEffect(() => () => outputView.close(), []);
  const view = outputView.state.value;
  if (shown?.kind !== 'step') {
    return <div class="rvm" />;
  }
  if (picked === undefined) {
    return (
      <div class="rvm" data-step={shown.path}>
        {state.steps === null && state.stepsError === null ? <div class="ovb"><Skeleton lines={8} full /></div> : <Empty title="No such step">This run lists no step <code>{shown.path}</code>.</Empty>}
      </div>
    );
  }
  const current = view !== null && view.path === picked.node.path && view.runId === state.runId ? view : null;
  return (
    <div class="rvm ovw" data-step={picked.node.path}>
      <OutputHead state={state} view={current} />
      <div class="tabs ovtb" role="tablist">
        <button class={`tab${current?.tab !== 'making' ? ' on' : ''}`} role="tab" aria-selected={current?.tab !== 'making'} onClick={() => outputView.setTab('output')}>Output</button>
        <button class={`tab${current?.tab === 'making' ? ' on' : ''}`} role="tab" aria-selected={current?.tab === 'making'} onClick={() => outputView.setTab('making')}>How it was made</button>
      </div>
      <div class="ovb">
        {current === null
          ? <Skeleton lines={8} full />
          : current.tab === 'making' ? <MakingTab state={state} view={current} /> : <OutputTab view={current} />}
      </div>
    </div>
  );
}

function OutputHead({ state, view }: { readonly state: ReviewState; readonly view: OutputViewState | null }) {
  const picked = selectedOutput(state);
  if (picked === undefined) {
    return null;
  }
  const { node, output } = picked;
  const provenance = view?.provenance ?? null;
  const ready = view?.status === 'ready';
  const viewed = view?.viewed ?? output?.viewed ?? false;
  const run = [formatUsd(provenance?.costUsd), provenance?.turns === undefined ? '' : plural(provenance.turns, 'turn')].filter(part => part !== '').join(' · ');
  return (
    <div class="ovh">
      <div class="ovn">
        <span class="mono ovp">{stepOutputName(node.path, output?.name ?? 'summary')}</span>
        <span class="sp" />
        <button
          class={`ovv${viewed ? ' on' : ''}`}
          aria-pressed={viewed}
          disabled={!ready}
          title={ready ? 'Marked at this version of the output: a rerun that changes it unmarks it.' : 'Nothing to mark: the output is not shown.'}
          onClick={() => void outputView.setViewed(!viewed)}
        >
          {viewed ? '✓ Viewed' : 'Viewed'}
        </button>
        <button class="sec" title="Ask the step's Review Buddy about this output." disabled={view === null} onClick={() => outputView.ask()}>
          ask buddy
        </button>
      </div>
      <div class="ovf mono">
        {node.label}
        {output !== undefined && <> · {outputFacts(output)}</>}
        {run !== '' && <> · {run}</>}
        {provenance?.reusedFrom !== undefined && <> · reused from {provenance.reusedFrom}</>}
      </div>
      {view?.error !== null && view?.error !== undefined && (
        <div class="ovx" role="alert">
          <span>{view.error}</span>
          <button class="ovxx" aria-label="Dismiss" onClick={() => outputView.dismiss()}>×</button>
        </div>
      )}
    </div>
  );
}

/** Where a phone writes comments: a tap on a line, or on one of its comments, opens a sheet instead of a field in the page. */
export interface LineTaps {
  readonly onLine: (line: number) => void;
  readonly onComment: (comment: OutputLineComment) => void;
}

/** The output rendered by type, or why it can't be shown, and the step's overall comment. */
export function OutputTab({ view, taps }: { readonly view: OutputViewState; readonly taps?: LineTaps }) {
  switch (view.status) {
    case 'loading':
      return <Skeleton lines={8} full />;
    case 'error':
      return (
        <div class="ban ovban">
          <i class="g F" />
          <span>{view.words?.title}: {view.words?.text}</span>
          <span class="sp" />
          <button class="sec" onClick={() => outputView.retry()}>Retry</button>
        </div>
      );
    case 'ready':
      return view.plan === null ? null : <><PlanView plan={view.plan} view={view} taps={taps} /><OverallComment view={view} /></>;
    case 'didnt-run':
      return <Empty title={view.words?.title ?? ''}>{view.words?.text}</Empty>;
    case 'too-large':
      return (
        <>
          {view.output !== null && <TooLargeNote text={`${view.words?.title ?? ''}: ${view.words?.text ?? ''}`} runId={view.runId} path={view.path} file={{ kind: 'output', name: view.output }} />}
          <OverallComment view={view} />
        </>
      );
    default:
      return <><Empty title={view.words?.title ?? ''}>{view.words?.text}</Empty><OverallComment view={view} /></>;
  }
}

function PlanView({ plan, view, taps }: { readonly plan: OutputPlan; readonly view: OutputViewState; readonly taps: LineTaps | undefined }) {
  switch (plan.kind) {
    case 'markdown':
      return <MarkdownView plan={plan} view={view} taps={taps} />;
    case 'slices':
      return <SlicesView cards={plan.cards} tree={plan.tree} />;
    case 'json':
      return <div class="ovj"><JsonTree node={plan.tree} /></div>;
    case 'text':
      return (
        <>
          {plan.note !== undefined && <div class="ovnote">{plan.note}</div>}
          <div class="ovl ovpre">
            {plan.lines.map((line, i) => <Line key={i} line={i + 1}>{line}</Line>)}
          </div>
        </>
      );
  }
}

/** What a gutter row needs to take comments: the output view, its comments by line, and on a phone where a tap goes. */
interface Comments {
  readonly view: OutputViewState;
  readonly byLine: ReadonlyMap<number, readonly OutputLineComment[]>;
  readonly taps?: LineTaps | undefined;
}

/**
 * One gutter row: the source line number (the comment anchor) and its content; where the output
 * takes comments, the number opens a composer, and the line's comments follow it. With `taps` the
 * whole row is the target, and writing happens where they lead.
 */
function Line({ line, kind, comments, children }: { readonly line: number; readonly kind?: string; readonly comments?: Comments | undefined; readonly children: ComponentChildren }) {
  const commentable = comments !== undefined && canComment(comments.view, line);
  const thread = comments?.byLine.get(line) ?? [];
  const taps = comments?.taps;
  const composing = taps === undefined && comments?.view.commentLine === line;
  const start = (): void => taps === undefined ? outputView.startComment(line) : taps.onLine(line);
  return (
    <>
      {commentable
        ? <button class="ovno ovnc" id={`L${line}`} data-line={line} title={`Comment on line ${line}`} aria-label={`Comment on line ${line}`} onClick={start}>{line}</button>
        : <span class="ovno" id={`L${line}`} data-line={line}>{line}</span>}
      <div class={`ovc${kind !== undefined ? ` k-${kind}` : ''}${thread.length > 0 || composing ? ' cm' : ''}`} onClick={commentable && taps !== undefined ? start : undefined}>{children}</div>
      {(thread.length > 0 || composing) && (
        <div class="ovcm" data-comments={line}>
          {thread.map(comment => taps === undefined
            ? <LineComment key={comment.id} comment={comment} />
            : <button key={comment.id} type="button" class="p-cmt" data-comment={comment.id} onClick={() => taps.onComment(comment)}>{comment.text}</button>)}
          {composing && <Composer line={line} />}
        </div>
      )}
    </>
  );
}

/** Ctrl/Cmd+Enter saves, Escape cancels: the keys of every comment field here. */
function keys(save: () => void, cancel: () => void) {
  return (event: KeyboardEvent): void => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      save();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
    }
  };
}

/** A new comment on a line; it stays open with its text when the save fails. */
function Composer({ line }: { readonly line: number }) {
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  const save = (): void => {
    if (saving || text.trim() === '') {
      return;
    }
    setSaving(true);
    void outputView.saveComment(text).finally(() => setSaving(false));
  };
  return (
    <div class="ovcf">
      <textarea
        ref={field}
        rows={2}
        placeholder={`Comment on line ${line}`}
        aria-label={`Comment on line ${line}`}
        value={text}
        onInput={event => setText(event.currentTarget.value)}
        onKeyDown={keys(save, () => outputView.cancelComment())}
      />
      <div class="ovca">
        <button class="pri" disabled={saving || text.trim() === ''} onClick={save}>{saving ? 'Saving…' : 'Comment'}</button>
        <button class="sec" onClick={() => outputView.cancelComment()}>Cancel</button>
      </div>
    </div>
  );
}

/** One saved line comment: its text, and edit, remove and ask buddy. */
function LineComment({ comment }: { readonly comment: OutputLineComment }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (write: () => Promise<boolean>, after?: () => void): void => {
    setBusy(true);
    void write().then(ok => {
      if (ok) {
        after?.();
      }
    }).finally(() => setBusy(false));
  };
  if (editing !== null) {
    const save = (): void => {
      if (editing.trim() === comment.text) {
        setEditing(null);
        return;
      }
      run(() => outputView.editComment(comment.id, editing), () => setEditing(null));
    };
    return (
      <div class="ovcf" data-comment={comment.id}>
        <textarea rows={2} aria-label="Edit comment" value={editing} onInput={event => setEditing(event.currentTarget.value)} onKeyDown={keys(save, () => setEditing(null))} />
        <div class="ovca">
          <button class="pri" disabled={busy || editing.trim() === ''} onClick={save}>Save</button>
          <button class="sec" onClick={() => setEditing(null)}>Cancel</button>
        </div>
      </div>
    );
  }
  return (
    <div class="ovcmi" data-comment={comment.id}>
      <div class="ovct">{comment.text}</div>
      <div class="ovca">
        <button class="lnk" disabled={busy} onClick={() => setEditing(comment.text)}>edit</button>
        <button class="lnk" disabled={busy} onClick={() => run(() => outputView.removeComment(comment.id))}>remove</button>
        <button class="lnk" onClick={() => outputView.ask(comment.line, comment.id)}>ask buddy</button>
      </div>
    </div>
  );
}

/** The step's one overall comment, below the output; saved on Save, Ctrl/Cmd+Enter or leaving the field. */
function OverallComment({ view }: { readonly view: OutputViewState }) {
  const [text, setText] = useState(view.overall);
  const [saving, setSaving] = useState(false);
  // A save here, or one relayed from another tab, replaces what the field holds.
  useEffect(() => setText(view.overall), [view.overall, view.path]);
  if (!view.reviewLoaded) {
    return null;
  }
  const dirty = text.trim() !== view.overall;
  const save = (): void => {
    if (!dirty || saving) {
      return;
    }
    setSaving(true);
    void outputView.setOverall(text).finally(() => setSaving(false));
  };
  return (
    <section class="ovov" aria-label="Overall comment">
      <h3>Overall comment <span class="nt">on the step, not one line</span></h3>
      <textarea
        rows={3}
        placeholder="What do you think of this step's outputs as a whole?"
        aria-label="Overall comment on the step"
        value={text}
        onInput={event => setText(event.currentTarget.value)}
        onBlur={save}
        onKeyDown={keys(save, () => setText(view.overall))}
      />
      {dirty && (
        <div class="ovca">
          <button class="pri" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</button>
          <button class="sec" onClick={() => setText(view.overall)}>Discard</button>
        </div>
      )}
    </section>
  );
}

function Inline({ text }: { readonly text: string }) {
  return <Spans spans={inlineSpans(text)} />;
}

function Spans({ spans }: { readonly spans: readonly InlineSpan[] }) {
  return (
    <>
      {spans.map((span, i) => {
        switch (span.kind) {
          case 'code':
            return <code key={i}>{span.text}</code>;
          case 'b':
            return <b key={i}>{span.children !== undefined ? <Spans spans={span.children} /> : span.text}</b>;
          case 'i':
            return <i key={i}>{span.children !== undefined ? <Spans spans={span.children} /> : span.text}</i>;
          case 'text':
            return span.text;
        }
      })}
    </>
  );
}

function MarkdownView({ plan, view, taps }: { readonly plan: Extract<OutputPlan, { kind: 'markdown' }>; readonly view: OutputViewState; readonly taps: LineTaps | undefined }) {
  const comments = takesOutputComments(view) ? { view, byLine: commentsByLine(view), taps } : undefined;
  const jump = (line: number): void => {
    document.getElementById(`L${line}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  const line = (row: MarkdownRow) => <Line key={row.line} line={row.line} kind={row.kind} comments={comments}><MarkdownRowView row={row} /></Line>;
  return (
    <>
      {plan.contents.length > 1 && (
        <nav class={`ovtoc${plan.stickyContents ? ' st' : ''}`} aria-label="Contents">
          {plan.contents.map(entry => <button key={entry.line} class={`l${entry.level}`} onClick={() => jump(entry.line)}>{entry.text}</button>)}
        </nav>
      )}
      <div class="ovl ovmd">
        {taps === undefined
          ? plan.rows.map(line)
          : tableGroups(plan.rows).map(group => group.columns === undefined
            ? group.rows.map(line)
            : <div key={`t${group.rows[0]?.line ?? 0}`} class="ovl p-table" style={{ '--columns': group.columns }}>{group.rows.map(line)}</div>)}
      </div>
    </>
  );
}

function MarkdownRowView({ row }: { readonly row: MarkdownRow }) {
  switch (row.kind) {
    case 'li':
      return <span class="li" style={{ paddingLeft: `${(row.depth ?? 0) * 16}px` }}><span class="bu">{row.ordered === true ? '·' : '•'}</span><span class="lt"><Inline text={row.text} /></span></span>;
    case 'code':
      return <code class="cd">{row.text === '' ? ' ' : row.text}</code>;
    case 'rule':
      return <hr />;
    case 'tr':
      return (
        <span class={`tr${row.header === true ? ' th' : ''}`} role="row" style={{ gridTemplateColumns: `repeat(${row.columns ?? 1}, minmax(0, 1fr))` }}>
          {(row.cells ?? []).map((cell, i) => <span key={i} role={row.header === true ? 'columnheader' : 'cell'}><Inline text={cell} /></span>)}
        </span>
      );
    default:
      return <Inline text={row.text} />;
  }
}

function SlicesView({ cards, tree }: { readonly cards: readonly SliceCard[]; readonly tree: JsonNode }) {
  const [mode, setMode] = useState<'readable' | 'json'>('readable');
  return (
    <>
      <div class="segb ovseg" role="group" aria-label="Slice list view">
        <button class={mode === 'readable' ? 'on' : ''} onClick={() => setMode('readable')}>Readable</button>
        <button class={mode === 'json' ? 'on' : ''} onClick={() => setMode('json')}>JSON</button>
      </div>
      {mode === 'json'
        ? <div class="ovj"><JsonTree node={tree} /></div>
        : cards.map((card, i) => (
          <div key={card.id} class="ovs" data-slice={card.id}>
            <h4><span class="mono fnt">{String(i + 1).padStart(2, '0')}</span> {card.title} <span class="mono fnt">{card.id}</span></h4>
            {card.description !== '' && <p>{card.description}</p>}
            {card.repos.length > 0 && <div class="ovsf"><span>repos</span> <span class="mono">{card.repos.join(', ')}</span></div>}
            {card.dependsOn.length > 0 && <div class="ovsf"><span>depends on</span> <span class="mono">{card.dependsOn.join(', ')}</span></div>}
            {card.acceptance.length > 0 && (
              <>
                <div class="ovsf"><span>acceptance</span></div>
                <ul>{card.acceptance.map((line, k) => <li key={k}>{line}</li>)}</ul>
              </>
            )}
          </div>
        ))}
    </>
  );
}

function JsonTree({ node }: { readonly node: JsonNode }) {
  const key = node.key !== undefined ? <><span class="k">{JSON.stringify(node.key)}</span>: </> : null;
  if (node.kind === 'leaf') {
    return <div class="lf">{key}<span class={node.type}>{node.value}</span></div>;
  }
  const [open, close] = node.kind === 'array' ? ['[', ']'] : ['{', '}'];
  return (
    <details open={node.open}>
      <summary>{key}{open}<span class="fnt"> {node.count} </span>{close}</summary>
      {node.children.map((child, i) => <JsonTree key={i} node={child} />)}
    </details>
  );
}

/** How the step's outputs were made, from its provenance. */
export function MakingTab({ state, view }: { readonly state: ReviewState; readonly view: OutputViewState }) {
  if (view.provenance === null) {
    if (view.status === 'didnt-run') {
      return <Empty title={view.words?.title ?? ''}>{view.words?.text}</Empty>;
    }
    return view.provenanceError !== null
      ? <div class="ban ovban"><i class="g F" /><span>Couldn't load how this step was made: {view.provenanceError}</span></div>
      : <Skeleton lines={8} full />;
  }
  return <div class="ovm">{provenanceSections(view.provenance).map((section, i) => <MakingSection key={i} state={state} view={view} section={section} />)}</div>;
}

function MakingSection({ state, view, section }: { readonly state: ReviewState; readonly view: OutputViewState; readonly section: ProvenanceSection }) {
  switch (section.kind) {
    case 'prompt':
    case 'command':
      return <section><h3>{section.title} <span class="nt">{section.note}</span></h3><pre>{section.text}</pre></section>;
    case 'instructions':
      return (
        <section>
          <h3>{section.title}</h3>
          {section.tooLarge !== undefined
            ? <><div class="mono">{section.path}</div><TooLargeNote tooLarge={section.tooLarge} runId={view.runId} path={view.path} file={{ kind: 'instructions' }} /></>
            : section.text === undefined
              ? <div class="mono">{section.path}</div>
              : <details><summary class="mono">{section.path}</summary><pre>{section.text}</pre></details>}
        </section>
      );
    case 'context':
      return (
        <section>
          <h3>{section.title}</h3>
          {section.files.length === 0
            ? <div class="fnt">No context files.</div>
            : (
              <ul class="ovctx">
                {section.files.map((file, i) => (
                  <li key={i}>
                    {file.tooLarge !== undefined && file.index !== undefined
                      ? <><span class="lb">{file.label}</span><span class="mono pth">{file.path}</span><TooLargeNote tooLarge={file.tooLarge} runId={view.runId} path={view.path} file={{ kind: 'context', index: file.index }} /></>
                      : file.text === undefined
                        ? <><span class="lb">{file.label}</span><span class="mono pth">{file.path}</span></>
                        : <details><summary><span class="lb">{file.label}</span><span class="mono pth">{file.path}</span></summary><pre>{file.text}</pre></details>}
                  </li>
                ))}
              </ul>
            )}
        </section>
      );
    case 'facts':
      return (
        <section>
          <h3>{section.title}</h3>
          {section.rows.length > 0 && <div class="kv">{section.rows.map(row => <Fragment key={row.label}><span>{row.label}</span><span class="mono">{row.value}</span></Fragment>)}</div>}
          {section.note !== undefined && <div class="ovnote">{section.note}</div>}
        </section>
      );
    case 'readers':
      return <section><h3>{section.title}</h3><Readers state={state} outputs={section.outputs} /></section>;
    case 'transcript':
      return (
        <section>
          <h3>{section.title}</h3>
          <a class="lnk" href={router.href({ screen: 'run', runId: state.runId, node: section.path, tab: 'tx' })}>Open the transcript in the run view ›</a>
        </section>
      );
  }
}

function Readers({ state, outputs }: { readonly state: ReviewState; readonly outputs: Extract<ProvenanceSection, { kind: 'readers' }>['outputs'] }) {
  if (outputs.every(output => output.readers.length === 0)) {
    return <div class="fnt">No later step reads these outputs.</div>;
  }
  const listed = new Set(stepNodes(state.steps).map(node => node.path));
  const prs = state.list?.prs ?? [];
  return (
    <>
      {outputs.filter(output => output.readers.length > 0).map(output => (
        <div key={output.name} class="ovrd">
          <div class="mono">{output.name}</div>
          <ul>
            {output.readers.map(reader => (
              <li key={reader.path}>
                {listed.has(reader.path)
                  ? <a class="mono" href={reviewHref(state, { kind: 'step', path: reader.path })}>{reader.label}</a>
                  : <span class="mono">{reader.label}</span>}
                <span class="fnt"> {reader.how}</span>
                {reader.prs.length > 0 && (
                  <span class="prs">
                    {' → '}
                    {reader.prs.map((id, i) => {
                      const pr = prs.find(p => p.id === id);
                      const name = pr === undefined ? id : `${pr.repo} · ${prName(pr, prs.filter(p => p.repo === pr.repo).length)}`;
                      return <span key={id}>{i > 0 && ', '}<a class="lnk" data-pr={id} href={reviewHref(state, { kind: 'pr', pr: id })}>{name}</a></span>;
                    })}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </>
  );
}
