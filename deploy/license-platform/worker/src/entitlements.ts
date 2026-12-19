export const LICENSE_CAPABILITIES = [
  "pos.sales",
  "inventory.core",
  "inventory.transfers",
  "purchases.manage",
  "customers.credit",
  "reports.advanced",
  "organization.multi_store",
  "analytics.consolidated",
  "catalog.centralized",
  "backup.automated",
  "data.read",
  "data.export",
] as const;

export type LicenseCapability = (typeof LICENSE_CAPABILITIES)[number];

export interface LicenseEntitlementSnapshot {
  planCode: string | null;
  subscriptionStatus: string;
  subscriptionExpiresAt: string | null;
}

const PLAN_LEVEL: Record<string, number> = {
  OMNIKES_149: 1,
  OMNIKES_249: 2,
  OMNIKES_299: 3,
};

const CAPABILITY_LEVEL: Record<LicenseCapability, number> = {
  "pos.sales": 1,
  "inventory.core": 1,
  "inventory.transfers": 2,
  "purchases.manage": 2,
  "customers.credit": 2,
  "reports.advanced": 2,
  "organization.multi_store": 2,
  "analytics.consolidated": 3,
  "catalog.centralized": 3,
  "backup.automated": 2,
  "data.read": 1,
  "data.export": 2,
};

export const READ_EXPORT_CAPABILITIES: readonly LicenseCapability[] = [
  "data.read",
  "data.export",
];

export function resolveLicenseCapabilities(
  subscription: LicenseEntitlementSnapshot,
  now = Date.now(),
): LicenseCapability[] {
  const status = subscription.subscriptionStatus;
  const legacy = status === "LEGACY";
  const free = status === "FREE" && subscription.planCode === "FREE";
  const perpetual = status === "PERPETUAL";
  const active = legacy || free || perpetual || status === "TRIAL" || status === "ACTIVE";
  const expiry = subscription.subscriptionExpiresAt
    ? Date.parse(subscription.subscriptionExpiresAt)
    : Number.NaN;
  const expiryIsValid = Number.isFinite(expiry) && expiry > now;
  const validUntil = legacy || perpetual || (free ? !subscription.subscriptionExpiresAt || expiryIsValid : expiryIsValid);

  if (!active || !validUntil) return [...READ_EXPORT_CAPABILITIES];

  if (free) return [...LICENSE_CAPABILITIES];

  if (perpetual) return subscription.planCode === "OMNIKES_299" ? [...LICENSE_CAPABILITIES] : [];

  if (legacy) {
    return LICENSE_CAPABILITIES.filter((capability) => CAPABILITY_LEVEL[capability] === 1);
  }

  const planLevel = subscription.planCode ? PLAN_LEVEL[subscription.planCode] : undefined;
  if (!planLevel) return [];

  return LICENSE_CAPABILITIES.filter((capability) => CAPABILITY_LEVEL[capability] <= planLevel);
}
