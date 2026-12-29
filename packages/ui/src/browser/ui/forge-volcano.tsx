import { useEffect, useState } from 'preact/hooks';
import { seededRandom, VolcanoScene } from '../presentation/volcano-scene';
import type { VolcanoActivity, VolcanoLine } from '../presentation/volcano-scene';

/** One tick of the volcano, in ms. */
const TICK_MS = 95;
/** Ticks run before the first frame, so the plume is already up when the screen opens. */
const WARM_UP = 60;

/** What the volcano shows right now: its picture, the lava channel and the crater's glow. */
export interface VolcanoFrame {
  readonly lines: readonly VolcanoLine[];
  readonly channel: readonly VolcanoLine[];
  readonly heat: number;
}

/**
 * Steps one volcano scene for the screen. A still frame when the volcano is cold or the user
 * prefers reduced motion.
 */
export function useVolcano(activity: VolcanoActivity): VolcanoFrame {
  const [frame, setFrame] = useState<VolcanoFrame>(() => snapshot(warmScene(activity)));
  useEffect(() => {
    const scene = warmScene(activity);
    setFrame(snapshot(scene));
    if (activity === 'cold' || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return undefined;
    }
    const timer = setInterval(() => {
      scene.step();
      setFrame(snapshot(scene));
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [activity]);
  return frame;
}

/** The home screen's ASCII volcano, with the crater's glow behind it. */
export function ForgeVolcano({ frame, activity }: { readonly frame: VolcanoFrame; readonly activity: VolcanoActivity }) {
  return (
    <div class={`glow ${activity}`} style={{ '--heat': String(frame.heat) }}>
      <Ascii class="vol" lines={frame.lines} />
    </div>
  );
}

/** The lava channel from the volcano's foot down to the running runs. */
export function LavaChannel({ frame }: { readonly frame: VolcanoFrame }) {
  return <Ascii class="vol chan" lines={frame.channel} />;
}

function Ascii({ lines, class: className }: { readonly lines: readonly VolcanoLine[]; readonly class: string }) {
  return (
    <pre class={className} aria-hidden="true">
      {lines.map((line, i) => (
        <span key={i}>
          {line.map((run, j) => run.tone === null ? run.text : <span key={j} class={run.tone}>{run.text}</span>)}
          {i < lines.length - 1 ? '\n' : ''}
        </span>
      ))}
    </pre>
  );
}

function snapshot(scene: VolcanoScene): VolcanoFrame {
  return { lines: scene.frame(), channel: scene.channel(), heat: scene.heat };
}

function warmScene(activity: VolcanoActivity): VolcanoScene {
  const scene = new VolcanoScene(activity, seededRandom(1209));
  for (let i = 0; i < WARM_UP; i++) {
    scene.step();
  }
  return scene;
}
