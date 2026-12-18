import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@omnikes/lib/prisma';
import {
  requireCurrentOrganizationId,
  requirePermission,
} from '@omnikes/lib/auth';
import { getEffectiveSubscriptionSnapshot } from '@omnikes/services/central-license.service';

export async function GET(request: NextRequest) {
  try {
    const organizationId = await requireCurrentOrganizationId(request);
    await requirePermission(request, 'organization.read');

    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        subscriptionStatus: true,
        subscriptionPlan: true,
        subscriptionExpiresAt: true,
        centralLicenseToken: true,
        centralLicenseOrganizationId: true,
        centralLicenseInstallationId: true,
        centralLicenseOfflineUntil: true,
        centralLicenseLastSyncAt: true,
      },
    });
    if (!organization) {
      return NextResponse.json({ error: 'Organization not found' }, { status: 404 });
    }

    const entitlement = await getEffectiveSubscriptionSnapshot({
      id: organizationId,
      ...organization,
    });

    const expiresAt = entitlement.subscriptionExpiresAt;
    const expiryTimestamp = expiresAt instanceof Date
      ? expiresAt.getTime()
      : typeof expiresAt === 'string'
        ? Date.parse(expiresAt)
        : Number.NaN;
    const expiryValid = Number.isFinite(expiryTimestamp) && expiryTimestamp > Date.now();
    const knownPlan = ['OMNIKES_149', 'OMNIKES_249', 'OMNIKES_299'].includes(entitlement.subscriptionPlan || '');
    let mode: 'FULL' | 'READ_EXPORT' | 'RESTRICTED' = 'READ_EXPORT';
    if (entitlement.subscriptionStatus === 'LEGACY' ||
        (entitlement.subscriptionStatus === 'FREE' && (!expiresAt || expiryValid))) {
      mode = 'FULL';
    } else if (entitlement.subscriptionStatus === 'PERPETUAL') {
      mode = entitlement.subscriptionPlan === 'OMNIKES_299' && !expiresAt ? 'FULL' : 'RESTRICTED';
    } else if (['ACTIVE', 'TRIAL'].includes(entitlement.subscriptionStatus)) {
      mode = expiryValid ? (knownPlan ? 'FULL' : 'RESTRICTED') : 'READ_EXPORT';
    }

    return NextResponse.json({
      status: entitlement.subscriptionStatus,
      plan: entitlement.subscriptionPlan,
      mode,
      expiresAt,
      offlineUntil: organization.centralLicenseOfflineUntil,
      lastSyncAt: organization.centralLicenseLastSyncAt,
      activated: Boolean(organization.centralLicenseToken),
      permanent: entitlement.subscriptionStatus === 'PERPETUAL' && mode === 'FULL',
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'Authentication required') {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }
    if (error instanceof Error && error.message.startsWith('Permission required')) {
      return NextResponse.json({ error: 'Permission required' }, { status: 403 });
    }
    console.error('Central license status failed:', error);
    return NextResponse.json({ error: 'LICENSE_STATUS_FAILED' }, { status: 500 });
  }
}
