import { useEffect, useRef, useState } from 'preact/hooks';
import type { BuddyEntry, FixDraft, FixPriority, ReviewFix } from '../../contract/ui-api-contract';
import { api, buddy, talk, voice } from '../services';
import { aboutText, buddyContext, buddyPhase, commentsNote, declined, fixNumber, isBusy, isStepSubject } from '../state/buddy-reducer';
import type { BuddyState } from '../state/buddy-state';
import { VOICE_LABEL, voiceHint } from '../state/voice-reducer';
import type { VoicePhase } from '../state/voice-state';
import { TALK_BUTTON_ATTRIBUTE } from '../voice/talk-control';
import { DiffBlock } from './diff-block';
import { Markdown } from './markdown';

/** What the buddy is doing, in the header. */
export const PHASE_LABEL = { idle: 'ready', thinking: 'thinking…', streaming: 'answering…', error: 'error', offline: 'offline' } as const;

/**
 * The Review Buddy over the review: a floating panel on desktop, a bottom sheet on a phone, a pill
 * when collapsed. Chat (replies stream in, fix cards with Log fix / No change) and Fixes (edit,
 * remove, decided-no-change).
 */
export function BuddyOverlay() {
  const state = buddy.state.value;
  if (state === null) {
    return null;
  }
  const phase = buddyPhase(state, api.online.value);
  const fixes = state.view?.fixes ?? [];
  const spoken = voice.phase.value;
  const voiceOn = voice.state.value.session === 'on';
  if (!state.open) {
    return (
      <button class="bdp" onClick={() => buddy.setOpen(true)} title="Open the Review Buddy">
        <i class={`bdd ${phase}`} />
        <span>Buddy</span>
        {fixes.length > 0 && <span class="kd">{fixes.length} {fixes.length === 1 ? 'fix' : 'fixes'}</span>}
      </button>
    );
  }
  return (
    <section class="bdo" aria-label="Review Buddy">
      <div class="bdh">
        <i class={`bdd ${voiceOn && phase !== 'offline' ? `v-${spoken}` : phase}`} />
        <b>Review Buddy</b>
        <span class="kd" data-voice={spoken}>{voiceOn && phase !== 'offline' ? voiceLabel(spoken) : PHASE_LABEL[phase]}</span>
        <span class="sp" />
        {spoken === 'speaking'
          ? <button class="kd bdx" onClick={() => voice.stopTalking()} title="Stop reading aloud">Stop</button>
          : isBusy(state) && <button class="kd bdx" onClick={() => void buddy.stop()} title="Stop the buddy's turn">Stop</button>}
        <button class="sec bdcol" onClick={() => buddy.setOpen(false)} title="Collapse to the Buddy button" aria-label="Collapse the buddy">
          <span aria-hidden="true">⌄</span> Hide
        </button>
      </div>
      <div class="bdt">
        <button class={state.tab === 'chat' ? 'on' : ''} onClick={() => buddy.setTab('chat')}>Chat</button>
        <button class={state.tab === 'fixes' ? 'on' : ''} onClick={() => buddy.setTab('fixes')}>Fixes <span class="kd">{fixes.length}</span></button>
        <span class="sp" />
        <span class="kd">{state.view?.title ?? state.subject}</span>
      </div>
      {state.failure !== null && (
        <div class="bderr"><span>{state.failure}</span><span class="sp" /><button class="kd" onClick={() => buddy.dismissFailure()}>dismiss</button></div>
      )}
      {commentsNote(state) !== null && <div class="bdcm" data-comments={state.view?.comments}>{commentsNote(state)}</div>}
      {phase === 'offline' && <div class="bderr"><span>The Limnos server can't be reached. The buddy picks up again when it's back.</span></div>}
      {state.tab === 'chat' ? <Chat state={state} /> : <Fixes state={state} />}
    </section>
  );
}

