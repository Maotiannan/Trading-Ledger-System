'use client';

import { getWorkspaceApiGeneration } from '@/components/workspace/api/client';
import { useCallback, useMemo, useRef } from 'react';

export function useLatestRequestGuard() {
  const tokenRef = useRef(0);
  const generationRef = useRef(0);

  const nextToken = useCallback(() => {
    generationRef.current = getWorkspaceApiGeneration();
    tokenRef.current += 1;
    return tokenRef.current;
  }, []);

  const isLatest = useCallback((token: number) => tokenRef.current === token && generationRef.current === getWorkspaceApiGeneration(), []);

  return useMemo(() => ({
    nextToken,
    isLatest,
  }), [isLatest, nextToken]);
}
