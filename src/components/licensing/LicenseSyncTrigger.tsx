'use client';

import { useEffect } from 'react';
import { useAuth } from '@omnikes/contexts/AuthContext';

const HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function LicenseSyncTrigger() {
  const { user, loading } = useAuth();
  const organizationId = user?.organizationId;

  useEffect(() => {
    if (loading || !organizationId) return;

    let active = true;
    const sync = () => {
      if (!active) return;
      // Best-effort only: a central outage never blocks local checkout.
      void fetch('/api/license/sync', {
        method: 'POST',
        cache: 'no-store',
      }).catch(() => undefined);
    };

    sync();
    const interval = window.setInterval(sync, HEARTBEAT_INTERVAL_MS);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [loading, organizationId]);

  return null;
}