function Chat({ state }: { readonly state: BuddyState }) {
  const log = useRef<HTMLDivElement>(null);
  const entries = state.view?.entries ?? [];
  const last = entries.at(-1);
  const lastLength = last?.kind === 'buddy' ? last.text.length : 0;
  useEffect(() => {
    const element = log.current;
    if (element !== null) {
      element.scrollTop = element.scrollHeight;
    }
  }, [entries.length, lastLength, state.view?.status]);
  const status = state.view?.status;
  return (
    <>
      <div class="bdl" ref={log}>
        {state.view === null && <div class="kd">Connecting…</div>}
        {entries.map(entry => <Entry key={entry.id} entry={entry} state={state} />)}
        {status === 'thinking' && <div class="bdm b bdthink" aria-label="thinking"><span /><span /><span /></div>}
        {status === 'error' && <div class="bderr"><span>The buddy couldn't answer: {state.view?.error ?? 'unknown error'}. Send again to retry.</span></div>}
      </div>
      <Composer state={state} />
    </>
  );
}

/** One entry of the conversation: a message, a fix card, a note or the finished review with its fixes. */
export function Entry({ entry, state }: { readonly entry: BuddyEntry; readonly state: BuddyState }) {
  switch (entry.kind) {
    case 'user':
      return (
        <div class="bdm u">
          {entry.voice === true && <span class="bdv" title="Said by voice">🎙 </span>}
          {entry.text}
          {aboutText(entry.context) !== null && <div class="kd bdab">about {aboutText(entry.context)}</div>}
        </div>
      );
    case 'buddy':
      return <BuddyMessage id={entry.id} text={entry.text} />;
    case 'proposal':
      return <ProposalCard entry={entry} state={state} />;
    case 'note':
      return <div class="bdn kd">{entry.text}</div>;
    case 'done':
      return (
        <div class="bddone">
          <div class="bdm b"><Markdown text={entry.summary} /></div>
          {state.view?.entries.findLast(e => e.kind === 'done')?.id === entry.id && <FixTable fixes={state.view.fixes} />}
        </div>
      );
  }
}

/** A reply; while voice reads it, the bubble is marked and the sentence being said highlighted. */
function BuddyMessage({ id, text }: { readonly id: string; readonly text: string }) {
  const bubble = useRef<HTMLDivElement>(null);
  const speaking = voice.state.value.speaking;
  const sentence = speaking?.entryId === id ? speaking.text : null;
  useEffect(() => highlightSentence(bubble.current, sentence), [sentence, text]);
  return <div ref={bubble} class={`bdm b${sentence !== null ? ' spk' : ''}`}><Markdown text={text} /></div>;
}

function ProposalCard({ entry, state }: { readonly entry: BuddyEntry & { kind: 'proposal' }; readonly state: BuddyState }) {
  const announced = voice.state.value.speaking?.entryId === entry.id;
  return (
    <div class={`bdc ${entry.state}${announced ? ' spk' : ''}`}>
      <div class="bdch">
        <span class={`bdpr ${entry.draft.priority}`}>{entry.draft.priority}</span>
        {entry.draft.pipeline !== undefined && <span class="bdkd">pipeline</span>}
        <span class="mono">{where(entry.draft)}</span>
      </div>
      <div class="bdcp">{entry.draft.problem}</div>
      <div class="bdcf">→ {entry.draft.fix}</div>
      {entry.draft.pipeline !== undefined && <DiffBlock diff={entry.draft.pipeline.diff} label="the pipeline change" />}
      {entry.state === 'pending' && entry.error !== undefined && <div class="bdcerr" role="alert">Not logged: {entry.error}</div>}
      {entry.state === 'pending' && (
        <div class="bdca">
          <button class="pri" onClick={() => void buddy.decide(entry.id, 'log')}>Log fix</button>
          <button class="sec" onClick={() => void buddy.decide(entry.id, 'decline')}>No change</button>
        </div>
      )}
      {entry.state === 'logged' && <div class="kd">✓ Logged as fix #{entry.fixId !== undefined ? fixNumber(state, entry.fixId) || '–' : '–'}</div>}
      {entry.state === 'declined' && <div class="kd">No change</div>}
    </div>
  );
}

function Composer({ state }: { readonly state: BuddyState }) {
  const context = buddyContext(state);
  const about = aboutText(context);
  const busy = isBusy(state);
  const send = (): void => {
    if (!busy) {
      void buddy.send();
    }
  };
  return (
    <div class="bdi">
      <div class="kd bdab">
        About: {about ?? (isStepSubject(state) ? 'the whole step' : 'the whole PR')}
        {state.about !== null && <button class="kd" onClick={() => buddy.ask(null)} title="Don't send this as context"> ×</button>}
      </div>
      <div class="bdrow">
        <textarea
          rows={2}
          placeholder={state.view?.done === true ? 'The review is done. Write to reopen it.' : isStepSubject(state) ? 'Ask about the output, or say done' : 'Ask about the code, or say done'}
          value={state.compose}
          onInput={event => buddy.compose((event.target as HTMLTextAreaElement).value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
              event.preventDefault();
              send();
            }
          }}
        />
        <button class="pri" disabled={busy || state.compose.trim() === ''} onClick={send}>Send</button>
      </div>
      <VoiceControls />
    </div>
  );
}

/** Asks what speech the server offers, now and when the page comes back: before the first press on the mic. */
export function useVoiceCheck(): void {
  useEffect(() => {
    void voice.check();
    const again = (): void => {
      if (document.visibilityState === 'visible') {
        void voice.check();
      }
    };
    document.addEventListener('visibilitychange', again);
    return () => document.removeEventListener('visibilitychange', again);
  }, []);
}

/** The mic (hold to talk, or start/stop hands-free), the level while hearing, the mode, and why voice can't be used. */
function VoiceControls() {
  const state = voice.state.value;
  const phase = voice.phase.value;
  useVoiceCheck();
  if (state.speech === null) {
    return null;
  }
  const hint = voiceHint(state);
  const unusable = phase === 'unavailable';
  const handsFree = state.mode === 'hands-free';
  const on = state.session === 'on' || state.session === 'starting';
  return (
    <div class="bdvc">
      <div class="bdrow">
        {handsFree
          ? (
            <button class={`bdmic${on ? ' on' : ''}`} disabled={unusable} onClick={() => on ? voice.stop() : void voice.start()} title={hint ?? (on ? 'Stop listening' : 'Start listening hands-free')}>
              <MicGlyph />{on ? 'Stop listening' : 'Start listening'}
            </button>
          )
          : (
            <button
              class={`bdmic${state.held ? ' on' : ''}`}
              disabled={unusable}
              {...{ [TALK_BUTTON_ATTRIBUTE]: '' }}
              onPointerDown={event => talk.hold(event)}
              onPointerUp={() => talk.letGo()}
              onPointerCancel={() => talk.letGo()}
              onContextMenu={event => event.preventDefault()}
              title={hint ?? 'Hold to talk (or hold Space)'}
            >
              <MicGlyph />Hold to talk
            </button>
          )}
        {phase === 'hearing' ? <Level level={state.level} /> : <span class={`kd bdvl v-${phase}`}>{on ? voiceLabel(phase) : ''}</span>}
        <span class="sp" />
        <div class="segb bdmode" role="group" aria-label="Voice mode">
          <button class={handsFree ? 'on' : ''} onClick={() => voice.setMode('hands-free')}>Hands-free</button>
          <button class={handsFree ? '' : 'on'} onClick={() => voice.setMode('push-to-talk')}>Push to talk</button>
        </div>
      </div>
      {phase === 'speaking' && state.speaking !== null && (
        <div class="bdsay"><span class="kd">Reading:</span> <mark>{state.speaking.text}</mark> <button class="kd" onClick={() => voice.stopTalking()}>Stop</button></div>
      )}
      {hint !== null && <div class={`bdvh${unusable || state.session === 'blocked' ? ' bad' : ''}`}>{hint}</div>}
      {state.failure !== null && state.session !== 'blocked' && (
        <div class="bdvh bad"><span>{state.failure}</span> <button class="kd" onClick={() => voice.dismissFailure()}>dismiss</button></div>
      )}
    </div>
  );
}

/** The mic's level as a little waveform. */
export function Level({ level }: { readonly level: number }) {
  return (
    <span class="bdlv" aria-label="hearing you">
      {WAVE.map((shape, index) => <i key={index} style={{ height: `${Math.max(12, Math.round(level * shape * 100))}%` }} />)}
    </span>
  );
}

const WAVE = [0.35, 0.6, 0.9, 1, 0.75, 0.5, 0.8, 1, 0.65, 0.4, 0.55, 0.3];

export function MicGlyph() {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <rect x="5.5" y="1.5" width="5" height="8.5" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.4" />
      <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5V15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
    </svg>
  );
}

