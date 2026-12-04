import { useCallback, useLayoutEffect, useRef } from 'react';

// Async loaders can report errors in the current language without restarting on a language change.
export function useRequestText<Args extends unknown[]>(format: (...args: Args) => string) {
  const current = useRef(format);
  useLayoutEffect(() => {
    current.current = format;
  }, [format]);
  return useCallback((...args: Args) => current.current(...args), []);
}
