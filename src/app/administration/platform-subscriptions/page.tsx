'use client';

import { useEffect, useRef, useState } from 'react';
import { useAuth } from '@omnikes/contexts/AuthContext';
import { AdminPageShell } from '@omnikes/components/layout/AdminPageShell';

type Organization = {
  id: string;
  name: string;
  slug: string;
  country: string;
  currency: string;
  subscriptionStatus: string;
  subscriptionPlan: string | null;
  subscriptionExpiresAt: string | null;
  subscriptionBillingInterval: 'MONTHLY' | 'ANNUAL' | null;
  subscriptionCancelAtPeriodEnd: boolean;
  subscriptionPendingPlan: string | null;
  subscriptionPendingBillingInterval: 'MONTHLY' | 'ANNUAL' | null;
  freeLicenseReason: string | null;
  freeLicenseGrantedAt: string | null;
  freeLicenseGrantedBy: string | null;
};

const PLANS = [
  { value: 'OMNIKES_149', label: 'OmniKès 149 USD' },
  { value: 'OMNIKES_249', label: 'OmniKès 249 USD' },
  { value: 'OMNIKES_299', label: 'OmniKès 299 USD' },
] as const;

type Plan = (typeof PLANS)[number]['value'];

function normalizePlan(value: string | null): Plan {
  return PLANS.some((item) => item.value === value)
    ? value as Plan
    : 'OMNIKES_249';
}

function formatDate(value: string | null) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('fr-HT', {
    dateStyle: 'medium',
    timeZone: 'America/Port-au-Prince',
  }).format(new Date(value));
}

function toDateInputValue(value: string | null) {
  return value ? new Date(value).toISOString().slice(0, 10) : '';
}

