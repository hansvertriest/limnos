import type { ComponentChildren } from 'preact';
import { runName } from '../presentation/node-presentation';
import type { Display } from '../presentation/node-presentation';

/** The status glyph: an ingot in the status's metal, with the hammer mark when patched, and the `⚠ n` mark when steps warned. */
export function Glyph({ display, mark = true }: { readonly display: Display; readonly mark?: boolean }) {
  return (
    <>
      <i class={`g ${display.tone}${display.patched ? ' hm' : ''}`} title={display.aside !== undefined ? `${display.word}, ${display.aside}` : display.word} />
      {mark && <WarnMark count={display.warned} />}
    </>
  );
}

/** The step-warning mark, `⚠ n`; nothing when no step warned. */
export function WarnMark({ count }: { readonly count: number }) {
  if (count <= 0) {
    return null;
  }
  return <span class="wm" title={`${count} step warning${count === 1 ? '' : 's'}`}>⚠ {count}</span>;
}

/**
 * A status pill: glyph, word and its aside (`forging`, `tempered`, `patched`). The tooltip holds the
 * full text, as a phone's runs table hides the aside.
 */
export function Pill({ display, word }: { readonly display: Display; readonly word?: string }) {
  const text = word ?? display.word;
  return (
    <span class={`pill ${display.tone}`} title={display.aside !== undefined ? `${text} · ${display.aside}` : text}>
      <Glyph display={display} mark={false} />
      {text}
      {display.aside !== undefined && <span class="fnt"> · {display.aside}</span>}
      <WarnMark count={display.warned} />
    </span>
  );
}

export function Hammer() {
  return (
    <svg class="ham" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
      <path d="M1.6 4.2 L5 1.2 L7.6 4 L4.2 7 Z" />
      <path d="M5.9 5.5 L10.8 10.6" />
    </svg>
  );
}

/** The `patched` tag next to a run or slice. */
export function PatchTag() {
  return <span class="ptag" title="Started from the parent's result instead of starting over"><Hammer />patched</span>;
}

/** A run id as a name: the scoping doc's slug (ellipsed by its container) and the quiet 3-hex tag; the full id as its title. */
export function RunId({ id, class: className = 'cid' }: { readonly id: string; readonly class?: string }) {
  const { name, tag, full } = runName(id);
  return (
    <span class={className} title={full}>
      <span class="rn">{name}</span>
      {tag !== undefined && name !== full && <span class="rtag">{tag}</span>}
    </span>
  );
}

export function Logo() {
  return (
    <div class="logo">
      <svg width="20" height="18" viewBox="0 0 20 18" fill="none">
        <path d="M1.5 16.5 L7.5 5 L10 8.5 L12.5 5 L18.5 16.5 Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />
        <path d="M7.9 0.9 L10 5 L11.6 1.9" stroke="var(--em)" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      LIMNOS
    </div>
  );
}

/** Loading placeholder bars. */
export function Skeleton({ lines, full }: { readonly lines: number; readonly full?: boolean }) {
  return <>{Array.from({ length: lines }, (_, i) => <div key={i} class={`sk${full === true ? ' full' : ''}`} style={{ width: `${40 + ((i * 37) % 50)}%` }} />)}</>;
}

/** An empty state: a big line and an explanation. */
export function Empty({ title, children }: { readonly title?: string; readonly children?: ComponentChildren }) {
  return (
    <div class="empty">
      {title !== undefined && <div class="big">{title}</div>}
      {children}
    </div>
  );
}

/** Text with `backticks` shown as code. */
export function Ticked({ text }: { readonly text: string }) {
  const parts = text.split(/`([^`]+)`/);
  return <>{parts.map((part, i) => i % 2 === 1 ? <code key={i}>{part}</code> : part)}</>;
}
