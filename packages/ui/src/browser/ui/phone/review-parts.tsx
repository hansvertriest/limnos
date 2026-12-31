import type { ComponentChildren } from 'preact';
import { baseToggle, plural } from '../../presentation/review-presentation';
import { buddy, router, runView } from '../../services';
import { reviewLink, siblings } from '../../state/review-reducer';
import type { ReviewShown, ReviewState } from '../../state/review-state';

/** The bottom bar of an open PR or output: the one before and after it of its kind, its own buttons, and the Buddy with its fixes. */
export function SubjectBar({ state, shown, what, view, main, after, onBuddy }: {
  readonly state: ReviewState;
  readonly shown: ReviewShown;
  readonly what: 'PR' | 'output';
  readonly view?: 'diff' | 'classic';
  /** The screen's main button; without it the Buddy takes the room. */
  readonly main?: ComponentChildren;
  readonly after?: ComponentChildren;
  readonly onBuddy: () => void;
}) {
  const { prev, next } = siblings(state, shown);
  const count = buddy.fixes.value.length;
  // Going sideways, so ‹ and the browser's back still lead to the overview.
  const step = (target: ReviewShown | undefined, label: string, mark: string) => (
    <button type="button" class="p-b sq" aria-label={label} disabled={target === undefined} onClick={() => target !== undefined && router.navigate(reviewLink(state, target, view), { replace: true })}>{mark}</button>
  );
  return (
    <>
      {step(prev, `Previous ${what}`, '‹')}
      {step(next, `Next ${what}`, '›')}
      {main}
      <button type="button" class={`p-b${main === undefined ? ' grow' : ''}`} aria-haspopup="dialog" onClick={onBuddy}>
        Buddy{count > 0 && <span class="p-n" aria-label={plural(count, 'fix', 'fixes')}>{count}</span>}
      </button>
      {after}
    </>
  );
}

/** What every PR of a rerun is compared with: the parent run's result or the run's own base. In the URL, like on the desktop. */
export function BaseSwitch({ state, shown, view }: { readonly state: ReviewState; readonly shown?: ReviewShown; readonly view?: 'diff' | 'classic' }) {
  const options = state.list === null ? null : baseToggle(state.list, Object.values(runView.state.value?.run.repos ?? {}).map(repo => repo.base));
  if (options === null) {
    return null;
  }
  return (
    <div class="p-seg" role="group" aria-label="Review base">
      {options.map(option => (
        <button key={option.base} type="button" class={option.on ? 'on' : ''} data-base={option.base} aria-pressed={option.on} onClick={() => router.navigate(reviewLink(state, shown, view, option.base), { replace: true })}>{option.label}</button>
      ))}
    </div>
  );
}
