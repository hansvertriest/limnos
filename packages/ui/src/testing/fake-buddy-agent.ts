// A scripted Review Buddy agent: each turn runs the next script against the real sink and toolset.
// Never calls a model. Test code only.
import type { BuddyAgent, BuddyToolset, BuddyTurn, BuddyTurnResult, BuddyTurnSink } from '../server/buddy/buddy-agent.js';

/** One scripted turn: stream text, call tools, answer a result. */
export type BuddyScript = (turn: BuddyTurn, sink: BuddyTurnSink, tools: BuddyToolset, signal: AbortSignal) => Promise<BuddyTurnResult>;

export class FakeBuddyAgent implements BuddyAgent {
  public readonly turns: BuddyTurn[] = [];
  private readonly scripts: BuddyScript[];

  constructor(...scripts: BuddyScript[]) {
    this.scripts = scripts;
  }

  /** Adds scripts for later turns. */
  public then(...scripts: BuddyScript[]): this {
    this.scripts.push(...scripts);
    return this;
  }

  public run(turn: BuddyTurn, sink: BuddyTurnSink, signal: AbortSignal): Promise<BuddyTurnResult> {
    this.turns.push(turn);
    const script = this.scripts.shift() ?? says('ok');
    return script(turn, sink, turn.tools, signal);
  }
}

/** A turn that streams `text` in two chunks and succeeds in session `session`. */
export function says(text: string, session = 's1'): BuddyScript {
  return async (_turn, sink) => {
    await Promise.resolve();
    const half = Math.ceil(text.length / 2);
    sink.text(text.slice(0, half));
    sink.text(text.slice(half));
    return { ok: true, sessionId: session };
  };
}
