'use client';

import { useEffect, useRef } from 'react';
import { useAuth } from '@omnikes/contexts/AuthContext';

export function LicenseSyncTrigger() {
  const { user, loading } = useAuth();
  const attempted = useRef(false);

  useEffect(() => {
    if (loading || !user || attempted.current) return;
    attempted.current = true;

    // Central sync is deliberately best-effort. The local POS and checkout
    // remain available when the licensing service or Internet is unavailable.
    void fetch('/api/license/sync', {
      method: 'POST',
      cache: 'no-store',
    }).catch(() => undefined);
  }, [loading, user]);

  return null;
}