export default function PlatformSubscriptionsPage() {
  const { user, loading: authLoading } = useAuth();
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [plan, setPlan] = useState<Plan>('OMNIKES_249');
  const [expiresAt, setExpiresAt] = useState('');
  const [billingInterval, setBillingInterval] = useState<'MONTHLY' | 'ANNUAL'>('ANNUAL');
  const [freeLicenseReason, setFreeLicenseReason] = useState('');
  const [freeLicenseExpiresAt, setFreeLicenseExpiresAt] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const initialSelectionDone = useRef(false);

  const selected = organizations.find((item) => item.id === selectedId) ?? null;

  const selectOrganization = (organization: Organization) => {
    setSelectedId(organization.id);
    setPlan(normalizePlan(organization.subscriptionPlan));
    setExpiresAt(toDateInputValue(organization.subscriptionExpiresAt));
    setBillingInterval(organization.subscriptionBillingInterval ?? 'ANNUAL');
    setFreeLicenseReason(organization.freeLicenseReason ?? '');
    setFreeLicenseExpiresAt(toDateInputValue(organization.subscriptionStatus === 'FREE' ? organization.subscriptionExpiresAt : null));
    setError('');
    setMessage('');
  };

  useEffect(() => {
    if (authLoading) return;
    if (!user?.id || user.canManagePlatformSubscriptions !== true) {
      return;
    }

    let cancelled = false;
    void fetch('/api/platform/subscriptions', { cache: 'no-store' })
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || 'Accès plateforme refusé');
        if (cancelled) return;
        const nextOrganizations = body.organizations ?? [];
        setOrganizations(nextOrganizations);
        const first = nextOrganizations[0] as Organization | undefined;
        if (!initialSelectionDone.current && first) {
          initialSelectionDone.current = true;
          setSelectedId(first.id);
          setPlan(normalizePlan(first.subscriptionPlan));
          setExpiresAt(toDateInputValue(first.subscriptionExpiresAt));
          setBillingInterval(first.subscriptionBillingInterval ?? 'ANNUAL');
          setFreeLicenseReason(first.freeLicenseReason ?? '');
          setFreeLicenseExpiresAt(toDateInputValue(first.subscriptionStatus === 'FREE' ? first.subscriptionExpiresAt : null));
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Erreur de chargement');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [authLoading, user?.id, user?.canManagePlatformSubscriptions]);

  const save = async (action: 'ACTIVATE' | 'CHANGE_PLAN' | 'CANCEL' | 'GRANT_FREE' | 'REVOKE_FREE') => {
    if (!selectedId) return;
    if (action === 'GRANT_FREE' && freeLicenseReason.trim().length < 5) {
      setError('Le motif doit contenir au moins 5 caractères.');
      return;
    }
    if (action === 'ACTIVATE' && !expiresAt) {
      setError('La date d’expiration est obligatoire.');
      return;
    }

    setSaving(true);
    setError('');
    setMessage('');

    try {
      const response = await fetch(`/api/platform/subscriptions/${selectedId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'ACTIVATE'
          ? { action, plan, billingInterval, expiresAt }
          : action === 'CHANGE_PLAN' ? { action, plan, billingInterval }
            : action === 'GRANT_FREE' ? { action, reason: freeLicenseReason.trim(), expiresAt: freeLicenseExpiresAt || null }
              : { action }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Opération refusée');

      setOrganizations((current) =>
        current.map((item) => item.id === selectedId ? body.organization : item),
      );
      setMessage(
        action === 'ACTIVATE'
          ? 'Abonnement activé/renouvelé après confirmation manuelle du paiement.'
          : action === 'CANCEL'
            ? 'Annulation programmée à la fin de la période déjà payée. Les droits restent actifs jusqu’à cette échéance.'
            : action === 'GRANT_FREE'
              ? 'Licence gratuite accordée. Les droits sont actifs sans paiement.'
              : action === 'REVOKE_FREE'
                ? 'Licence gratuite révoquée. Les données historiques restent consultables.'
                : body.organization.subscriptionPendingPlan ? 'Rétrogradation programmée au renouvellement. Le forfait actuel reste actif jusque-là.' : 'Changement de forfait appliqué immédiatement.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Opération impossible');
    } finally {
      setSaving(false);
    }
  };

  if (authLoading) return <main className="p-8">Chargement de la plateforme…</main>;
  if (!user) return null;
  if (user.canManagePlatformSubscriptions !== true) {
    return (
      <main className="p-8">
        <h1 className="text-2xl font-semibold">Accès refusé</h1>
        <p className="mt-3 text-danger">Cette page est réservée à l’opérateur de la plateforme OmniKès.</p>
      </main>
    );
  }
  if (loading) return <main className="p-8">Chargement de la plateforme…</main>;

  return (
    <AdminPageShell><main className="p-6 md:p-8 space-y-6">
      <header>
        <p className="text-sm text-muted">OmniKès Platform</p>
        <h1 className="text-3xl font-semibold">Entitlements & abonnements</h1>
        <p className="mt-1 text-muted">
          Gestion commerciale multi-organisation. Cette interface n’accorde aucun accès aux ventes, stocks ou données métier des tenants.
        </p>
      </header>

      {error && <div className="rounded-lg bg-danger-soft p-3 text-danger">{error}</div>}
      {message && <div className="rounded-lg bg-success-soft p-3 text-success">{message}</div>}

      <section className="grid gap-6 lg:grid-cols-[1fr_420px]">
        <div className="overflow-hidden rounded-xl border bg-surface">
          <div className="border-b px-5 py-4 font-semibold">Organisations</div>
          <div className="divide-y">
            {organizations.map((organization) => (
              <button
                key={organization.id}
                type="button"
                onClick={() => selectOrganization(organization)}
                className={`w-full px-5 py-4 text-left hover:bg-surface-muted ${selectedId === organization.id ? 'bg-info-soft' : ''}`}
              >
                <div className="flex items-center justify-between gap-4">
                  <span className="font-medium">{organization.name}</span>
                  <span className="text-xs font-semibold">{organization.subscriptionStatus}</span>
                </div>
                <div className="mt-1 text-sm text-muted">
                  {organization.slug} · {organization.subscriptionPlan ?? 'Aucun plan'} · {formatDate(organization.subscriptionExpiresAt)}
                </div>
              </button>
            ))}
          </div>
        </div>

        <aside className="rounded-xl border bg-surface p-5">
          {selected ? (
            <>
              <h2 className="text-lg font-semibold">{selected.name}</h2>
              <p className="mt-1 text-sm text-muted">{selected.country} · {selected.currency}</p>

              <dl className="mt-5 space-y-3 text-sm">
                <div><dt className="text-muted">Statut</dt><dd className="font-semibold">{selected.subscriptionStatus}</dd></div>
                <div><dt className="text-muted">Plan</dt><dd>{selected.subscriptionPlan ?? 'Aucun'}</dd></div>
                <div><dt className="text-muted">Périodicité</dt><dd>{selected.subscriptionBillingInterval ?? 'Non renseignée'}</dd></div>
                <div><dt className="text-muted">Expiration</dt><dd>{formatDate(selected.subscriptionExpiresAt)}</dd></div>
                <div><dt className="text-muted">Annulation</dt><dd>{selected.subscriptionCancelAtPeriodEnd ? 'À l’échéance' : 'Non programmée'}</dd></div>
                <div><dt className="text-muted">Prochain forfait</dt><dd>{selected.subscriptionPendingPlan ?? 'Aucun changement programmé'}</dd></div>
                {selected.subscriptionStatus === 'FREE' && (
                  <>
                    <div><dt className="text-muted">Licence Privilège</dt><dd>Offre spéciale du fondateur · Accès complet</dd></div>
                    <div><dt className="text-muted">Motif</dt><dd>{selected.freeLicenseReason ?? '—'}</dd></div>
                    <div><dt className="text-muted">Accordée le</dt><dd>{formatDate(selected.freeLicenseGrantedAt)}</dd></div>
                  </>
                )}
              </dl>

              <div className="mt-6 space-y-4">
                <div className="block text-sm font-medium">
                  <label htmlFor="subscription-plan">Plan</label>
                  <select id="subscription-plan" value={plan} onChange={(event) => setPlan(event.target.value as Plan)} className="mt-1 w-full rounded-lg border px-3 py-2">
                    {PLANS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                  </select>
                </div>

                <div className="block text-sm font-medium">
                  <label htmlFor="subscription-billing-interval">Périodicité</label>
                  <select id="subscription-billing-interval" value={billingInterval} onChange={(event) => setBillingInterval(event.target.value as 'MONTHLY' | 'ANNUAL')} className="mt-1 w-full rounded-lg border px-3 py-2">
                    <option value="MONTHLY">Mensuelle — 14,99 / 24,99 / 29,99 USD selon le plan</option>
                    <option value="ANNUAL">Annuelle — 149 / 249 / 299 USD selon le plan</option>
                  </select>
                </div>

                <div className="block text-sm font-medium">
                  <label htmlFor="subscription-expires-at">Date d’expiration</label>
                  <input id="subscription-expires-at" type="date" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} className="mt-1 w-full rounded-lg border px-3 py-2" />
                </div>

                {selected.subscriptionStatus === 'ACTIVE' && <button type="button" disabled={saving} onClick={() => void save('CHANGE_PLAN')} className="w-full rounded-lg border px-4 py-2.5 disabled:opacity-50">Changer de forfait</button>}

                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void save('ACTIVATE')}
                  className="w-full rounded-lg bg-primary px-4 py-2.5 text-white disabled:opacity-50"
                >
                  {saving ? 'Traitement…' : 'Activer / renouveler'}
                </button>

                <div className="border-t pt-4 space-y-3">
                  <h3 className="font-semibold">Licence Privilège — Offre spéciale du fondateur</h3>
                  <p className="text-sm text-muted">Débloque toutes les fonctionnalités enregistrées, sans paiement. Laisser la date vide pour une licence sans expiration.</p>
                  <div className="block text-sm font-medium">
                    <label htmlFor="free-license-reason">Motif obligatoire</label>
                    <textarea id="free-license-reason" value={freeLicenseReason} onChange={(event) => setFreeLicenseReason(event.target.value)} maxLength={500} rows={3} className="mt-1 w-full rounded-lg border px-3 py-2" placeholder="Ex. partenaire pilote, geste commercial..." />
                  </div>
                  <div className="block text-sm font-medium">
                    <label htmlFor="free-license-expires-at">Date d’expiration (facultative)</label>
                    <input id="free-license-expires-at" type="date" value={freeLicenseExpiresAt} onChange={(event) => setFreeLicenseExpiresAt(event.target.value)} className="mt-1 w-full rounded-lg border px-3 py-2" />
                  </div>
                  <button type="button" disabled={saving} onClick={() => void save('GRANT_FREE')} className="w-full rounded-lg bg-primary px-4 py-2.5 text-white disabled:opacity-50">
                    {saving ? 'Traitement…' : selected.subscriptionStatus === 'FREE' ? 'Mettre à jour la licence gratuite' : 'Accorder une licence gratuite'}
                  </button>
                  {selected.subscriptionStatus === 'FREE' && (
                    <button type="button" disabled={saving} onClick={() => void save('REVOKE_FREE')} className="w-full rounded-lg border border-danger px-4 py-2.5 text-danger disabled:opacity-50">
                      Révoquer la licence gratuite
                    </button>
                  )}
                </div>

                {selected.subscriptionStatus === 'ACTIVE' && !selected.subscriptionCancelAtPeriodEnd && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void save('CANCEL')}
                    className="w-full rounded-lg border border-danger px-4 py-2.5 text-danger disabled:opacity-50"
                  >
                    Annuler l’abonnement
                  </button>
                )}
              </div>
            </>
          ) : (
            <p className="text-sm text-muted">Aucune organisation disponible.</p>
          )}
        </aside>
      </section>
    </main>
    </AdminPageShell>
  );
}