function voiceLabel(phase: VoicePhase): string {
  return phase === 'ready' ? `${VOICE_LABEL.ready} · Space` : VOICE_LABEL[phase];
}

/** The CSS Custom Highlight the spoken sentence is shown with; browsers without it show the "Reading:" line only. */
const HIGHLIGHT = 'limnos-speaking';

/** Highlights `sentence` in the bubble's text (whitespace and markdown aside); clears it when null. */
function highlightSentence(element: HTMLElement | null, sentence: string | null): (() => void) | undefined {
  const registry = (globalThis.CSS as { highlights?: Map<string, unknown> } | undefined)?.highlights;
  const HighlightClass = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (registry === undefined || HighlightClass === undefined || element === null || sentence === null) {
    return undefined;
  }
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    nodes.push(node as Text);
  }
  // The text with whitespace runs as one space, and where each of its characters came from.
  let flat = '';
  const origin: { node: Text; offset: number }[] = [];
  for (const node of nodes) {
    const text = node.data;
    for (let i = 0; i < text.length; i++) {
      const char = /\s/.test(text[i] ?? '') ? ' ' : text[i] ?? '';
      if (char === ' ' && flat.endsWith(' ')) {
        continue;
      }
      flat += char;
      origin.push({ node, offset: i });
    }
  }
  const at = flat.indexOf(sentence.replace(/\s+/g, ' '));
  if (at < 0) {
    return undefined;
  }
  const first = origin[at];
  const last = origin[at + sentence.replace(/\s+/g, ' ').length - 1];
  if (first === undefined || last === undefined) {
    return undefined;
  }
  const range = document.createRange();
  range.setStart(first.node, first.offset);
  range.setEnd(last.node, last.offset + 1);
  registry.set(HIGHLIGHT, new HighlightClass(range));
  return () => {
    registry.delete(HIGHLIGHT);
  };
}

