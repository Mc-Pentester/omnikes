'use client';

import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useAuth } from '@omnikes/contexts/AuthContext';
import { AdminPageShell } from '@omnikes/components/layout/AdminPageShell';

interface LicenseStatus {
  status: string;
  mode: 'FULL' | 'READ_EXPORT' | 'RESTRICTED';
  plan: string | null;
  expiresAt: string | null;
  offlineUntil: string | null;
  lastSyncAt: string | null;
  activated: boolean;
}

const PLAN_LABELS: Record<string, string> = {
  OMNIKES_149: 'Essentiel',
  OMNIKES_249: 'Professionnel',
  OMNIKES_299: 'Entreprise',
  FREE: 'Gratuite',
};

const ERROR_LABELS: Record<string, string> = {
  ACTIVATION_CODE_INVALID: 'Ce code est invalide ou a expiré.',
  ACTIVATION_CODE_ALREADY_REDEEMED: 'Ce code a déjà été utilisé sur une autre installation.',
  SUBSCRIPTION_NOT_ACTIVE: 'Aucun abonnement actif ne permet cette activation.',
  INSTALLATION_LIMIT_REACHED: 'La limite d’installations de cette organisation est atteinte.',
  INSTALLATION_ID_CONFLICT: 'Cette installation ne correspond pas à son identité enregistrée.',
  INSTALLATION_SECRET_CONFLICT: 'Le secret de cette installation ne correspond pas à celui déjà enregistré.',
  CENTRAL_LICENSE_NOT_CONFIGURED: 'La plateforme centrale de licences n’est pas encore configurée sur cette version.',
  LICENSE_SERVICE_UNAVAILABLE: 'Le service central est temporairement indisponible. Les opérations locales restent disponibles selon la licence en cache.',
};

function formatDate(value: string | null) {
  if (!value) return 'Non définie';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Non définie' : date.toLocaleString('fr-FR');
}

