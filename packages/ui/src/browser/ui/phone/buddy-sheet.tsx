import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ReviewBase } from '../../../contract/ui-api-contract';
import { api, buddy, talk, voice } from '../../services';
import { aboutText, buddyPhase, commentsNote, isBusy, isStepSubject } from '../../state/buddy-reducer';
import type { BuddyState } from '../../state/buddy-state';
import { VOICE_LABEL, voiceProblem } from '../../state/voice-reducer';
import { TALK_BUTTON_ATTRIBUTE } from '../../voice/talk-control';
import { Entry, FixList, finishReview, Level, MicGlyph, PHASE_LABEL, useVoiceCheck } from '../buddy-overlay';
import { Sheet } from './sheet';

/**
 * The Review Buddy of the open PR or step, over the whole screen. Opening it starts the buddy, which
 * costs an agent turn: until then the screen under it only follows (r46). Closing it ends the voice
 * session, so no microphone stays open behind it.
 */
export function BuddySheet({ runId, subject, base, onClose }: { readonly runId: string; readonly subject: string; readonly base?: ReviewBase | undefined; readonly onClose: () => void }) {
  useEffect(() => {
    buddy.open(runId, subject, base);
    return () => {
      talk.letGo();
      if (voice.state.peek().session !== 'off') {
        voice.stop();
      }
    };
  }, []);
  useVoiceCheck();
  const [menu, setMenu] = useState(false);
  const state = buddy.state.value;
  const phase = state === null ? 'thinking' : buddyPhase(state, api.online.value);
  const voiceOn = voice.state.value.session === 'on' && phase !== 'offline';
  const canTalk = voice.state.value.speech !== null && voiceProblem(voice.state.value, window.isSecureContext) === null;
  const fixes = state?.view?.fixes ?? [];
  const done = state?.view?.done === true;
  const status = voiceOn ? VOICE_LABEL[voice.phase.value] : PHASE_LABEL[phase];
  return (
    <Sheet
      full
      flush
      title={<>Review Buddy <span class="p-is" data-phase={phase} role="status">· {status}</span></>}
      right={(
        <>
          {state !== null && isBusy(state) && <button type="button" class="p-lnk" onClick={() => void buddy.stop()}>Stop</button>}
          {canTalk && <button type="button" class="p-ib" aria-label="Voice settings" aria-expanded={menu} onClick={() => setMenu(open => !open)}>⋯</button>}
        </>
      )}
      onClose={onClose}
      actions={state === null
        ? undefined
        : state.tab === 'chat'
          ? <Composer state={state} />
          : <button type="button" class={`p-b grow${done ? ' p-ok' : ' go'}`} disabled={done || state.view === null} onClick={() => void finishReview()}>{done ? '✓ Review finished' : 'Finish review'}</button>}
    >
      <div class="p-bdt">
        <div class="tabs" role="tablist">
          <button type="button" class={`tab${state?.tab !== 'fixes' ? ' on' : ''}`} role="tab" aria-selected={state?.tab !== 'fixes'} onClick={() => buddy.setTab('chat')}>Chat</button>
          <button type="button" class={`tab${state?.tab === 'fixes' ? ' on' : ''}`} role="tab" aria-selected={state?.tab === 'fixes'} onClick={() => buddy.setTab('fixes')}>Fixes <span class="p-ft">{fixes.length}</span></button>
          <span class="p-who">{state?.view?.title}</span>
        </div>
        {menu && canTalk && <VoiceMode />}
      </div>
      {state !== null && (state.tab === 'chat' ? <Chat state={state} /> : (
        <div class="p-chat">
          {state.failure !== null && <Failure text={state.failure} onDismiss={() => buddy.dismissFailure()} />}
          <FixList state={state} />
        </div>
      ))}
    </Sheet>
  );
}

function VoiceMode() {
  const handsFree = voice.state.value.mode === 'hands-free';
  return (
    <div class="p-pad">
      <div class="p-seg" role="group" aria-label="Voice mode">
        <button type="button" class={handsFree ? '' : 'on'} aria-pressed={!handsFree} onClick={() => voice.setMode('push-to-talk')}>Hold to talk</button>
        <button type="button" class={handsFree ? 'on' : ''} aria-pressed={handsFree} onClick={() => voice.setMode('hands-free')}>Hands-free</button>
      </div>
      <p class="p-note">Hands-free sends what you say at each pause. It stops when you close the Buddy.</p>
    </div>
  );
}

function Failure({ text, onDismiss }: { readonly text: string; readonly onDismiss: () => void }) {
  return <div class="p-strip e" role="alert"><div class="p-m">{text}</div><button type="button" class="p-lnk" onClick={onDismiss}>Dismiss</button></div>;
}

/** How close to the end counts as reading along: new text then keeps the end in view. */
const NEAR_END_PX = 80;

