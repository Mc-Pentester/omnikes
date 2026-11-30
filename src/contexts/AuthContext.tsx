'use client';

import { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { errorLogger } from '@omnikes/lib/error-logger';

interface User {
  id: string;
  email: string;
  name: string | null;
  organizationId: string;
  organizationName: string;
  currency?: string;
  currencySymbol?: string;
  canManageUsers?: boolean;
  canManageStores?: boolean;
  canManageRoles?: boolean;
  canCreateStores?: boolean;
  canUpdateStores?: boolean;
  canActivateStores?: boolean;
  canDeactivateStores?: boolean;
  canAuthorizeCredit?: boolean;
  canRequestCredit?: boolean;
  canManageCreditLimit?: boolean;
  canManageCreditSettings?: boolean;
  canViewCredit?: boolean;
  canViewCreditHistory?: boolean;
  canReceiveCreditPayment?: boolean;
  canRefundCreditPayment?: boolean;
  canReturnSale?: boolean;
  canManagePlatformSubscriptions?: boolean;
}

interface AuthContextType {
  user: User | null;
  loading: boolean;
  error: string | null;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refreshUser = async () => {
    try {
      setLoading(true);
      setError(null);
      const response = await fetch('/api/auth/me', { cache: 'no-store' });
      if (response.ok) {
        const data = await response.json();
        setUser(data.user);
      } else {
        setUser(null);
      }
    } catch (err) {
      errorLogger.auth(err, { context: 'AuthContext.refreshUser' });
      setUser(null);
    } finally {
      setLoading(false);
    }
  };

  const login = async (email: string, password: string) => {
    try {
      setLoading(true);
      setError(null);
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Login failed');
      }

      const data = await response.json();
      setUser(data.user);
      await refreshUser();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Login failed';
      setError(message);
      throw err;
    } finally {
      setLoading(false);
    }
  };

  const logout = async () => {
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST' });
      if (!response.ok) {
        errorLogger.auth(new Error(`Logout endpoint returned ${response.status}`), { context: 'AuthContext.logout' });
      }
    } catch (err) {
      errorLogger.auth(err, { context: 'AuthContext.logout' });
    } finally {
      // Clear the local authenticated state even when the network is unavailable.
      setUser(null);
      setError(null);
    }
  };

  useEffect(() => {
    let isMounted = true;
    const loadUser = async () => {
      try {
        setLoading(true);
        const response = await fetch('/api/auth/me');
        if (response.ok) {
          const userData = await response.json();
          if (isMounted) {
            setUser(userData.user);
          }
        }
      } catch {
        if (isMounted) {
          setError('Failed to load user');
        }
      } finally {
        if (isMounted) {
          setLoading(false);
        }
      }
    };
    loadUser();
    return () => {
      isMounted = false;
    };
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading, error, login, logout, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