export default function AdministrationLicensePage() {
  const { user, loading: authLoading } = useAuth();
  const [status, setStatus] = useState<LicenseStatus | null>(null);
  const [activationCode, setActivationCode] = useState('');
  const [loading, setLoading] = useState(true);
  const [activating, setActivating] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const fetchStatus = useCallback(async (): Promise<LicenseStatus> => {
    const response = await fetch('/api/license/status', { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Impossible de consulter la licence.');
    return data as LicenseStatus;
  }, []);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      setStatus(await fetchStatus());
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible de consulter la licence.');
    } finally {
      setLoading(false);
    }
  }, [fetchStatus]);

  useEffect(() => {
    if (authLoading || !user) return;
    let cancelled = false;

    const load = async () => {
      try {
        const nextStatus = await fetchStatus();
        if (!cancelled) {
          setStatus(nextStatus);
          setError('');
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Impossible de consulter la licence.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [authLoading, user, fetchStatus]);

  const activate = async (event: FormEvent) => {
    event.preventDefault();
    setActivating(true);
    setError('');
    setMessage('');
    try {
      const response = await fetch('/api/license/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ activationCode: activationCode.trim().toUpperCase() }),
      });
      const data = await response.json();
      if (!response.ok) {
        const code = typeof data.error === 'string' ? data.error : 'LICENSE_ACTIVATION_FAILED';
        throw new Error(ERROR_LABELS[code] || code);
      }
      setActivationCode('');
      setMessage('La licence a été vérifiée et enregistrée sur cette installation.');
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'L’activation de la licence a échoué.');
    } finally {
      setActivating(false);
    }
  };

  if (authLoading) {
    return <main className="p-8">Chargement de la licence…</main>;
  }
  if (!user) return null;
  if (loading) return <main className="p-8">Chargement de la licence…</main>;

  const planLabel = status?.plan
    ? PLAN_LABELS[status.plan] || status.plan
    : status?.status === 'LEGACY' ? 'Ancienne licence' : 'Aucun forfait';

  const readOnly = status?.mode === 'READ_EXPORT';
  const restricted = status?.mode === 'RESTRICTED';

  return (
    <AdminPageShell>
      <main className="space-y-6 p-6 md:p-8">
        <header>
          <p className="text-sm text-muted">Administration</p>
          <h1 className="text-3xl font-semibold">Licence de cette installation</h1>
          <p className="mt-1 text-muted">
            Activer un code fourni par l’opérateur OmniKès et consulter l’état de la licence locale.
          </p>
        </header>

        <nav className="flex flex-wrap gap-2">
          <a href="/administration/organization" className="rounded-lg border px-4 py-2 text-sm hover:bg-surface-muted">Organisation</a>
          <a href="/administration/license" className="rounded-lg bg-info-soft px-4 py-2 text-sm font-medium text-info">Licence</a>
          {user.canManagePlatformSubscriptions === true && (
            <a href="/administration/platform-subscriptions" className="rounded-lg border px-4 py-2 text-sm hover:bg-surface-muted">Abonnement plateforme</a>
          )}
        </nav>

        {error && <div role="alert" className="rounded-lg bg-danger-soft p-3 text-danger">{error}</div>}
        {message && <div role="status" className="rounded-lg bg-success-soft p-3 text-success">{message}</div>}

        <section className="grid gap-6 lg:grid-cols-[1fr_380px]">
          <div className="rounded-xl border bg-surface p-5">
            <h2 className="text-lg font-semibold">État de la licence</h2>
            <dl className="mt-4 grid gap-4 sm:grid-cols-2">
              <div>
                <dt className="text-sm text-muted">État</dt>
                <dd className="mt-1 font-medium">
                  {restricted ? 'Forfait non reconnu — accès suspendu' : readOnly ? 'Lecture et export uniquement' : status?.activated ? 'Licence activée' : 'Essai ou licence locale'}
                </dd>
              </div>
              <div>
                <dt className="text-sm text-muted">Forfait</dt>
                <dd className="mt-1 font-medium">{planLabel}</dd>
              </div>
              <div>
                <dt className="text-sm text-muted">Expiration du forfait</dt>
                <dd className="mt-1">{formatDate(status?.expiresAt ?? null)}</dd>
              </div>
              <div>
                <dt className="text-sm text-muted">Fin de la période hors ligne</dt>
                <dd className="mt-1">{formatDate(status?.offlineUntil ?? null)}</dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="text-sm text-muted">Dernière synchronisation centrale</dt>
                <dd className="mt-1">{formatDate(status?.lastSyncAt ?? null)}</dd>
              </div>
            </dl>
            <p className="mt-5 rounded-lg bg-surface-muted p-3 text-sm text-muted">
              OmniKès reste utilisable localement lorsque Internet ou le serveur central est indisponible.
              Une licence active autorise les opérations d’écriture hors ligne pendant sept jours au maximum.
              Au-delà, l’application conserve l’accès en lecture et à l’export des données.
            </p>
          </div>

          <div className="rounded-xl border bg-surface p-5">
            <h2 className="text-lg font-semibold">Activer un code</h2>
            <p className="mt-1 text-sm text-muted">
              Saisissez le code à usage unique transmis par l’opérateur de la plateforme.
            </p>
            <form onSubmit={activate} className="mt-5 space-y-4">
              <label className="block">
                <span className="text-sm font-medium">Code d’activation</span>
                <input
                  value={activationCode}
                  onChange={(event) => setActivationCode(event.target.value.toUpperCase())}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={80}
                  required
                  placeholder="XXXX-XXXX-XXXX-…"
                  className="mt-1 w-full rounded-lg border bg-background px-3 py-2 font-mono tracking-wide"
                />
              </label>
              <button
                type="submit"
                disabled={activating || activationCode.trim().length < 20}
                className="w-full rounded-lg bg-primary px-4 py-2 font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
              >
                {activating ? 'Activation en cours…' : 'Activer la licence'}
              </button>
            </form>
          </div>
        </section>
      </main>
    </AdminPageShell>
  );
}