function Chat({ state }: { readonly state: BuddyState }) {
  const log = useRef<HTMLDivElement>(null);
  const along = useRef(true);
  const entries = state.view?.entries ?? [];
  const last = entries.at(-1);
  useEffect(() => {
    const scroller = log.current?.parentElement ?? null;
    const onScroll = (): void => {
      along.current = scroller !== null && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < NEAR_END_PX;
    };
    scroller?.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller?.removeEventListener('scroll', onScroll);
  }, []);
  useLayoutEffect(() => {
    const scroller = log.current?.parentElement ?? null;
    if (scroller !== null && (along.current || last?.kind === 'user')) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, [entries.length, last?.kind === 'buddy' ? last.text.length : 0, state.view?.status]);
  const note = commentsNote(state);
  return (
    <div class="p-chat" ref={log}>
      {note !== null && <div class="p-note" data-comments={state.view?.comments}>{note}</div>}
      {state.view === null && <div class="p-note">Connecting…</div>}
      {entries.map(entry => <Entry key={entry.id} entry={entry} state={state} />)}
      {state.view?.status === 'thinking' && <div class="bdm b bdthink" aria-label="thinking"><span /><span /><span /></div>}
      {state.view?.status === 'error' && <div class="p-strip e"><div class="p-m">The buddy couldn't answer: {state.view.error ?? 'unknown error'}. Send again to retry.</div></div>}
    </div>
  );
}

/** The message field and, in one place, the microphone or (once there is text) Send. Why there is no microphone stands in its place. */
function Composer({ state }: { readonly state: BuddyState }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const speech = voice.state.value;
  const phase = voice.phase.value;
  const problem = voiceProblem(speech, window.isSecureContext);
  const typed = state.compose.trim() !== '';
  const mic = !typed && problem === null && speech.speech !== null;
  const hearing = phase === 'hearing' && !typed;
  const about = state.about === null ? null : aboutText(state.about);
  // As tall as its text, up to the maximum in the styles.
  useLayoutEffect(() => {
    if (field.current !== null) {
      field.current.style.height = 'auto';
      field.current.style.height = `${field.current.scrollHeight + 2}px`;
    }
  }, [state.compose, hearing]);
  return (
    <div class="p-cmp">
      {state.failure !== null && <Failure text={state.failure} onDismiss={() => buddy.dismissFailure()} />}
      {!api.online.value && <div class="p-strip e"><div class="p-m">Can't reach the server. The buddy picks up again when it's back.</div></div>}
      {speech.failure !== null && speech.session !== 'blocked' && <Failure text={speech.failure} onDismiss={() => voice.dismissFailure()} />}
      {problem !== null && (
        <div class="p-novoice" data-no-voice>
          <span class="p-m">{problem}</span>
          {speech.session === 'blocked' && <button type="button" class="p-lnk" onClick={() => void voice.start()}>Try again</button>}
        </div>
      )}
      {phase === 'speaking' && speech.speaking !== null && (
        <div class="p-strip"><div class="p-m p-reads"><span class="p-ft">Reading:</span> {speech.speaking.text}</div><button type="button" class="p-lnk" onClick={() => voice.stopTalking()}>Stop reading</button></div>
      )}
      {about !== null && <div class="p-about"><span class="p-m">About {about}</span><button type="button" class="p-ib" aria-label="Don't send this along" onClick={() => buddy.ask(null)}>✕</button></div>}
      <div class="p-send">
        {hearing
          ? <Level key="level" level={speech.level} />
          : (
            <textarea
              key="text"
              ref={field}
              rows={1}
              aria-label="Message to the buddy"
              placeholder={state.view?.done === true ? 'Write to reopen the review' : isStepSubject(state) ? 'Ask about the output' : 'Ask about the code'}
              value={state.compose}
              onInput={event => buddy.compose(event.currentTarget.value)}
            />
          )}
        {mic ? <Mic key="mic" /> : <button key="send" type="button" class="p-b go" disabled={!typed || isBusy(state) || !api.online.value} onClick={() => void buddy.send()}>Send</button>}
      </div>
    </div>
  );
}

/** Hold to talk, or start and stop hands-free. A hold selects no text and opens no menu of the phone's. */
function Mic() {
  const state = voice.state.value;
  const on = state.session === 'on' || state.session === 'starting';
  if (state.mode === 'hands-free') {
    return <button type="button" class={`p-b p-mic${on ? ' on' : ''}`} onClick={() => on ? voice.stop() : void voice.start()}><MicGlyph />{on ? 'Stop' : 'Start'}</button>;
  }
  return (
    <button
      type="button"
      class={`p-b p-mic${state.held ? ' on' : ''}`}
      aria-label={state.held ? 'Release to send' : 'Hold to talk'}
      {...{ [TALK_BUTTON_ATTRIBUTE]: '' }}
      onTouchStart={event => event.preventDefault()}
      onPointerDown={event => talk.hold(event)}
      onPointerUp={() => talk.letGo()}
      onPointerCancel={() => talk.letGo()}
      onContextMenu={event => event.preventDefault()}
    >
      <MicGlyph />{state.held ? 'Release to send' : 'Hold'}
    </button>
  );
}
