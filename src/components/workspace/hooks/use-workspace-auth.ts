'use client';

import { useEffect, useState } from 'react';
import { getWorkspaceApiGeneration } from '@/components/workspace/api/client';
import { useStore } from '@/lib/store';
import { apiCall } from '@/components/workspace/shared';
import { initializeClientUserPreferences } from '@/components/workspace/modules/shared/user-preferences-cache';

export function useWorkspaceAuth() {
  const { user, setUser } = useStore();
  const [initialized, setInitialized] = useState(false);

  useEffect(() => {
    let cancelled = false;

    const checkAuth = async () => {
      const generation = getWorkspaceApiGeneration();
      try {
        const result = await apiCall('auth', {
          method: 'POST',
          body: JSON.stringify({ action: 'me' }),
        });
        if (cancelled || generation !== getWorkspaceApiGeneration()) return;
        if (result.success && result.data) {
          setUser(result.data);
          initializeClientUserPreferences(result.data.id, result.data.preferences);
        } else {
          setUser(null);
        }
      } catch {
        if (!cancelled && generation === getWorkspaceApiGeneration()) setUser(null);
      } finally {
        if (!cancelled) setInitialized(true);
      }
    };

    void checkAuth();

    return () => {
      cancelled = true;
    };
  }, [setUser]);

  return { initialized, user };
}
