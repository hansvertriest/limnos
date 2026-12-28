import { stepPathCodec } from '@limnos/engine';
import type { Engine } from '@limnos/engine';
import type { NodeView, RunView } from '../contract/ui-api-contract.js';
import type { LiveRunRegistry } from './live-run-registry.js';

/**
 * Reads a run view: the run and its nodes (each with its user-form label) from engine-api, its
 * refs, and whether this server owns it. Shared by the `GET runs/:id` route and the event
 * stream's snapshots.
 * @mechanic ui-http-api
 */
export class RunViewReader {
  constructor(private readonly engine: Engine, private readonly registry: LiveRunRegistry) {}

  public async read(runId: string): Promise<RunView | undefined> {
    const details = await this.engine.getRun(runId);
    if (details === undefined) {
      return undefined;
    }
    const refs = await this.engine.getRefs(runId);
    return {
      run: details.run,
      nodes: details.steps.map((node): NodeView => ({ ...node, label: userLabel(node.path) })),
      refs: refs ?? null,
      owned: this.registry.isOwned(runId),
      // A target chosen at launch is not a pending Pause now: the run goes on until it is reached.
      pauseRequested: details.pauseRequest !== undefined && details.pauseRequest.after === undefined,
      ...details.pauseRequest?.after !== undefined ? { pauseAfter: details.pauseRequest.after } : {},
    };
  }
}

/** `build/02-auth-api/implement` → `build:02/implement`; a path the codec can't parse stays as it is. */
function userLabel(path: string): string {
  const parsed = stepPathCodec.parseStorage(path);
  return parsed.ok ? stepPathCodec.format(parsed.value, 'user') : path;
}
