/** Runs, run views and engine events for the notch's tests. */
import type { EngineEvent, NodeView, Run, RunSummary, RunView } from '@limnos/ui/browser-kit';

/** 30 Dec 2026, 14:12 local time. */
export const NOW = new Date(2026, 11, 30, 14, 12, 0).getTime();

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function run(id: string, overrides: Partial<Run> = {}): Run {
  return {
    formatVersion: 4, id, pipeline: 'scope-to-pr', pipelineFile: '/p/scope-to-pr.yaml', inputs: {}, repos: {},
    extraContext: [], status: 'running', startedAt: iso(NOW - 60_000), costUsd: 0, tokens: { input: 0, output: 0 }, warnings: [],
    ...overrides,
  };
}

export function node(path: string, order: number, overrides: Partial<NodeView> = {}): NodeView {
  return { path, label: path.split('/').at(-1) ?? path, kind: 'agent', status: 'pending', order, outputs: {}, commits: {}, ...overrides };
}

export function view(id: string, nodes: NodeView[], overrides: Partial<RunView> = {}, runOverrides: Partial<Run> = {}): RunView {
  return { run: run(id, runOverrides), nodes, refs: null, owned: true, pauseRequested: false, ...overrides };
}

export function summary(id: string, overrides: Partial<RunSummary> = {}): RunSummary {
  return { id, pipeline: 'scope-to-pr', status: 'running', hasExtraContext: false, startedAt: iso(NOW - 60_000), costUsd: 0, stepWarnings: 0, ...overrides };
}

/** A run of six steps with a stack of three slices at `build`. */
export function stackView(id: string, sliceStatus: readonly NodeView['status'][]): RunView {
  const slices = ['01-schema', '02-auth-api', '03-ui'];
  return view(id, [
    node('scope', 0, { status: 'succeeded' }),
    node('plan', 1, { status: 'reused' }),
    node('slices', 2, { status: 'succeeded' }),
    node('build', 3, { kind: 'stack', status: 'running' }),
    ...slices.map((key, i) => node(`build/${key}/implement`, 3 + (i + 1) / 10, { status: sliceStatus[i] ?? 'pending' })),
    node('review', 4),
    node('pr', 5),
  ]);
}

let seq = 100;
export function event(runId: string, at: number, body: Record<string, unknown>): { readonly type: 'event'; readonly event: EngineEvent } {
  seq += 1;
  return { type: 'event', event: { runId, seq, time: iso(at), ...body } as EngineEvent };
}
