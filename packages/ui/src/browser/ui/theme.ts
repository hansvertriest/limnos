import { signal } from '@preact/signals';
import type { ReadonlySignal } from '@preact/signals';

export type ThemeName = 'basalt' | 'ash';

const KEY = 'limnos.theme';

/** Basalt (dark, the default) or ash (light), remembered in localStorage. */
export class Theme {
  private readonly current = signal<ThemeName>(Theme.stored());

  public get name(): ReadonlySignal<ThemeName> {
    return this.current;
  }

  public toggle(): void {
    this.current.value = this.current.value === 'basalt' ? 'ash' : 'basalt';
    try {
      localStorage.setItem(KEY, this.current.value);
    } catch {
      // Private mode: the choice lasts for this page only.
    }
  }

  private static stored(): ThemeName {
    try {
      return localStorage.getItem(KEY) === 'ash' ? 'ash' : 'basalt';
    } catch {
      return 'basalt';
    }
  }
}