function Fixes({ state }: { readonly state: BuddyState }) {
  const fixes = state.view?.fixes ?? [];
  return (
    <div class="bdl bdf">
      {state.view?.done === true && <div class="bdn">The review is done: {fixes.length} {fixes.length === 1 ? 'fix' : 'fixes'}.</div>}
      {state.view !== null && !state.view.done && (
        <div class="bdn bdfin">
          <span>Rerun with these fixes opens once the review is finished.</span>
          <button class="sec" onClick={() => void finishReview()}>Finish review</button>
        </div>
      )}
      <FixList state={state} />
    </div>
  );
}

/** The agreed fixes, the pipeline's in a group of their own, and what was decided against. */
export function FixList({ state }: { readonly state: BuddyState }) {
  const fixes = state.view?.fixes ?? [];
  const decided = declined(state);
  return (
    <>
      {fixes.length === 0 && <div class="kd">No fixes yet. They appear here as you agree on them with the buddy.</div>}
      {fixes.map((fix, index) => fix.pipeline === undefined && <FixRow key={fix.id} fix={fix} number={index + 1} />)}
      {fixes.some(fix => fix.pipeline !== undefined) && (
        <>
          <div class="bdsh">Pipeline fixes</div>
          <div class="kd">A rerun with these is a Reforge with the suggested pipeline: the run's pipeline with them applied.</div>
          {fixes.map((fix, index) => fix.pipeline !== undefined && <FixRow key={fix.id} fix={fix} number={index + 1} />)}
        </>
      )}
      {decided.length > 0 && (
        <>
          <div class="bdsh">Decided, no change</div>
          {decided.map(entry => <div key={entry.id} class="kd bddec">✓ {where(entry.draft)}: {entry.draft.problem}</div>)}
        </>
      )}
    </>
  );
}

