import { signal } from '@preact/signals';

/** The rows of a run the user opened or closed. Kept here, so going into a step and back finds them (and the scroll) as they were. */
const folds = signal<{ readonly runId: string; readonly open: Readonly<Record<string, boolean>> }>({ runId: '', open: {} });

/** Whether a row of the run is open, `start` until the user says otherwise, and the switch for it. */
export type Folds = (key: string, start?: boolean) => { readonly open: boolean; readonly toggle: () => void };

export function foldsOf(runId: string): Folds {
  const chosen = folds.value.runId === runId ? folds.value.open : {};
  return (key, start = false) => {
    const open = chosen[key] ?? start;
    return {
      open,
      toggle: () => {
        folds.value = { runId, open: { ...chosen, [key]: !open } };
      },
    };
  };
}
