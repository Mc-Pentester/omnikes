'use client';

import { createContext, useCallback, useContext, useEffect, useState, ReactNode } from 'react';
import { useAuth } from '@omnikes/contexts/AuthContext';

const LEGACY_LOCAL_STORAGE_KEY = 'omnikes.currentStoreId';
const LOCAL_STORAGE_KEY_PREFIX = 'omnikes.currentStoreId';

interface Store {
  id: string;
  name: string;
  code: string;
  address?: string;
  city?: string;
  country?: string;
  phone?: string;
  email?: string;
  isActive: boolean;
}

interface StoreContextType {
  currentStore: Store | null;
  currentStoreId: string | null;
  setCurrentStore: (store: Store | null) => void;
  clearCurrentStore: () => void;
  loading: boolean;
}

const StoreContext = createContext<StoreContextType | undefined>(undefined);

export function StoreProvider({ children }: { children: ReactNode }) {
  const { user, loading: authLoading } = useAuth();
  const [currentStore, setCurrentStoreState] = useState<Store | null>(null);
  const [loading, setLoading] = useState(true);
  const organizationId = user?.organizationId ?? null;
  const storageKey = organizationId
    ? `${LOCAL_STORAGE_KEY_PREFIX}:${organizationId}`
    : null;

  useEffect(() => {
    let active = true;
    setCurrentStoreState(null);

    if (authLoading) {
      setLoading(true);
      return () => { active = false; };
    }

    if (!organizationId || !storageKey) {
      setLoading(false);
      return () => { active = false; };
    }

    setLoading(true);
    try {
      // Never reuse the old global key: it could point to another tenant.
      localStorage.removeItem(LEGACY_LOCAL_STORAGE_KEY);
      const storedStoreId = localStorage.getItem(storageKey);
      if (storedStoreId && active) {
        // The POS hydrates and validates this ID against the authenticated
        // organization's active store list before enabling transactions.
        setCurrentStoreState({ id: storedStoreId } as Store);
      }
    } catch (error) {
      console.error('Error loading store from localStorage:', error);
    } finally {
      if (active) setLoading(false);
    }

    return () => { active = false; };
  }, [authLoading, organizationId, storageKey]);

  const clearCurrentStore = useCallback(() => {
    setCurrentStoreState(null);
    if (!storageKey) return;
    try {
      localStorage.removeItem(storageKey);
    } catch (error) {
      console.error('Error clearing store from localStorage:', error);
    }
  }, [storageKey]);

  const setCurrentStore = useCallback((store: Store | null) => {
    setCurrentStoreState(store);
    if (!storageKey) return;
    try {
      if (store) localStorage.setItem(storageKey, store.id);
      else localStorage.removeItem(storageKey);
    } catch (error) {
      console.error('Error saving store to localStorage:', error);
    }
  }, [storageKey]);

  return (
    <StoreContext.Provider
      value={{
        currentStore,
        currentStoreId: currentStore?.id || null,
        setCurrentStore,
        clearCurrentStore,
        loading,
      }}
    >
      {children}
    </StoreContext.Provider>
  );
}

export function useCurrentStore() {
  const context = useContext(StoreContext);
  if (context === undefined) {
    throw new Error('useCurrentStore must be used within a StoreProvider');
  }
  return context;
}
