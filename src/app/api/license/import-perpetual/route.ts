import { NextRequest, NextResponse } from 'next/server';
import {
  requireCurrentOrganizationId,
  requirePermission,
} from '@omnikes/lib/auth';
import {
  CentralLicenseError,
  importPerpetualCentralLicense,
} from '@omnikes/services/central-license.service';

export async function POST(request: NextRequest) {
  try {
    const organizationId = await requireCurrentOrganizationId(request);
    await requirePermission(request, 'organization.update');

    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const token = typeof body?.license === 'string' ? body.license.trim() : '';
    if (!token || token.length > 8192) {
      return NextResponse.json({ error: 'INVALID_LICENSE_IMPORT' }, { status: 400 });
    }

    const license = await importPerpetualCentralLicense(organizationId, token);
    return NextResponse.json({ success: true, license });
  } catch (error) {
    if (error instanceof CentralLicenseError) {
      return NextResponse.json({ error: error.code }, { status: error.statusCode });
    }
    if (error instanceof Error && error.message === 'Authentication required') {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }
    if (error instanceof Error && error.message.startsWith('Permission required')) {
      return NextResponse.json({ error: 'Permission required' }, { status: 403 });
    }
    console.error('Perpetual license import failed:', error);
    return NextResponse.json({ error: 'LICENSE_IMPORT_FAILED' }, { status: 500 });
  }
}
