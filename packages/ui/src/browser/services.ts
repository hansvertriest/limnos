/**
 * The composition root of the browser app: one of each store and service, wired together.
 */
import { computed, effect } from '@preact/signals';
import { parseSubjectKey } from '../contract/ui-api-contract';
import { api } from './api/ui-api-client';
import { UiRouter } from './router/ui-router';
import { BuddyStore } from './state/buddy-store';
import { Drafts } from './state/drafts';
import type { FixText } from './state/drafts';
import { FixNoteHandoff } from './state/fix-rerun';
import { OutputViewStore } from './state/output-view-store';
import { ReviewStore } from './state/review-store';
import { pageVisibility, RunsListStore, RunViewStore } from './state/run-view-store';
import { ViewerBridge } from './state/viewer-bridge';
import { storedModePreference, VoiceStore } from './state/voice-store';
import { phoneSignal } from './ui/phone/phone-media';
import { Theme } from './ui/theme';
import { RundownFeed } from './voice/rundown-feed';
import { browserEngines, SpeechPlayback } from './voice/speech-playback';
import { TalkControl } from './voice/talk-control';
import { browserMic, VoiceListener } from './voice/voice-listener';

export const router = new UiRouter();
export const runsList = new RunsListStore(api, pageVisibility(document));
export const runView = new RunViewStore(api);
export const theme = new Theme();
/** Whether the UI shows as a phone: the one switch (r47). */
export const phone = phoneSignal(window);
/** The open review: the run's Steps group and PRs, and the subject shown. */
export const review = new ReviewStore(api);
/** The Review Buddy of the subject shown: a PR or a step. */
export const buddy = new BuddyStore(api);
/** The step output shown in the review; a saved (or relayed) review moves the picker's ticks, counts and progress. */
export const outputView = new OutputViewStore(api, saved => review.applyStepReview(saved), buddy);
/** A step buddy's fix list moves that step's fix count in the picker. */
effect(() => {
  const state = buddy.state.value;
  const ref = state === null ? undefined : parseSubjectKey(state.subject);
  if (state !== null && state.view !== null && ref?.kind === 'step') {
    review.applyStepFixes(state.runId, ref.path, state.view.fixes.length);
  }
});
/** The review frame's dyffle page: its live events come over the tab's one stream. */
export const viewerBridge = new ViewerBridge(api, window);
/** An edited fix list on its way from the Rerun with fixes panel to the full Reforge / Patch form. */
export const fixNotes = new FixNoteHandoff();
/** Line comments on step outputs that were typed but not saved. */
export const commentDrafts = new Drafts<string>();
/** Changes to logged fixes that were typed but not saved. */
export const fixDrafts = new Drafts<FixText>();
export { api };
/** The buddy's voice: push to talk (or hands-free) in, its replies read aloud out. */
export const voice = new VoiceStore({
  buddy,
  api,
  listener: events => new VoiceListener(events, { mic: browserMic, transcribe: audio => api.transcribe(audio) }),
  playback: new SpeechPlayback(browserEngines((text, signal) => api.speak(text, signal))),
  preference: storedModePreference(),
  rundowns: new RundownFeed(api),
});
/** Space and the hold-to-talk button, while a PR's buddy is open in push to talk and speech to text is on. */
export const talk = new TalkControl(
  computed(() => buddy.state.value !== null && voice.state.value.mode === 'push-to-talk' && voice.state.value.speech?.transcribe === true),
  voice,
);
