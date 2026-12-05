import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@omnikes/lib/auth', () => ({
  requireCurrentOrganizationId: vi.fn(),
  requirePermission: vi.fn(),
  requireSubscriptionCapability: vi.fn(),
  getAuthorizedStoreIds: vi.fn(),
}));

vi.mock('@omnikes/services/product.service', () => ({
  productService: {
    create: vi.fn(),
    list: vi.fn(),
    getByBarcode: vi.fn(),
  },
}));

import {
  requireCurrentOrganizationId,
  requirePermission,
  requireSubscriptionCapability,
} from '@omnikes/lib/auth';
import { productService } from '@omnikes/services/product.service';
import { POST } from '@omnikes/app/api/products/route';

describe('POST /api/products subscription entitlement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireCurrentOrganizationId).mockResolvedValue('c12345678901234567890123');
    vi.mocked(requirePermission).mockResolvedValue(undefined);
  });


  it('accepts a product variant without acquisition cost and preserves it as undefined', async () => {
    vi.mocked(requireSubscriptionCapability).mockResolvedValue(undefined);
    vi.mocked(productService.create).mockResolvedValue({
      id: 'product-test',
      name: 'Produit sans coût',
      variants: [{ id: 'variant-test', sku: 'SKU-TEST', price: 100, cost: null }],
    } as never);

    const request = new NextRequest('http://localhost/api/products', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Produit sans coût',
        variants: [{ sku: 'SKU-TEST', price: 100 }],
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(201);
    expect(productService.create).toHaveBeenCalledWith(
      'c12345678901234567890123',
      expect.objectContaining({
        name: 'Produit sans coût',
        variants: [expect.objectContaining({ sku: 'SKU-TEST', price: 100 })],
      }),
      undefined,
    );
    const [, productData] = vi.mocked(productService.create).mock.calls[0];
    expect(productData.variants?.[0]).not.toHaveProperty('cost');
  });

  it('returns 402 when the current plan does not include inventory writes', async () => {
    vi.mocked(requireSubscriptionCapability).mockRejectedValue(
      new Error('Subscription entitlement required: inventory.core'),
    );

    const request = new NextRequest('http://localhost/api/products', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    const response = await POST(request);
    const payload = await response.json();

    expect(response.status).toBe(402);
    expect(payload.error).toBe('Subscription entitlement required: inventory.core');
    expect(productService.create).not.toHaveBeenCalled();
  });
});
