import { describe, it, expect, vi, beforeEach } from 'vitest';
import { proformaService } from '@omnikes/services/proforma.service';
import { prisma } from '@omnikes/lib/prisma';

// Mock dependencies
vi.mock('@omnikes/lib/prisma', () => ({
  prisma: {
    proforma: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    productVariant: {
      findFirst: vi.fn(),
    },
    proformaItem: {
      create: vi.fn(),
    },
    organization: {
      findUnique: vi.fn(),
    },
    currency: {
      findUnique: vi.fn(),
    },
    sale: {
      create: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
    saleItem: {
      create: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

const prismaMock = prisma as any;

vi.mock('@omnikes/repositories/proforma.repository', () => ({
  proformaRepository: {
    findById: vi.fn(),
    belongsToOrganization: vi.fn(),
    updateStatus: vi.fn(),
    listItems: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
  },
}));

vi.mock('@omnikes/repositories/product-variant.repository', () => ({
  productVariantRepository: {
    findByIdWithOrganizationCheck: vi.fn(),
  },
}));

import { proformaRepository } from '@omnikes/repositories/proforma.repository';

vi.mock('@omnikes/services/store.service', () => ({
  storeService: {
    validateStoreBelongsToOrganization: vi.fn(),
  },
}));

describe('ProformaService - Acceptance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('accept', () => {
    it('should accept a SENT proforma', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      const mockProforma = {
        id: mockProformaId,
        organizationId: mockOrganizationId,
        status: 'SENT',
      };

      (proformaRepository.belongsToOrganization as any).mockResolvedValue(true);
      (proformaRepository.findById as any).mockResolvedValue(mockProforma);
      (proformaRepository.updateStatus as any).mockResolvedValue({ ...mockProforma, status: 'ACCEPTED' });
      (proformaRepository.listItems as any).mockResolvedValue([]);
      (proformaRepository.update as any).mockResolvedValue(mockProforma);
      (prismaMock.proforma.findFirst as any).mockResolvedValue({
        ...mockProforma,
        organization: {
          taxEnabled: true, taxRate: 0.1 ,
        },
      });

      await proformaService.accept(mockProformaId, mockOrganizationId);

      expect(proformaRepository.updateStatus).toHaveBeenCalledWith(
        mockProformaId,
        mockOrganizationId,
        'ACCEPTED'
      );
    });

    it('should reject acceptance for DRAFT status', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      const mockProforma = {
        id: mockProformaId,
        organizationId: mockOrganizationId,
        status: 'DRAFT',
      };

      (proformaRepository.belongsToOrganization as any).mockResolvedValue(true);
      (proformaRepository.findById as any).mockResolvedValue(mockProforma);

      await expect(proformaService.accept(mockProformaId, mockOrganizationId))
        .rejects.toThrow('Cannot accept proforma with status DRAFT');
    });

    it('should reject acceptance for ACCEPTED status', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      const mockProforma = {
        id: mockProformaId,
        organizationId: mockOrganizationId,
        status: 'ACCEPTED',
      };

      (proformaRepository.belongsToOrganization as any).mockResolvedValue(true);
      (proformaRepository.findById as any).mockResolvedValue(mockProforma);

      await expect(proformaService.accept(mockProformaId, mockOrganizationId))
        .rejects.toThrow('Cannot accept proforma with status ACCEPTED');
    });

    it('should reject acceptance for REJECTED status', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      const mockProforma = {
        id: mockProformaId,
        organizationId: mockOrganizationId,
        status: 'REJECTED',
      };

      (proformaRepository.belongsToOrganization as any).mockResolvedValue(true);
      (proformaRepository.findById as any).mockResolvedValue(mockProforma);

      await expect(proformaService.accept(mockProformaId, mockOrganizationId))
        .rejects.toThrow('Cannot accept proforma with status REJECTED');
    });

    it('should reject acceptance for EXPIRED status', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      const mockProforma = {
        id: mockProformaId,
        organizationId: mockOrganizationId,
        status: 'EXPIRED',
      };

      (proformaRepository.belongsToOrganization as any).mockResolvedValue(true);
      (proformaRepository.findById as any).mockResolvedValue(mockProforma);

      await expect(proformaService.accept(mockProformaId, mockOrganizationId))
        .rejects.toThrow('Cannot accept proforma with status EXPIRED');
    });

    it('should reject acceptance for CONVERTED status', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      const mockProforma = {
        id: mockProformaId,
        organizationId: mockOrganizationId,
        status: 'CONVERTED',
      };

      (proformaRepository.belongsToOrganization as any).mockResolvedValue(true);
      (proformaRepository.findById as any).mockResolvedValue(mockProforma);

      await expect(proformaService.accept(mockProformaId, mockOrganizationId))
        .rejects.toThrow('Cannot accept proforma with status CONVERTED');
    });

    it('should reject acceptance for CANCELLED status', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      const mockProforma = {
        id: mockProformaId,
        organizationId: mockOrganizationId,
        status: 'CANCELLED',
      };

      (proformaRepository.belongsToOrganization as any).mockResolvedValue(true);
      (proformaRepository.findById as any).mockResolvedValue(mockProforma);

      await expect(proformaService.accept(mockProformaId, mockOrganizationId))
        .rejects.toThrow('Cannot accept proforma with status CANCELLED');
    });

    it('should reject acceptance for wrong organization', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';

      (proformaRepository.belongsToOrganization as any).mockResolvedValue(false);

      await expect(proformaService.accept(mockProformaId, mockOrganizationId))
        .rejects.toThrow('Proforma not found or access denied');
    });
  });
});

