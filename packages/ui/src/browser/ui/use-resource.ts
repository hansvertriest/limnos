import { useEffect, useState } from 'preact/hooks';

/** A read the screen shows: loading, its value, or why it failed. */
export type Resource<T> =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly value: T }
  | { readonly kind: 'error'; readonly message: string };

/**
 * Loads data through a ui-api-client call whenever `key` changes; an answer for an older key is
 * dropped. The loader is the only way screens read anything that isn't run-view-state.
 */
export function useResource<T>(key: string | null, load: () => Promise<T>): Resource<T> {
  const [state, setState] = useState<{ key: string | null; resource: Resource<T> }>({ key, resource: { kind: 'loading' } });
  useEffect(() => {
    if (key === null) {
      return;
    }
    let current = true;
    setState({ key, resource: { kind: 'loading' } });
    load().then(
      value => {
        if (current) {
          setState({ key, resource: { kind: 'ready', value } });
        }
      },
      (error: unknown) => {
        if (current) {
          setState({ key, resource: { kind: 'error', message: error instanceof Error ? error.message : String(error) } });
        }
      },
    );
    return () => {
      current = false;
    };
    // The key names what is loaded; the loader closure changes on every render.
  }, [key]);
  return state.key === key ? state.resource : { kind: 'loading' };
}
