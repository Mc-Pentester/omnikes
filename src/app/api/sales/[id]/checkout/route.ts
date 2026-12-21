import { NextRequest, NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { prisma } from '@omnikes/lib/prisma';
import { requireCurrentOrganizationId, requirePermission, getAuthenticatedUser, requireStoreAccess, requireSubscriptionCapability } from '@omnikes/lib/auth';
import { idempotencyKeySchema, paymentSchema } from '@omnikes/lib/validation';
import { recordInventoryMovement, updateInventoryQuantity } from '@omnikes/services/inventory.service';

/**
 * POST /api/sales/[id]/checkout
 * Atomic checkout with idempotency
 * - Validates sale state
 * - Creates payment
 * - Deducts stock
 * - Completes sale
 * All in a single transaction
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  let saleId: string | undefined;
  let organizationId: string | undefined;
  let authenticatedUserId: string | undefined;
  let safeIdempotencyKey: string | undefined;
  let paymentData: ReturnType<typeof paymentSchema.parse> | undefined;

  try {
    const { id } = await params;
    saleId = id;
    organizationId = await requireCurrentOrganizationId(request);
    const user = await getAuthenticatedUser(request);
    authenticatedUserId = user?.id;
    
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    await requirePermission(request, 'payment.create');
    await requirePermission(request, 'sale.complete');
    await requireSubscriptionCapability(request, 'pos.sales', 'WRITE');

    // Get idempotency key
    const idempotencyKey = request.headers.get('Idempotency-Key');
    if (!idempotencyKey) {
      return NextResponse.json(
        { error: 'Idempotency-Key header is required' },
        { status: 400 }
      );
    }

    const validatedIdempotencyKey = idempotencyKeySchema.safeParse(idempotencyKey);
    if (!validatedIdempotencyKey.success) {
      return NextResponse.json({ error: 'Invalid Idempotency-Key' }, { status: 400 });
    }
    safeIdempotencyKey = validatedIdempotencyKey.data;

    // Fetch sale to verify store access before transaction
    const saleForAccessCheck = await prisma.sale.findFirst({
      where: { id: saleId, organizationId },
      select: { storeId: true, organizationId: true },
    });

    if (!saleForAccessCheck) {
      return NextResponse.json(
        { error: 'Sale not found' },
        { status: 404 }
      );
    }

    // Verify organization
    if (saleForAccessCheck.organizationId !== organizationId) {
      return NextResponse.json(
        { error: 'Sale not found or access denied' },
        { status: 404 }
      );
    }

    // Verify store access (RBAC store scope)
    if (saleForAccessCheck.storeId) {
      try {
        await requireStoreAccess(request, saleForAccessCheck.storeId);
      } catch {
        return NextResponse.json(
          { error: 'Not authorized to access this store' },
          { status: 403 }
        );
      }
    }

    // Validate payment data only after tenant and store authorization.
    // Unauthorized callers must receive the correct 403/404 without probing payload validation.
    const body = await request.json();
    const parsedPaymentData = paymentSchema.parse(body);
    paymentData = parsedPaymentData;
    if (parsedPaymentData.method === 'CASH' && parsedPaymentData.cashReceived === undefined) {
      return NextResponse.json({ error: 'Cash received amount is required for cash checkout' }, { status: 400 });
    }

    if (!saleId || !organizationId || !safeIdempotencyKey) {
      throw new Error('Checkout context is invalid');
    }
    const checkoutSaleId = saleId;
    const checkoutOrganizationId = organizationId;
    const checkoutUserId = user.id;
    const checkoutIdempotencyKey = safeIdempotencyKey;
    const checkoutPaymentData = parsedPaymentData;

    // Check for existing idempotency record
    const existingIdempotency = await prisma.checkoutIdempotency.findUnique({
      where: {
        organizationId_key: {
          organizationId: checkoutOrganizationId,
          key: checkoutIdempotencyKey,
        },
      },
    });

    if (existingIdempotency) {
      // Check if key was used for a different sale
      if (existingIdempotency.saleId !== saleId) {
        return NextResponse.json(
          { error: 'Idempotency-Key already used for a different sale' },
          { status: 409 }
        );
      }

      // Check if key was used by a different user
      if (existingIdempotency.userId !== user.id) {
        return NextResponse.json(
          { error: 'Idempotency-Key already used by a different user' },
          { status: 409 }
        );
      }

      // Return cached result if completed
      if (existingIdempotency.status === 'COMPLETED') {
        const cachedResponse = JSON.parse(existingIdempotency.responseBody || '{}') as {
          payment?: {
            method?: string;
            amount?: number | string;
            reference?: string | null;
            cashReceived?: number | string | null;
          };
        };
        const cachedPayment = cachedResponse.payment;

        if (
          !cachedPayment ||
          cachedPayment.method !== paymentData.method ||
          Number(cachedPayment.amount) !== Number(paymentData.amount) ||
          (paymentData.method === 'CASH' && Number(cachedPayment.cashReceived) !== Number(paymentData.cashReceived)) ||
          (parsedPaymentData.reference !== undefined &&
          (cachedPayment.reference ?? null) !== (parsedPaymentData.reference ?? null)
          )
        ) {
          return NextResponse.json(
            { error: 'Idempotency-Key already used with different payment data' },
            { status: 409 }
          );
        }

        return NextResponse.json(
          cachedResponse,
          { status: existingIdempotency.responseStatus || 200 }
        );
      }

      // If failed, allow retry
      if (existingIdempotency.status === 'FAILED') {
        // Delete failed record to allow retry
        await prisma.checkoutIdempotency.delete({
          where: { id: existingIdempotency.id },
        });
      } else {
        // Still processing - return conflict
        return NextResponse.json(
          { error: 'Checkout operation already in progress' },
          { status: 409 }
        );
      }
    }

    // Execute atomic checkout transaction
    const result = await prisma.$transaction(async (tx) => {
      // Create idempotency record with PROCESSING status
      const idempotencyRecord = await tx.checkoutIdempotency.create({
        data: {
          organizationId: checkoutOrganizationId,
          userId: checkoutUserId,
          saleId: checkoutSaleId,
          key: checkoutIdempotencyKey,
          status: 'PROCESSING',
        },
      });

      // Lock the sale row so concurrent checkout attempts cannot both
      // validate the same pending sale and create duplicate payments/stock movements.
      const lockedSaleRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM sales
        WHERE id = ${checkoutSaleId} AND "organizationId" = ${checkoutOrganizationId}
        FOR UPDATE
      `;

      if (lockedSaleRows.length === 0) {
        throw new Error('Sale not found or access denied');
      }

      // Reload sale with items and payments after acquiring the row lock.
      const sale = await tx.sale.findUnique({
        where: { id: checkoutSaleId },
        include: {
          items: {
            include: {
              variant: true,
            },
          },
          payments: true,
          store: true,
        },
      });

      if (!sale) {
        throw new Error('Sale not found');
      }

      // Verify organization (re-verify inside transaction for consistency)
      if (sale.organizationId !== checkoutOrganizationId) {
        throw new Error('Sale not found or access denied');
      }

      // Verify store belongs to organization (tenant boundary)
      if (sale.storeId) {
        const storeAccess = await tx.store.findUnique({
          where: { id: sale.storeId },
          include: { organization: true },
        });
        if (!storeAccess || storeAccess.organizationId !== checkoutOrganizationId || !storeAccess.isActive) {
          throw new Error('Not authorized to access this store');
        }
      }

      // Verify sale status
      if (sale.status === 'COMPLETED') {
        throw new Error('Sale is already completed');
      }

      if (sale.status === 'CANCELLED') {
        throw new Error('Sale is cancelled');
      }

      // Verify at least one item
      if (!sale.items || sale.items.length === 0) {
        throw new Error('Sale has no items');
      }

      // Validate payment against the persisted sale total using integer cents.
      // Decimal money values must never be compared with raw JavaScript floating-point equality.
      // sale.total is the authoritative persisted financial total (Decimal(12,2)).
      const toCents = (value: number | string | { toString(): string }): number => {
        const numericValue = Number(value);
        if (!Number.isFinite(numericValue)) {
          throw new Error('Invalid monetary amount');
        }
        return Math.round((numericValue + Number.EPSILON) * 100);
      };

      const expectedTotalCents = toCents(sale.total);
      const receivedAmountCents = toCents(checkoutPaymentData.amount);

      if (receivedAmountCents !== expectedTotalCents) {
        throw new Error(
          `Payment amount mismatch. Expected: ${Number(sale.total).toFixed(2)}, Received: ${Number(checkoutPaymentData.amount).toFixed(2)}`,
        );
      }

      // Verify and lock inventory for each item
      for (const item of sale.items) {
        const inventory = await tx.$queryRaw<Array<{ id: string; quantity: number; reservedQuantity: number }>>`
          SELECT id, quantity, "reservedQuantity"
          FROM inventories
          WHERE "storeId" = ${sale.storeId} AND "variantId" = ${item.variantId}
          FOR UPDATE
        `;

        if (!inventory || inventory.length === 0) {
          throw new Error(`Inventory not found for variant ${item.variant.sku}`);
        }

        const currentInventory = inventory[0];
        const available = currentInventory.quantity - currentInventory.reservedQuantity;

        const requiredBaseUnits = item.quantity * item.baseUnits;
        if (available < requiredBaseUnits) {
          throw new Error(`Insufficient stock for ${item.variant.sku}. Available: ${available}, Required: ${requiredBaseUnits}`);
        }

        // Deduct stock
        await updateInventoryQuantity(
          tx,
          currentInventory.id,
          currentInventory.quantity - requiredBaseUnits,
        );

        // Create SALE movement
        await recordInventoryMovement(tx,{
          data: {
            inventoryId: currentInventory.id,
            type: 'SALE',
            quantity: requiredBaseUnits,
            referenceId: checkoutSaleId,
            referenceType: 'SALE',
            notes: `Sale ${sale.orderNumber}`,
          },
        });
      }

      // CASH checkout requires an open cash session for the sale's store.
      let openCashSessionId: string | null = null;
      if (checkoutPaymentData.method === 'CASH') {
        const cashSession = await tx.cashSession.findFirst({
          where: { organizationId: checkoutOrganizationId, storeId: sale.storeId, status: 'OPEN' },
          select: { id: true },
        });
        if (!cashSession) throw new Error('An open cash session is required for CASH payments');
        openCashSessionId = cashSession.id;
      }

      // Create payment
      const payment = await tx.payment.create({
        data: {
          saleId: checkoutSaleId,
          method: checkoutPaymentData.method,
          amount: checkoutPaymentData.amount,
          reference: checkoutPaymentData.reference || `PAY-${Date.now()}`,
          cashReceived: checkoutPaymentData.method === 'CASH' ? checkoutPaymentData.cashReceived : null,
          changeGiven: checkoutPaymentData.method === 'CASH'
            ? (toCents(checkoutPaymentData.cashReceived!) - toCents(checkoutPaymentData.amount)) / 100
            : null,
          status: 'COMPLETED',
        },
      });

      if (openCashSessionId) {
        await tx.cashMovement.create({
          data: {
            organizationId: checkoutOrganizationId,
            storeId: sale.storeId,
            cashSessionId: openCashSessionId,
            createdBy: checkoutUserId,
            type: 'SALE_CASH',
            amount: checkoutPaymentData.amount,
            referenceId: checkoutSaleId,
            referenceType: 'SALE_PAYMENT',
            note: `Cash checkout for sale ${sale.orderNumber}`,
          },
        });
      }

      // Update sale status to COMPLETED
      await tx.sale.update({
        where: { id: checkoutSaleId },
        data: { status: 'COMPLETED' },
      });

      // Update idempotency record with success
      await tx.checkoutIdempotency.update({
        where: { id: idempotencyRecord.id },
        data: {
          status: 'COMPLETED',
          responseStatus: 201,
          responseBody: JSON.stringify({ payment, sale: { id: sale.id, status: 'COMPLETED' } }),
        },
      });

      // Return completed sale
      return tx.sale.findUnique({
        where: { id: checkoutSaleId },
        include: {
          store: true,
          customer: true,
          items: {
            include: {
              variant: {
                include: { product: true },
              },
            },
          },
          payments: true,
        },
      });
    });

    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Subscription entitlement required:')) return NextResponse.json({ error: error.message }, { status: 402 });
    // Two simultaneous requests can both miss the pre-transaction lookup.
    // The database unique constraint is the final arbiter for the idempotency key.
    // If another transaction committed the same key first, return its cached
    // response instead of surfacing a generic 500.
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'P2002' &&
      organizationId &&
      safeIdempotencyKey &&
      saleId &&
      authenticatedUserId &&
      paymentData
    ) {
      const committedIdempotency = await prisma.checkoutIdempotency.findUnique({
        where: {
          organizationId_key: {
            organizationId,
            key: safeIdempotencyKey,
          },
        },
      });

      if (committedIdempotency) {
        if (committedIdempotency.saleId !== saleId) {
          return NextResponse.json({ error: 'Idempotency-Key already used for a different sale' }, { status: 409 });
        }
        if (committedIdempotency.userId !== authenticatedUserId) {
          return NextResponse.json({ error: 'Idempotency-Key already used by a different user' }, { status: 409 });
        }
        if (committedIdempotency.status !== 'COMPLETED') {
          return NextResponse.json({ error: 'Checkout operation already in progress' }, { status: 409 });
        }

        const cachedResponse = JSON.parse(committedIdempotency.responseBody || '{}') as {
          payment?: {
            method?: string;
            amount?: number | string;
            reference?: string | null;
            cashReceived?: number | string | null;
          };
        };
        const cachedPayment = cachedResponse.payment;
        const paymentMatches = Boolean(
          cachedPayment &&
          cachedPayment.method === paymentData.method &&
          Number(cachedPayment.amount) === Number(paymentData.amount) &&
          (paymentData.method !== 'CASH' || Number(cachedPayment.cashReceived) === Number(paymentData.cashReceived)) &&
          (paymentData.reference === undefined ||
            (cachedPayment.reference ?? null) === (paymentData.reference ?? null))
        );

        if (!paymentMatches) {
          return NextResponse.json({ error: 'Idempotency-Key already used with different payment data' }, { status: 409 });
        }
        return NextResponse.json(
          cachedResponse,
          { status: committedIdempotency.responseStatus || 200 }
        );
      }
    }
    if (error instanceof ZodError) {
      return NextResponse.json(
        { error: 'Invalid request data', details: error.issues },
        { status: 400 }
      );
    }

    // Handle idempotency failure
    if (error instanceof Error && error.message.includes('Idempotency-Key')) {
      return NextResponse.json(
        { error: error.message },
        { status: 409 }
      );
    }

    if (error instanceof Error && (error.message === 'Authentication required' || error.message === 'Invalid or expired session')) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    if (error instanceof Error && error.message.startsWith('Permission required')) {
      return NextResponse.json(
        { error: 'Permission required' },
        { status: 403 }
      );
    }

    if (error instanceof Error && error.message === 'Sale not found or access denied') {
      return NextResponse.json(
        { error: 'Sale not found or access denied' },
        { status: 404 }
      );
    }

    if (error instanceof Error && error.message === 'Sale is already completed') {
      return NextResponse.json(
        { error: 'Sale is already completed' },
        { status: 409 }
      );
    }

    if (error instanceof Error && error.message.startsWith('Insufficient stock')) {
      return NextResponse.json(
        { error: error.message },
        { status: 409 }
      );
    }

    if (error instanceof Error && error.message.startsWith('Payment amount mismatch')) {
      return NextResponse.json(
        { error: error.message },
        { status: 422 }
      );
    }

    if (error instanceof Error && error.message === 'An open cash session is required for CASH payments') {
      return NextResponse.json(
        { error: 'No open cash session. Please open a cash session before processing cash payments.' },
        { status: 409 }
      );
    }

    console.error('Checkout error:', error);
    return NextResponse.json(
      { error: 'Checkout failed' },
      { status: 500 }
    );
  }
}
