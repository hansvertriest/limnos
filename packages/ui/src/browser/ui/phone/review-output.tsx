import { useEffect, useState } from 'preact/hooks';
import type { OutputLineComment, StepOutputEntry, StepReviewNode } from '../../../contract/ui-api-contract';
import { subjectKey } from '../../../contract/ui-api-contract';
import { outputFacts } from '../../presentation/output-presentation';
import { buddy, commentDrafts, outputView, review } from '../../services';
import { commentKey } from '../../state/drafts';
import type { OutputViewState } from '../../state/output-view-state';
import type { ReviewState } from '../../state/review-state';
import { Skeleton } from '../glyph';
import { MakingTab, OutputTab } from '../output-pane';
import { BuddySheet } from './buddy-sheet';
import { PhoneScreen } from './phone-screen';
import { SubjectBar } from './review-parts';
import { Sheet } from './sheet';

/** A comment being written on a line, or one opened to change it. */
interface Writing {
  readonly line: number;
  readonly comment?: OutputLineComment;
}

/** One output of a step on a phone: rendered by type, each line a tap away from a comment, and How it was made. */
export function OutputScreen({ state, node, output }: { readonly state: ReviewState; readonly node: StepReviewNode; readonly output: StepOutputEntry | undefined }) {
  const [asking, setAsking] = useState(false);
  const [writing, setWriting] = useState<Writing | null>(null);
  useEffect(() => outputView.open(state.runId, node, output?.name), [node, output?.name]);
  useEffect(() => () => outputView.close(), []);
  const open = outputView.state.value;
  const view = open !== null && open.runId === state.runId && open.path === node.path && open.output === (output?.name ?? null) ? open : null;
  // Only an output that is shown can be viewed, whatever was marked before it went missing or grew too large.
  const ready = view?.status === 'ready';
  const viewed = ready && view.viewed;
  const problem = view?.error ?? null;
  const making = view?.tab === 'making';
  const write = (next: Writing): void => {
    outputView.startComment(next.line);
    setWriting(next);
  };
  const close = (): void => {
    outputView.cancelComment();
    setWriting(null);
  };
  return (
    <PhoneScreen
      title={output?.name ?? node.label}
      mono
      subtitle={[node.label, output === undefined ? undefined : outputFacts(output)].filter(fact => fact !== undefined).join(' · ')}
      onRetry={() => {
        review.update();
        outputView.retry();
      }}
      notice={writing === null && problem !== null ? <><span class="p-m">{problem}</span><button type="button" class="p-ib" aria-label="Dismiss" onClick={() => outputView.dismiss()}>✕</button></> : undefined}
      actions={(
        <SubjectBar
          state={state}
          shown={{ kind: 'step', path: node.path, ...output === undefined ? {} : { output: output.name } }}
          what="output"
          main={<button type="button" class={`p-b grow${viewed ? ' p-ok' : ' go'}`} aria-pressed={viewed} disabled={!ready} onClick={() => void outputView.setViewed(!viewed)}>{viewed ? '✓ Viewed' : 'Mark viewed'}</button>}
          onBuddy={() => setAsking(true)}
        />
      )}
      sheet={asking
        ? <BuddySheet runId={state.runId} subject={subjectKey({ kind: 'step', path: node.path })} onClose={() => setAsking(false)} />
        : writing !== null && view !== null && (
          <CommentSheet
            view={view}
            writing={writing}
            onClose={close}
            onAsk={() => {
              close();
              setAsking(true);
            }}
          />
        )}
    >
      <div class="tabs" role="tablist">
        <button type="button" class={`tab${making ? '' : ' on'}`} role="tab" aria-selected={!making} onClick={() => outputView.setTab('output')}>Output</button>
        <button type="button" class={`tab${making ? ' on' : ''}`} role="tab" aria-selected={making} onClick={() => outputView.setTab('making')}>How it was made</button>
      </div>
      <div class="p-out" data-step={node.path}>
        {view === null
          ? <Skeleton lines={8} full />
          : making
            ? <MakingTab state={state} view={view} />
            : <OutputTab view={view} taps={{ onLine: line => write({ line }), onComment: comment => write({ line: comment.line, comment }) }} />}
      </div>
    </PhoneScreen>
  );
}

/** Writes or changes one line comment; what is typed stays when the sheet closes, until it is saved. Save and ask buddy also sends it, before the Buddy opens and greets over it. */
function CommentSheet({ view, writing, onClose, onAsk }: { readonly view: OutputViewState; readonly writing: Writing; readonly onClose: () => void; readonly onAsk: () => void }) {
  const { line, comment } = writing;
  const draft = commentKey(view.runId, view.path, view.output, line, comment?.id);
  const [text, setText] = useState(commentDrafts.get(draft) ?? comment?.text ?? '');
  const [busy, setBusy] = useState(false);
  const source = view.content?.text?.split('\n')[line - 1]?.trim() ?? '';
  const run = (work: () => Promise<boolean>, then: () => void): void => {
    setBusy(true);
    void work().then(ok => ok && then()).finally(() => setBusy(false));
  };
  const save = async (): Promise<boolean> => {
    const saved = comment === undefined
      ? await outputView.saveComment(text)
      : text.trim() === comment.text || await outputView.editComment(comment.id, text);
    if (saved) {
      commentDrafts.drop(draft, text);
    }
    return saved;
  };
  const remove = async (id: string): Promise<boolean> => {
    const removed = await outputView.removeComment(id);
    if (removed) {
      commentDrafts.drop(draft);
    }
    return removed;
  };
  const saveAndAsk = async (): Promise<boolean> => {
    if (!await save()) {
      return false;
    }
    await askAbout({ line, ...view.output === null ? {} : { output: view.output } }, text.trim());
    return true;
  };
  const off = busy || text.trim() === '';
  return (
    <Sheet
      title={comment === undefined ? `Comment on line ${line}` : `Your comment on line ${line}`}
      onClose={onClose}
      actions={(
        <>
          {comment !== undefined && <button type="button" class="p-b bad" disabled={busy} onClick={() => run(() => remove(comment.id), onClose)}>Remove</button>}
          <button type="button" class="p-b grow" disabled={off} onClick={() => run(saveAndAsk, onAsk)}>Save and ask buddy</button>
          <button type="button" class="p-b go" disabled={off} onClick={() => run(save, onClose)}>Save</button>
        </>
      )}
    >
      {view.error !== null && <div class="p-strip e"><div class="p-m">{view.error}</div></div>}
      <div class="p-quote mono">{source}</div>
      <textarea class="p-text" rows={4} aria-label={`Comment on line ${line}`} placeholder="What should change here?" value={text} onInput={event => {
        setText(event.currentTarget.value);
        commentDrafts.set(draft, event.currentTarget.value);
      }} />
    </Sheet>
  );
}

/** Sends the comment as a message; what was being typed to the buddy stays, and a message that didn't go out waits in its field. */
async function askAbout(about: { readonly output?: string; readonly line: number }, text: string): Promise<void> {
  const asked = buddy.state.value;
  const draft = asked?.compose ?? '';
  buddy.ask(about);
  const sent = await buddy.send(text);
  const now = buddy.state.value;
  if (now?.runId !== asked?.runId || now?.subject !== asked?.subject) {
    return;
  }
  if (draft !== '' || !sent) {
    buddy.compose(sent || draft !== '' ? draft : text);
  }
}
