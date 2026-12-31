import type { ComponentChildren } from 'preact';
import { useId, useLayoutEffect, useRef } from 'preact/hooks';
import { router } from '../../services';

/**
 * A sheet from the bottom of the phone, over everything else: a native modal `<dialog>`, so the
 * browser keeps the focus in it, makes the page behind it inert and gives the focus back. The close
 * button, Escape, a tap on the backdrop and the browser's back call `onClose`; the caller stops
 * rendering it. A link in it goes on from the screen under it (see `SheetHistory`). Its height follows the visual viewport, so the on-screen keyboard never covers its actions.
 *
 * Render it in `PhoneScreen`'s `sheet` slot, not in the page or the action bar: those are off while
 * the server is out of reach, and a sheet inside them would be stuck.
 */
export function Sheet({ title, full = false, flush = false, right, actions, onClose, children }: {
  readonly title: ComponentChildren;
  /** Always as tall as fits (a conversation), instead of as tall as its content. */
  readonly full?: boolean;
  /** No padding around the content: it is a list of rows. */
  readonly flush?: boolean;
  /** Buttons (`p-ib`, `p-lnk`) before the close button. */
  readonly right?: ComponentChildren;
  /** The buttons in the bar under the content. */
  readonly actions?: ComponentChildren;
  readonly onClose: () => void;
  readonly children: ComponentChildren;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement;
    if (element === null) {
      return undefined;
    }
    const viewport = window.visualViewport;
    const fit = (): void => {
      element.style.setProperty('--vv-height', `${viewport?.height ?? window.innerHeight}px`);
      element.style.setProperty('--vv-top', `${viewport?.offsetTop ?? 0}px`);
    };
    fit();
    viewport?.addEventListener('resize', fit);
    viewport?.addEventListener('scroll', fit);
    element.showModal();
    const closed = router.sheetOpened(() => close.current());
    return () => {
      closed();
      viewport?.removeEventListener('resize', fit);
      viewport?.removeEventListener('scroll', fit);
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);
  // Escape closes the dialog by itself, so the caller hears of it from `close`.
  const closed = (): void => {
    if (dialog.current?.isConnected === true) {
      onClose();
    }
  };
  const onClick = (event: MouseEvent): void => {
    if (event.target === dialog.current) {
      onClose();
      return;
    }
    const href = event.target instanceof Element ? event.target.closest('a')?.getAttribute('href') : undefined;
    if (href?.startsWith('#/') === true && !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      router.follow(href);
    }
  };
  return (
    <dialog ref={dialog} class="p-sheet" aria-labelledby={heading} onClose={closed} onClick={onClick}>
      <div class={`p-sh${full ? ' full' : ''}`}>
        <div class="p-shh">
          <h2 id={heading}>{title}</h2>
          {right}
          <button type="button" class="p-ib" aria-label="Close" onClick={onClose}>✕</button>
        </div>
        <div class={`p-shb${flush ? ' flush' : ''}`}>{children}</div>
        {actions !== undefined && <div class="p-bar">{actions}</div>}
      </div>
    </dialog>
  );
}
