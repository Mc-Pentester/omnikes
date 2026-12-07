import { beforeEach, describe, expect, it, vi } from 'vitest';
import { proformaService } from '@omnikes/services/proforma.service';
import { prisma } from '@omnikes/lib/prisma';
import { proformaRepository } from '@omnikes/repositories/proforma.repository';

vi.mock('@omnikes/lib/prisma', () => ({
  prisma: {
    proformaItem: { findFirst: vi.fn() },
    proforma: { findFirst: vi.fn() },
  },
}));

vi.mock('@omnikes/repositories/proforma.repository', () => ({
  proformaRepository: {
    findById: vi.fn(),
    updateItem: vi.fn(),
    listItems: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock('@omnikes/repositories/product-variant.repository', () => ({
  productVariantRepository: { findByIdWithOrganizationCheck: vi.fn() },
}));

vi.mock('@omnikes/services/store.service', () => ({
  storeService: { validateStoreBelongsToOrganization: vi.fn() },
}));

const prismaMock = prisma as unknown as {
  proformaItem: { findFirst: ReturnType<typeof vi.fn> };
  proforma: { findFirst: ReturnType<typeof vi.fn> };
};
const repositoryMock = proformaRepository as unknown as {
  findById: ReturnType<typeof vi.fn>;
  updateItem: ReturnType<typeof vi.fn>;
  listItems: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
};

const organizationId = 'org-regression';
const proformaId = 'proforma-regression';
const itemId = 'item-regression';

function arrangeExistingItem(quantity = 2, unitPrice = 50) {
  let currentQuantity = quantity;
  let currentUnitPrice = unitPrice;
  const existingItem = {
    id: itemId,
    proformaId,
    quantity,
    unitPrice,
    totalPrice: unitPrice * quantity,
    discount: 0,
    packaging: 'UNIT',
    baseUnits: 1,
    variant: {
      id: 'variant-regression',
      sku: 'SKU-REGRESSION',
      saleUnit: 'UNIT',
      unitPrice: 50,
      price: 50,
      casePrice: null,
      dozenPrice: null,
      pack3Price: null,
      unitsPerCase: null,
    },
    proforma: { id: proformaId, organizationId, status: 'DRAFT' },
  };

  prismaMock.proformaItem.findFirst
    .mockResolvedValueOnce(existingItem)
    .mockImplementationOnce(async () => ({
      ...existingItem,
      quantity: currentQuantity,
      unitPrice: currentUnitPrice,
      totalPrice: currentUnitPrice * currentQuantity,
    }));
  repositoryMock.findById.mockResolvedValue({
    id: proformaId,
    organizationId,
    status: 'DRAFT',
  });
  repositoryMock.updateItem.mockImplementation(async (_id, _orgId, data) => {
    currentQuantity = data.quantity ?? currentQuantity;
    currentUnitPrice = data.unitPrice ?? currentUnitPrice;
  });
  repositoryMock.listItems.mockImplementation(async () => [{
    unitPrice: currentUnitPrice,
    quantity: currentQuantity,
    discount: 0,
  }]);
  prismaMock.proforma.findFirst.mockResolvedValue({
    id: proformaId,
    status: 'DRAFT',
    applyTax: false,
    organization: { taxEnabled: true, taxRate: 0.18 },
  });
}

describe('Proforma custom line price regression', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('persists a custom unit price and recalculates the line and proforma totals', async () => {
    arrangeExistingItem();

    const result = await proformaService.updateItem(itemId, proformaId, organizationId, {
      unitPrice: 75,
    });

    expect(repositoryMock.updateItem).toHaveBeenCalledWith(
      itemId,
      organizationId,
      expect.objectContaining({
        unitPrice: 75,
        totalPrice: 150,
      }),
    );
    expect(repositoryMock.update).toHaveBeenCalledWith(
      proformaId,
      organizationId,
      expect.objectContaining({
        subtotal: 150,
        tax: 0,
        total: 150,
      }),
    );
    expect(result).toEqual(expect.objectContaining({
      id: itemId,
      unitPrice: 75,
      totalPrice: 150,
    }));
  });

  it('keeps the previously customized unit price when only quantity changes', async () => {
    arrangeExistingItem(2, 75);

    await proformaService.updateItem(itemId, proformaId, organizationId, {
      quantity: 3,
    });

    expect(repositoryMock.updateItem).toHaveBeenCalledWith(
      itemId,
      organizationId,
      expect.objectContaining({
        unitPrice: 75,
        quantity: 3,
        totalPrice: 225,
      }),
    );
    expect(repositoryMock.update).toHaveBeenCalledWith(
      proformaId,
      organizationId,
      expect.objectContaining({
        subtotal: 225,
        tax: 0,
        total: 225,
      }),
    );
  });
});
