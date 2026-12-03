import { NextRequest, NextResponse } from 'next/server';
import {
  requireCurrentOrganizationId,
  requireAuthenticatedUser,
} from '@omnikes/lib/auth';
import {
  CentralLicenseError,
  syncCentralLicense,
} from '@omnikes/services/central-license.service';

export async function POST(request: NextRequest) {
  try {
    const organizationId = await requireCurrentOrganizationId(request);
    await requireAuthenticatedUser(request);
    const result = await syncCentralLicense(organizationId);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof CentralLicenseError) {
      return NextResponse.json(
        { configured: true, synced: false, error: error.code },
        { status: error.statusCode },
      );
    }
    if (error instanceof Error && error.message === 'Authentication required') {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }
    console.error('Central license heartbeat failed:', error);
    return NextResponse.json(
      { configured: true, synced: false, error: 'LICENSE_SYNC_FAILED' },
      { status: 503 },
    );
  }
}