/** Finishes the review on the server (pending cards are declined), then shows the whole fix list in the chat. */
export async function finishReview(): Promise<void> {
  if (await buddy.finish()) {
    buddy.setTab('chat');
  }
}

function FixRow({ fix, number }: { readonly fix: ReviewFix; readonly number: number }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return <FixEditor fix={fix} onDone={() => setEditing(false)} />;
  }
  return (
    <div class="bdfx">
      <div class="bdch">
        <span class="kd">#{number}</span>
        <span class={`bdpr ${fix.priority}`}>{fix.priority}</span>
        <span class="mono">{where(fix)}</span>
        <span class="sp" />
        <button class="kd" onClick={() => setEditing(true)}>edit</button>
        <button class="kd" onClick={() => void buddy.removeFix(fix.id)}>remove</button>
      </div>
      <div class="bdcp">{fix.problem}</div>
      <div class="bdcf">→ {fix.fix}</div>
      {fix.steps.length > 0 && <div class="kd">made by <span class="mono">{fix.steps.map(step => step.label).join(', ')}</span></div>}
      {fix.pipeline !== undefined && <DiffBlock diff={fix.pipeline.diff} label="the pipeline change" />}
      {fix.pipeline !== undefined && <SaveToProject fix={fix} />}
    </div>
  );
}

/** The secondary Save to <project file> of a pipeline fix: after a confirm, the change goes into the project's own file. */
function SaveToProject({ fix }: { readonly fix: ReviewFix }) {
  const [saved, setSaved] = useState<string | null>(null);
  const target = projectFile(fix);
  const save = async (): Promise<void> => {
    if (!window.confirm(`Write this change into ${target} in your project? The rerun uses the suggested pipeline either way.`)) {
      return;
    }
    const file = await buddy.saveFixToProject(fix.id);
    if (file !== undefined) {
      setSaved(file);
    }
  };
  return saved !== null
    ? <div class="kd">✓ Saved to <span class="mono">{saved}</span></div>
    : <div class="bdca"><button class="sec" onClick={() => void save()}>Save to {target}</button></div>;
}

/** The project file a pipeline fix's change belongs in, as the button names it. */
function projectFile(fix: ReviewFix): string {
  const target = fix.pipeline?.target ?? '';
  return target === 'pipeline.yaml' ? 'the pipeline file' : target;
}

function FixEditor({ fix, onDone }: { readonly fix: ReviewFix; readonly onDone: () => void }) {
  if (fix.pipeline !== undefined) {
    return <PipelineFixEditor fix={fix} onDone={onDone} />;
  }
  return <CodeFixEditor fix={fix} onDone={onDone} />;
}

function PipelineFixEditor({ fix, onDone }: { readonly fix: ReviewFix; readonly onDone: () => void }) {
  const [problem, setProblem] = useState(fix.problem);
  const [text, setText] = useState(fix.fix);
  const [priority, setPriority] = useState<FixPriority>(fix.priority);
  const [step, setStep] = useState(fix.pipeline?.step ?? '');
  const [target, setTarget] = useState(fix.pipeline?.target ?? '');
  const [diff, setDiff] = useState(fix.pipeline?.diff ?? '');
  const save = async (): Promise<void> => {
    if (await buddy.updateFix(fix.id, { problem, fix: text, priority, pipeline: { step: step.trim(), target: target.trim(), diff } })) {
      onDone();
    }
  };
  return (
    <div class="bdfx bded">
      <label>What's wrong<textarea rows={2} value={problem} onInput={e => setProblem((e.target as HTMLTextAreaElement).value)} /></label>
      <label>Change<textarea rows={2} value={text} onInput={e => setText((e.target as HTMLTextAreaElement).value)} /></label>
      <div class="bdrow">
        <label>Priority
          <select value={priority} onChange={e => setPriority((e.target as HTMLSelectElement).value as FixPriority)}>
            <option value="must">must</option>
            <option value="nice">nice</option>
          </select>
        </label>
        <label>Step<input value={step} onInput={e => setStep((e.target as HTMLInputElement).value)} /></label>
      </div>
      <label>File<input value={target} onInput={e => setTarget((e.target as HTMLInputElement).value)} /></label>
      <label>Diff<textarea class="mono" rows={8} value={diff} onInput={e => setDiff((e.target as HTMLTextAreaElement).value)} /></label>
      <div class="bdca">
        <button class="pri" onClick={() => void save()}>Save</button>
        <button class="sec" onClick={onDone}>Cancel</button>
      </div>
    </div>
  );
}

