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

    return NextResponse.json({
      status: entitlement.subscriptionStatus,
      plan: entitlement.subscriptionPlan,
      expiresAt: entitlement.subscriptionExpiresAt,
      offlineUntil: organization.centralLicenseOfflineUntil,
      lastSyncAt: organization.centralLicenseLastSyncAt,
      activated: Boolean(organization.centralLicenseToken),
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