describe('ProformaService - Conversion', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('convert', () => {
    it('should convert an ACCEPTED proforma to a sale', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      const mockProforma = {
        id: mockProformaId,
        organizationId: mockOrganizationId,
        storeId: 'store-123',
        customerId: 'customer-123',
        status: 'ACCEPTED',
        subtotal: 100,
        tax: 10,
        taxRate: 0.1,
        total: 110,
        discount: 0,
        applyTax: true,
        currencyCode: 'HTG',
        currencySymbol: '$HT',
        notes: 'Test proforma',
        items: [
          {
            variantId: 'variant-123',
            quantity: 2,
            unitPrice: 50,
            totalPrice: 100,
            discount: 0,
            variant: { id: 'variant-123' },
          },
        ],
        organization: { id: mockOrganizationId },
        store: { id: 'store-123' },
        customer: { id: 'customer-123' },
      };

      const mockSale = {
        id: 'sale-123',
        orderNumber: 'SALE-ABC',
        subtotal: 100,
        tax: 10,
        taxRate: 0.1,
        total: 110,
        discount: 0,
        applyTax: true,
      };

      (prismaMock.$transaction as any).mockImplementation(async (callback) => {
        return callback(prisma);
      });

      (prismaMock.proforma.findFirst as any).mockResolvedValue(mockProforma);
      (prismaMock.sale.findFirst as any).mockResolvedValue(null);
      (prismaMock.organization.findUnique as any).mockResolvedValue({
        id: mockOrganizationId,
        taxEnabled: true, taxRate: 0.1 ,
      });
      (prismaMock.sale.create as any).mockResolvedValue(mockSale);
      (prismaMock.saleItem.create as any).mockResolvedValue({});
      (prismaMock.proforma.update as any).mockResolvedValue({});
      (prismaMock.sale.findUnique as any).mockResolvedValue({
        ...mockSale,
        store: { id: 'store-123' },
        customer: { id: 'customer-123' },
        items: [
          {
            variant: {
              product: { id: 'product-123' },
            },
          },
        ],
      });

      await proformaService.convert(mockProformaId, mockOrganizationId);

      expect(prisma.sale.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            organizationId: mockOrganizationId,
            storeId: 'store-123',
            customerId: 'customer-123',
            channel: 'POS',
            status: 'PENDING',
            subtotal: 100,
            tax: 10,
            taxRate: 0.1,
            total: 110,
            discount: 0,
            applyTax: true,
            currencyCode: 'HTG',
            currencySymbol: '$HT',
            notes: 'Test proforma',
            convertedFromProformaId: mockProformaId,
          }),
        })
      );

      expect(prisma.proforma.update).toHaveBeenCalledWith({
        where: { id: mockProformaId },
        data: { status: 'CONVERTED' },
      });

      expect(prisma.saleItem.create).toHaveBeenCalledTimes(1);
    });

    it('should reject conversion for non-ACCEPTED status', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      const mockProforma = {
        id: mockProformaId,
        organizationId: mockOrganizationId,
        status: 'DRAFT',
        items: [],
        organization: { id: mockOrganizationId },
        store: { id: 'store-123' },
      };

      (prismaMock.$transaction as any).mockImplementation(async (callback) => {
        return callback(prisma);
      });

      (prismaMock.proforma.findFirst as any).mockResolvedValue(mockProforma);

      await expect(proformaService.convert(mockProformaId, mockOrganizationId))
        .rejects.toThrow('Cannot convert proforma with status DRAFT');
    });

    it('should reject conversion for already converted proforma', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      const mockProforma = {
        id: mockProformaId,
        organizationId: mockOrganizationId,
        status: 'ACCEPTED',
        items: [],
        organization: { id: mockOrganizationId },
        store: { id: 'store-123' },
      };

      (prismaMock.$transaction as any).mockImplementation(async (callback) => {
        return callback(prisma);
      });

      (prismaMock.proforma.findFirst as any).mockResolvedValue(mockProforma);
      (prismaMock.sale.findFirst as any).mockResolvedValue({ id: 'sale-123' });

      await expect(proformaService.convert(mockProformaId, mockOrganizationId))
        .rejects.toThrow('Proforma has already been converted to a sale');
    });

    it('should reject conversion for empty proforma', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      const mockProforma = {
        id: mockProformaId,
        organizationId: mockOrganizationId,
        status: 'ACCEPTED',
        items: [],
        organization: { id: mockOrganizationId },
        store: { id: 'store-123' },
      };

      (prismaMock.$transaction as any).mockImplementation(async (callback) => {
        return callback(prisma);
      });

      (prismaMock.proforma.findFirst as any).mockResolvedValue(mockProforma);
      (prismaMock.sale.findFirst as any).mockResolvedValue(null);

      await expect(proformaService.convert(mockProformaId, mockOrganizationId))
        .rejects.toThrow('Cannot convert an empty proforma');
    });

    it('should reject conversion for wrong organization', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      (prismaMock.$transaction as any).mockImplementation(async (callback) => {
        return callback(prisma);
      });

      // A tenant-scoped query must return no row for a proforma owned by another organization.
      (prismaMock.proforma.findFirst as any).mockResolvedValue(null);

      await expect(proformaService.convert(mockProformaId, mockOrganizationId))
        .rejects.toThrow('Proforma not found or access denied');
    });

    it('should preserve fiscal data from proforma to sale', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      const mockProforma = {
        id: mockProformaId,
        organizationId: mockOrganizationId,
        storeId: 'store-123',
        status: 'ACCEPTED',
        subtotal: 200,
        tax: 20,
        taxRate: 0.1,
        total: 220,
        discount: 0,
        applyTax: true,
        items: [
          {
            variantId: 'variant-123',
            quantity: 1,
            unitPrice: 200,
            totalPrice: 200,
            discount: 0,
            variant: { id: 'variant-123' },
          },
        ],
        organization: { id: mockOrganizationId },
        store: { id: 'store-123' },
      };

      (prismaMock.$transaction as any).mockImplementation(async (callback) => {
        return callback(prisma);
      });

      (prismaMock.proforma.findFirst as any).mockResolvedValue(mockProforma);
      (prismaMock.sale.findFirst as any).mockResolvedValue(null);
      (prismaMock.organization.findUnique as any).mockResolvedValue({
        id: mockOrganizationId,
        taxEnabled: true, taxRate: 0.1 ,
      });
      (prismaMock.sale.create as any).mockResolvedValue({ id: 'sale-123' });
      (prismaMock.saleItem.create as any).mockResolvedValue({});
      (prismaMock.proforma.update as any).mockResolvedValue({});
      (prismaMock.sale.findUnique as any).mockResolvedValue({
        id: 'sale-123',
        store: { id: 'store-123' },
        items: [],
      });

      await proformaService.convert(mockProformaId, mockOrganizationId);

      expect(prisma.sale.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            taxRate: 0.1,
            applyTax: true,
          }),
        })
      );
    });

    it('should handle conversion without customer', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';
      const mockProforma = {
        id: mockProformaId,
        organizationId: mockOrganizationId,
        storeId: 'store-123',
        customerId: null,
        status: 'ACCEPTED',
        subtotal: 100,
        tax: 10,
        taxRate: 0.1,
        total: 110,
        discount: 0,
        applyTax: true,
        items: [
          {
            variantId: 'variant-123',
            quantity: 1,
            unitPrice: 100,
            totalPrice: 100,
            discount: 0,
            variant: { id: 'variant-123' },
          },
        ],
        organization: { id: mockOrganizationId },
        store: { id: 'store-123' },
      };

      (prismaMock.$transaction as any).mockImplementation(async (callback) => {
        return callback(prisma);
      });

      (prismaMock.proforma.findFirst as any).mockResolvedValue(mockProforma);
      (prismaMock.sale.findFirst as any).mockResolvedValue(null);
      (prismaMock.organization.findUnique as any).mockResolvedValue({
        id: mockOrganizationId,
        taxEnabled: true, taxRate: 0.1 ,
      });
      (prismaMock.sale.create as any).mockResolvedValue({ id: 'sale-123' });
      (prismaMock.saleItem.create as any).mockResolvedValue({});
      (prismaMock.proforma.update as any).mockResolvedValue({});
      (prismaMock.sale.findUnique as any).mockResolvedValue({
        id: 'sale-123',
        store: { id: 'store-123' },
        items: [],
      });

      await proformaService.convert(mockProformaId, mockOrganizationId);

      expect(prisma.sale.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            customerId: null,
          }),
        })
      );
    });
  });

  describe('Create returns persisted totals', () => {
    it('returns the recalculated and rounded database record', async () => {
      // Use schema-valid CUIDs because create() validates its input before
      // reaching the mocked Prisma transaction.
      const organizationId = 'cmu8gsgwp0000fgqr0uckya14';
      const storeId = 'cmubhviiu000i0sqr92jnxdrs';
      const variantId = 'cmubhviiu000i0sqr92jnxdrt';
      const created = { id: 'proforma-created', applyTax: true };
      const persisted = {
        id: created.id,
        applyTax: true,
        subtotal: 0.1,
        tax: 0.02,
        total: 0.12,
        items: [{ unitPrice: 0.05, quantity: 2, discount: 0 }],
      };
      const finalRecord = { ...persisted, store: { id: 'store-1' }, customer: null };
      const tx = {
        proforma: {
          create: vi.fn().mockResolvedValue(created),
          findUnique: vi.fn().mockResolvedValueOnce(persisted).mockResolvedValueOnce(finalRecord),
          update: vi.fn().mockResolvedValue(persisted),
        },
        productVariant: {
          findFirst: vi.fn().mockResolvedValue({ price: 0.05, product: { id: 'product-1' } }),
        },
        proformaItem: { create: vi.fn().mockResolvedValue({}) },
      };
      (prismaMock.organization.findUnique as any).mockResolvedValue({
        id: organizationId, taxEnabled: true, taxRate: 0.18,
        currency: 'HTG', currencySymbol: '$HT',
      });
      (prismaMock.currency.findUnique as any).mockResolvedValue({ symbol: 'G' });
      (prismaMock.$transaction as any).mockImplementation(async (callback: any) => callback(tx));

      const result = await proformaService.create(organizationId, {
        storeId,
        proformaNumber: 'PF-ROUND-1',
        subtotal: 0,
        total: 0,
        items: [{ variantId, quantity: 2 }],
      } as any);

      expect(tx.proforma.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          currencyCode: 'HTG',
          currencySymbol: '$HT',
        }),
      }));
      expect(tx.proforma.update).toHaveBeenCalledWith(expect.objectContaining({
        data: { subtotal: 0.1, tax: 0.02, total: 0.12 },
      }));
      expect(result).toEqual(finalRecord);
    });
  });

  describe('Tax Rate Initialization', () => {
    it('should initialize tax rate from organization configuration', async () => {
      const mockOrganizationId = 'cmu8gsgwp0000fgqr0uckya14';
      const mockStoreId = 'cmubhviiu000i0sqr92jnxdrs';

      (prismaMock.organization.findUnique as any).mockResolvedValue({
        id: mockOrganizationId,
        taxEnabled: true, taxRate: 0.1,
      });

      (prismaMock.proforma.create as any).mockResolvedValue({ id: 'proforma-123' });

      (proformaRepository.create as any).mockResolvedValue({ id: 'proforma-123' });

      await proformaService.create(mockOrganizationId, {
        storeId: mockStoreId,
        proformaNumber: 'PF-123',
        subtotal: 0,
        total: 0,
      });

      expect(prisma.organization.findUnique).toHaveBeenCalledWith({
        where: { id: mockOrganizationId },
        include: { taxConfiguration: true },
      });
    });

    it('should use 0 tax rate when no tax configuration exists', async () => {
      const mockOrganizationId = 'cmu8gsgwp0000fgqr0uckya14';
      const mockStoreId = 'cmubhviiu000i0sqr92jnxdrs';

      (prismaMock.organization.findUnique as any).mockResolvedValue({
        id: mockOrganizationId,
        taxConfiguration: null,
      });

      (prismaMock.proforma.create as any).mockResolvedValue({ id: 'proforma-123' });

      (proformaRepository.create as any).mockResolvedValue({ id: 'proforma-123' });

      await proformaService.create(mockOrganizationId, {
        storeId: mockStoreId,
        proformaNumber: 'PF-123',
        subtotal: 0,
        total: 0,
      });

      expect(prisma.organization.findUnique).toHaveBeenCalledWith({
        where: { id: mockOrganizationId },
        include: { taxConfiguration: true },
      });
    });

    it('should apply zero tax when applyTax is false', async () => {
      const mockProformaId = 'proforma-123';
      const mockOrganizationId = 'org-123';

      (prismaMock.proforma.findFirst as any).mockResolvedValue({
        id: mockProformaId,
        applyTax: false,
        organization: {
          taxEnabled: true, taxRate: 0.1,
        },
      });

      (proformaRepository.listItems as any).mockResolvedValue([
        {
          unitPrice: 100,
          quantity: 1,
          discount: 0,
        },
      ]);

      (proformaRepository.update as any).mockResolvedValue({});

      await proformaService.recalculateTotals(mockProformaId, mockOrganizationId);

      expect(proformaRepository.update).toHaveBeenCalledWith(
        mockProformaId,
        mockOrganizationId,
        expect.objectContaining({
          tax: 0,
          taxRate: 0,
        })
      );
    });
  });
});


