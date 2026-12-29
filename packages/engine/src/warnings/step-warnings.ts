/**
 * @mechanic step-warnings
 * @responsibility Own every rule about a step's own warnings: which raw warning texts a node keeps and how each one reads.
 * @hides An engine service with one collector per node execution: trimming and collapsing a text to one line, dropping empty texts and duplicates, the 300-character cap (cut with an ellipsis) and the cap of 10 per node, and the shape of the run-level entry.
 * @interface open(step-path) → a collector; collector.add(raw) → the kept warning or why it was dropped; collector.list() → the node's warnings; collector.close() → later texts are dropped; runEntry(path, message) → the run's entry.
 * @dependsOn step-path
 * @rejected Applying the caps where each warning comes in (the tool and the file reader): two copies that drift, and a third for a future YAML rule source.
 * @invariant A warning never changes a node's status, outputs or commits, or the run's flow (r19).
 */
import type { StepWarning } from '../run/run.js';

/** The longest warning text a node keeps; a longer one is cut with an ellipsis. */
export const WARNING_MAX_LENGTH = 300;
/** The most warnings one node keeps. */
export const WARNINGS_PER_NODE = 10;

/** What became of one raw warning. */
export type WarningOutcome =
  | { readonly kept: true; readonly message: string }
  | { readonly kept: false; readonly reason: string };

/** The warnings of one node execution. */
export interface WarningCollector {
  /** The node's step-path in storage form. */
  readonly path: string;
  add(raw: string): WarningOutcome;
  /** The kept warnings, in the order given. */
  list(): readonly string[];
  /** Ends the execution: every later `add` is dropped, so a late warning can't touch the finished node. */
  close(): void;
}

export class StepWarnings {
  constructor(
    private readonly maxLength = WARNING_MAX_LENGTH,
    private readonly perNode = WARNINGS_PER_NODE,
  ) {}

  /** A fresh collector for one execution of the node at `path` (a patched or fresh node starts clean). */
  public open(path: string): WarningCollector {
    const kept: string[] = [];
    let closed = false;
    return {
      path,
      add: raw => {
        if (closed) {
          return { kept: false, reason: 'the step has finished' };
        }
        const message = this.normalize(raw);
        if (message === '') {
          return { kept: false, reason: 'the warning is empty' };
        }
        if (kept.includes(message)) {
          return { kept: false, reason: 'this warning was already recorded' };
        }
        if (kept.length >= this.perNode) {
          return { kept: false, reason: `this step already has ${this.perNode} warnings, the most it keeps` };
        }
        kept.push(message);
        return { kept: true, message };
      },
      list: () => [...kept],
      close: () => {
        closed = true;
      },
    };
  }

  /** The run-level entry of a node's kept warning. */
  public runEntry(path: string, message: string): StepWarning {
    return { path, message };
  }

  private normalize(raw: string): string {
    const line = raw.replace(/\s+/g, ' ').trim();
    return line.length > this.maxLength ? `${line.slice(0, this.maxLength - 1).trimEnd()}…` : line;
  }
}
