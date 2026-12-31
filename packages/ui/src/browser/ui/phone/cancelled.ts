import { signal } from '@preact/signals';

/**
 * The runs whose cancel the server accepted. A run says nothing itself until its step has stopped, which can
 * take a while. Kept here, so going into a step or to Runs and back still shows it.
 */
const accepted = signal<ReadonlySet<string>>(new Set());

export function markCancelled(runId: string): void {
  accepted.value = new Set([...accepted.peek(), runId]);
}

export function isCancelled(runId: string): boolean {
  return accepted.value.has(runId);
}