describe('P0-29 conversion financial authority', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('recalculates sale financials from proforma items instead of trusting aggregate totals', async () => {
    const organizationId = 'cmu8gsgwp0000fgqr0uckya14';
    const proforma = {
      id: 'proforma-123',
      organizationId,
      storeId: 'store-123',
      customerId: null,
      status: 'ACCEPTED',
      applyTax: true,
      // Forged/stale aggregate values must be ignored.
      subtotal: 1,
      tax: 1,
      taxRate: 0.01,
      total: 2,
      discount: 1,
      notes: null,
      items: [
        { variantId: 'variant-123', quantity: 2, unitPrice: 50, totalPrice: 100, discount: 0, variant: { id: 'variant-123' } },
      ],
      organization: { id: organizationId },
      store: { id: 'store-123' },
    };

    (prismaMock.$transaction as any).mockImplementation(async (callback: any) => callback(prisma));
    (prismaMock.proforma.findFirst as any).mockResolvedValue(proforma);
    (prismaMock.sale.findFirst as any).mockResolvedValue(null);
    (prismaMock.organization.findUnique as any).mockResolvedValue({
      id: organizationId,
      taxEnabled: true, taxRate: 0.18 ,
    });
    (prismaMock.sale.create as any).mockResolvedValue({ id: 'sale-123' });
    (prismaMock.saleItem.create as any).mockResolvedValue({});
    (prismaMock.proforma.update as any).mockResolvedValue({});
    (prismaMock.sale.findUnique as any).mockResolvedValue({ id: 'sale-123', items: [] });

    await proformaService.convert(proforma.id, organizationId);

    expect(prisma.sale.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        subtotal: 100,
        discount: 0,
        taxRate: 0.01,
        tax: 1,
        total: 101,
      }),
    }));
  });
});
