import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';

const tick = signal(Date.now());
setInterval(() => {
  tick.value = Date.now();
}, 1000);

/** The time, once a second: live elapsed times and the stale check read it. */
export const now: ReadonlySignal<number> = tick;