function CodeFixEditor({ fix, onDone }: { readonly fix: ReviewFix; readonly onDone: () => void }) {
  const [problem, setProblem] = useState(fix.problem);
  const [text, setText] = useState(fix.fix);
  const [priority, setPriority] = useState<FixPriority>(fix.priority);
  const [file, setFile] = useState(fix.file ?? '');
  const [symbol, setSymbol] = useState(fix.symbol ?? '');
  const [line, setLine] = useState(fix.line?.toString() ?? '');
  const save = async (): Promise<void> => {
    const number = Number(line);
    const saved = await buddy.updateFix(fix.id, {
      problem,
      fix: text,
      priority,
      file: file.trim() === '' ? null : file.trim(),
      symbol: symbol.trim() === '' ? null : symbol.trim(),
      line: line.trim() === '' || !Number.isInteger(number) ? null : number,
    });
    if (saved) {
      onDone();
    }
  };
  return (
    <div class="bdfx bded">
      <label>What's wrong<textarea rows={2} value={problem} onInput={e => setProblem((e.target as HTMLTextAreaElement).value)} /></label>
      <label>Fix<textarea rows={2} value={text} onInput={e => setText((e.target as HTMLTextAreaElement).value)} /></label>
      <div class="bdrow">
        <label>Priority
          <select value={priority} onChange={e => setPriority((e.target as HTMLSelectElement).value as FixPriority)}>
            <option value="must">must</option>
            <option value="nice">nice</option>
          </select>
        </label>
        <label>Line<input value={line} inputMode="numeric" onInput={e => setLine((e.target as HTMLInputElement).value)} /></label>
      </div>
      <label>File<input value={file} onInput={e => setFile((e.target as HTMLInputElement).value)} /></label>
      <label>Symbol<input value={symbol} onInput={e => setSymbol((e.target as HTMLInputElement).value)} /></label>
      <div class="bdca">
        <button class="pri" onClick={() => void save()}>Save</button>
        <button class="sec" onClick={onDone}>Cancel</button>
      </div>
    </div>
  );
}

/** The whole fix list, as the buddy's last word when the review is done. */
function FixTable({ fixes }: { readonly fixes: readonly ReviewFix[] }) {
  if (fixes.length === 0) {
    return <div class="kd">No fixes were logged.</div>;
  }
  return (
    <div class="bdft">
      {fixes.map((fix, index) => (
        <div key={fix.id} class="bdfx">
          <div class="bdch"><span class="kd">#{index + 1}</span><span class={`bdpr ${fix.priority}`}>{fix.priority}</span><span class="mono">{where(fix)}</span></div>
          <div class="bdcp">{fix.problem}</div>
          <div class="bdcf">→ {fix.fix}</div>
          {fix.steps.length > 0 && <div class="kd">made by <span class="mono">{fix.steps.map(step => step.label).join(', ')}</span></div>}
          {fix.pipeline !== undefined && <DiffBlock diff={fix.pipeline.diff} label="the pipeline change" />}
        </div>
      ))}
    </div>
  );
}

function where(fix: Pick<FixDraft, 'file' | 'symbol' | 'line' | 'pipeline'>): string {
  if (fix.pipeline !== undefined) {
    return `${fix.pipeline.target} · step ${fix.pipeline.step}`;
  }
  const parts: string[] = [];
  if (fix.file !== undefined) {
    parts.push(`${fix.file.split('/').at(-1) ?? fix.file}${fix.line !== undefined ? `:${fix.line}` : ''}`);
  }
  if (fix.symbol !== undefined) {
    parts.push(fix.symbol);
  }
  return parts.length > 0 ? parts.join(' · ') : 'whole PR';
}
