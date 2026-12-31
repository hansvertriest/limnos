import { describe, expect, it } from 'vitest';
import { PHONE_QUERY, phoneSignal } from './phone-media';

describe('phone switch (r47)', () => {
  it('follows the one media query', () => {
    let changed: (event: { matches: boolean }) => void = () => undefined;
    const asked: string[] = [];
    const phone = phoneSignal({
      matchMedia: (query: string) => {
        asked.push(query);
        return {
          matches: true,
          addEventListener: (_: string, listener: typeof changed) => {
            changed = listener;
          },
        } as unknown as MediaQueryList;
      },
    });
    expect(asked).toEqual([PHONE_QUERY]);
    expect(phone.value).toBe(true);
    changed({ matches: false });
    expect(phone.value).toBe(false);
  });
});
