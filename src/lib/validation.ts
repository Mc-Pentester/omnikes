import { z } from 'zod';
import { MAX_MONEY_10_2, MAX_MONEY_12_2, hasAtMostTwoDecimalPlaces } from '@omnikes/lib/money';

// Organization validation
export const organizationSchema = z.object({
  name: z.string().min(1, 'Organization name is required'),
  slug: z.string().min(1).regex(/^[a-z0-9-]+$/, 'Slug must contain only lowercase letters, numbers, and hyphens'),
  country: z.string().min(2).max(2),
  currency: z.string().default('USD'),
  locale: z.string().default('en-US'),
  timezone: z.string().default('UTC'),
  cloudEnabled: z.boolean().default(false),
  onlineStoreEnabled: z.boolean().default(false),
  taxEnabled: z.boolean().default(false),
  taxRate: z.number().finite().min(0).max(100).default(0),
  creditDefaultDueDays: z.number().int().min(1).max(3650).default(30),
});


// Administration - organization management
export const adminOrganizationUpdateSchema = z.object({
  name: z.string().trim().min(1, 'Organization name is required').max(255).optional(),
  country: z.string().trim().length(2, 'Country must be an ISO 3166-1 alpha-2 code').transform((value) => value.toUpperCase()).optional(),
  currency: z.string().trim().min(3).max(12).regex(/^[A-Za-z0-9_-]+$/).transform((value) => value.toUpperCase()).optional(),
  currencySymbol: z.string().trim().min(1).max(12).optional(),
  locale: z.string().trim().min(2).max(20).optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  cloudEnabled: z.boolean().optional(),
  onlineStoreEnabled: z.boolean().optional(),
  taxEnabled: z.boolean().optional(),
  taxRate: z.number().finite().min(0).max(100).optional(),
  creditDefaultDueDays: z.number().int().min(1).max(3650).optional(),
});

export type AdminOrganizationUpdateInput = z.infer<typeof adminOrganizationUpdateSchema>;

export const OMNIKES_SUBSCRIPTION_PLANS = ['OMNIKES_149', 'OMNIKES_249', 'OMNIKES_299'] as const;
export const adminSubscriptionPlanSchema = z.enum(OMNIKES_SUBSCRIPTION_PLANS);

export const adminSubscriptionUpdateSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('ACTIVATE'),
    plan: adminSubscriptionPlanSchema,
    billingInterval: z.enum(['MONTHLY', 'ANNUAL']).default('ANNUAL'),
    expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expiration date must be YYYY-MM-DD'),
  }),
  z.object({ action: z.literal('CHANGE_PLAN'), plan: adminSubscriptionPlanSchema, billingInterval: z.enum(['MONTHLY', 'ANNUAL']).default('ANNUAL') }),
  z.object({ action: z.literal('CANCEL') }),
  z.object({
    action: z.literal('GRANT_FREE'),
    reason: z.string().trim().min(5, 'A justification of at least 5 characters is required').max(500),
    expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expiration date must be YYYY-MM-DD').nullable().optional(),
  }),
  z.object({ action: z.literal('REVOKE_FREE') }),
]);

export type AdminSubscriptionUpdateInput = z.infer<typeof adminSubscriptionUpdateSchema>;

// Store validation
export const storeSchema = z.object({
  organizationId: z.string().cuid(),
  name: z.string().min(1, 'Store name is required'),
  code: z.string().min(1, 'Store code is required'),
  address: z.string().optional(),
  city: z.string().optional(),
  country: z.string().optional(),
  phone: z.string().optional(),
  email: z.string().email().optional(),
  isActive: z.boolean().default(true),
});

// User validation
export const userSchema = z.object({
  organizationId: z.string().cuid(),
  email: z.string().email('Invalid email address'),
  name: z.string().min(1, 'Name is required'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  isActive: z.boolean().default(true),
});


// Administration - user management
export const adminUserCreateSchema = z.object({
  email: z.string().email('Invalid email address'),
  name: z.string().min(1, 'Name is required').max(255),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  // roleId is retained temporarily for older clients; new clients use roleIds.
  roleId: z.string().min(1).optional(),
  roleIds: z.array(z.string().min(1)).min(1, 'At least one role is required').optional(),
  storeId: z.string().cuid().optional(),
}).superRefine((data, ctx) => {
  if (!data.roleIds?.length && !data.roleId) {
    ctx.addIssue({ code: 'custom', path: ['roleIds'], message: 'At least one role is required' });
  }
  if (data.roleIds && new Set(data.roleIds).size !== data.roleIds.length) {
    ctx.addIssue({ code: 'custom', path: ['roleIds'], message: 'Duplicate role assignments are not allowed' });
  }
});

export const adminUserUpdateSchema = z.object({
  email: z.string().email('Invalid email address').optional(),
  name: z.string().min(1, 'Name is required').max(255).optional(),
  password: z.string().min(8, 'Password must be at least 8 characters').optional(),
  isActive: z.boolean().optional(),
  roleId: z.string().min(1).optional(),
  roleIds: z.array(z.string().min(1)).min(1, 'At least one role is required').optional(),
  storeId: z.string().cuid().optional(),
}).superRefine((data, ctx) => {
  if (data.roleIds && new Set(data.roleIds).size !== data.roleIds.length) {
    ctx.addIssue({ code: 'custom', path: ['roleIds'], message: 'Duplicate role assignments are not allowed' });
  }
});

// Role validation
export const roleSchema = z.object({
  name: z.string().min(1, 'Role name is required'),
  description: z.string().optional(),
  isGlobal: z.boolean().default(false),
  storeId: z.string().cuid().optional(),
});

// Administration - role management
export const adminRoleCreateSchema = z.object({
  name: z.string().trim().min(1, 'Role name is required').max(100),
  description: z.string().trim().max(500).optional(),
  isGlobal: z.boolean().default(false),
  storeId: z.string().cuid().optional(),
  permissionIds: z.array(z.string().cuid()).default([]),
}).superRefine((data, ctx) => {
  if (data.isGlobal && data.storeId) {
    ctx.addIssue({ code: 'custom', path: ['storeId'], message: 'A global role cannot be scoped to a store' });
  }
  if (!data.isGlobal && !data.storeId) {
    ctx.addIssue({ code: 'custom', path: ['storeId'], message: 'A store-scoped role requires a store' });
  }
});

export const adminRoleUpdateSchema = z.object({
  name: z.string().trim().min(1, 'Role name is required').max(100).optional(),
  description: z.string().trim().max(500).optional(),
  isGlobal: z.boolean().optional(),
  storeId: z.string().cuid().nullable().optional(),
  permissionIds: z.array(z.string().cuid()).optional(),
}).superRefine((data, ctx) => {
  if (data.isGlobal === true && data.storeId) {
    ctx.addIssue({ code: 'custom', path: ['storeId'], message: 'A global role cannot be scoped to a store' });
  }
  if (data.isGlobal === false && data.storeId === null) {
    ctx.addIssue({ code: 'custom', path: ['storeId'], message: 'A store-scoped role requires a store' });
  }
});

export type AdminRoleCreateInput = z.infer<typeof adminRoleCreateSchema>;
export type AdminRoleUpdateInput = z.infer<typeof adminRoleUpdateSchema>;

// Permission validation
export const permissionSchema = z.object({
  code: z.string().min(1, 'Permission code is required'),
  description: z.string().optional(),
  module: z.string().min(1, 'Module is required'),
});

// Product validation
export const productSchema = z.object({
  organizationId: z.string().cuid(),
  name: z.string().min(1, 'Product name is required').max(255, 'Product name must be less than 255 characters'),
  description: z.string().max(2000).optional(),
  category: z.string().max(100).optional(),
  isActive: z.boolean().default(true),
});

export const productUpdateSchema = productSchema.partial().omit({ organizationId: true }).extend({
  barcode: z.string().trim().max(50).optional().or(z.literal('')),
  price: z.number().finite().nonnegative('Price must be non-negative').max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces, 'Price must have at most 2 decimal places').optional(),
  cost: z.number().finite().nonnegative('Cost must be non-negative').max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces, 'Cost must have at most 2 decimal places').optional(),
  casePrice: z.number().finite().nonnegative().max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces).nullable().optional(),
  dozenPrice: z.number().finite().nonnegative().max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces).nullable().optional(),
  pack3Price: z.number().finite().nonnegative().max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces).nullable().optional(),
  unitPrice: z.number().finite().nonnegative().max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces).optional(),
  unitsPerCase: z.number().int().positive().max(1000000).optional(),
  variantId: z.string().cuid().optional(),
}).refine((data) => (
  data.price === undefined && data.cost === undefined && data.barcode === undefined &&
  data.casePrice === undefined && data.dozenPrice === undefined && data.pack3Price === undefined &&
  data.unitPrice === undefined && data.unitsPerCase === undefined
) || Boolean(data.variantId), {
  message: 'A variant is required when updating variant prices, packaging or barcode',
  path: ['variantId'],
});

// ProductVariant validation
export const PRODUCT_SALE_UNITS = ['UNIT', 'G', 'KG', 'LB', 'OZ'] as const;
export const productSaleUnitSchema = z.enum(PRODUCT_SALE_UNITS);

export const productVariantSchema = z.object({
  productId: z.string().cuid(),
  sku: z.string().min(1, 'SKU is required').max(100, 'SKU must be less than 100 characters'),
  barcode: z.string().trim().max(50).optional().or(z.literal('')),
  price: z.number().finite().nonnegative('Price must be non-negative').max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces, 'Price must have at most 2 decimal places'),
  cost: z.number().finite().nonnegative('Cost must be non-negative').max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces, 'Cost must have at most 2 decimal places').optional(),
  casePrice: z.number().finite().nonnegative().max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces).optional(),
  dozenPrice: z.number().finite().nonnegative().max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces).optional(),
  pack3Price: z.number().finite().nonnegative().max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces).optional(),
  unitPrice: z.number().finite().nonnegative().max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces).optional(),
  unitsPerCase: z.number().int().positive().max(1000000).optional(),
  saleUnit: productSaleUnitSchema.default('UNIT'),
  attributes: z.any().optional(),
  isActive: z.boolean().default(true),
});

export const productVariantUpdateSchema = productVariantSchema.partial().omit({ productId: true });

// Inventory validation
export const inventorySchema = z.object({
  storeId: z.string().cuid(),
  variantId: z.string().cuid(),
  quantity: z.int().min(0, 'Quantity must be non-negative').default(0),
  reservedQuantity: z.int().min(0, 'Reserved quantity must be non-negative').default(0),
});

export const inventoryUpdateSchema = inventorySchema.partial().omit({ storeId: true, variantId: true });

export const inventoryAdjustmentSchema = z.object({
  newQuantity: z.int().min(0).max(1000000000, 'Quantity is too large'),
  reason: z.string().trim().min(1, 'Adjustment reason is required').max(200),
  notes: z.string().trim().max(500).optional(),
  referenceId: z.string().trim().max(100).optional(),
});

export const inventoryReceiptSchema = z.object({
  quantity: z.int().positive('Received quantity must be positive').max(1000000000, 'Quantity is too large'),
  // Every manual receipt must carry a stable request reference so retries cannot add stock twice.
  referenceId: z.string().trim().min(1, 'Receipt reference is required').max(100),
  notes: z.string().trim().max(500).optional(),
});

export const inventoryTransferSchema = z.object({
  targetInventoryId: z.string().cuid(),
  quantity: z.int().positive('Transfer quantity must be positive').max(1000000000, 'Quantity is too large'),
  referenceId: z.string().trim().max(100).optional(),
  notes: z.string().trim().max(500).optional(),
});

// InventoryMovement validation
const inventoryMovementBaseSchema = z.object({
  inventoryId: z.string().cuid(),
  type: z.enum(['SALE', 'PURCHASE', 'ADJUSTMENT', 'TRANSFER_IN', 'TRANSFER_OUT', 'RETURN'], {
    message: 'Invalid movement type',
  }),
  quantity: z.int().refine((val) => val !== 0, 'Quantity cannot be zero'),
  referenceId: z.string().optional(),
  referenceType: z.string().optional(),
  notes: z.string().max(500).optional(),
});

export const inventoryMovementSchema = inventoryMovementBaseSchema.superRefine(({ type, quantity }, ctx) => {
  // Directional movements always carry a positive magnitude.
  // ADJUSTMENT is the only movement that may be signed because its
  // quantity represents the exact stock delta.
  if (type !== 'ADJUSTMENT' && quantity < 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['quantity'],
      message: `Quantity must be positive for ${type} movements`,
    });
  }
});

export const inventoryMovementUpdateSchema = inventoryMovementBaseSchema.partial().omit({ inventoryId: true });

// Sale validation
export const saleSchema = z.object({
  organizationId: z.string().cuid(),
  storeId: z.string().cuid(),
  orderNumber: z.string().min(1, 'Order number is required'),
  customerId: z.string().cuid().nullable().optional(),
  channel: z.string().default('POS'),
  status: z.string().default('PENDING'),
  subtotal: z.number().finite().nonnegative('Subtotal must be non-negative').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Subtotal must have at most 2 decimal places'),
  tax: z.number().finite().nonnegative('Tax must be non-negative').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Tax must have at most 2 decimal places').default(0),
  total: z.number().finite().nonnegative('Total must be non-negative').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Total must have at most 2 decimal places'),
  discount: z.number().finite().nonnegative('Discount must be non-negative').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Discount must have at most 2 decimal places').default(0),
  applyTax: z.boolean().default(true),
  notes: z.string().max(1000).optional(),
});

export const saleUpdateSchema = saleSchema.partial().omit({ organizationId: true, orderNumber: true });

export const saleCustomerAssignSchema = z.object({
  customerId: z.string().cuid().nullable(),
}).strict();

// SaleItem validation
export const saleItemSchema = z.object({
  saleId: z.string().cuid().optional(),
  variantId: z.string().cuid(),
  quantity: z.int().positive('Quantity must be positive'),
  unitPrice: z.number().finite().nonnegative('Unit price must be non-negative').max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces, 'Unit price must have at most 2 decimal places').optional(),
  totalPrice: z.number().finite().nonnegative('Total price must be non-negative').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Total price must have at most 2 decimal places').optional(),
  discount: z.number().finite().nonnegative('Discount must be non-negative').max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces, 'Discount must have at most 2 decimal places').default(0),
});

export const saleItemUpdateSchema = saleItemSchema.partial().omit({ saleId: true, variantId: true });

// Payment validation
export const IDEMPOTENCY_KEY_MAX_LENGTH = 200;
export const idempotencyKeySchema = z.string().trim().min(1).max(IDEMPOTENCY_KEY_MAX_LENGTH);

export const cashSessionOpenSchema = z.object({
  storeId: z.string().cuid(),
  openingAmount: z.number().finite().nonnegative().max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Opening amount must have at most 2 decimal places'),
});

export const cashSessionCloseSchema = z.object({
  countedAmount: z.number().finite().nonnegative().max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Counted amount must have at most 2 decimal places'),
});

export const cashMovementSchema = z.object({
  type: z.enum(['CASH_IN', 'CASH_OUT']),
  amount: z.number().finite().positive().max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Amount must have at most 2 decimal places'),
  note: z.string().trim().max(500).optional(),
});

const paymentBaseSchema = z.object({
  saleId: z.string().cuid().optional(),
  method: z.enum(['CASH', 'CARD', 'MOBILE_MONEY', 'BANK_TRANSFER', 'CHECK'], { message: 'Invalid payment method' }),
  amount: z.number().finite().positive('Amount must be positive').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Amount must have at most 2 decimal places'),
  cashReceived: z.number().finite().nonnegative().max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Cash received must have at most 2 decimal places').optional(),
  reference: z.string().max(200).optional(),
  status: z.literal('COMPLETED').default('COMPLETED'),
});

const validateCashTender = (
  data: { method?: 'CASH' | 'CARD' | 'MOBILE_MONEY' | 'BANK_TRANSFER' | 'CHECK'; amount?: number; cashReceived?: number },
  ctx: z.RefinementCtx,
) => {
  if (data.method === 'CASH' && data.cashReceived !== undefined && data.amount !== undefined && data.cashReceived < data.amount) {
    ctx.addIssue({ code: 'custom', path: ['cashReceived'], message: 'Cash received must cover the payment amount' });
  }
  if (data.method !== undefined && data.method !== 'CASH' && data.cashReceived !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['cashReceived'], message: 'Cash received is only valid for cash payments' });
  }
};

export const paymentSchema = paymentBaseSchema.superRefine(validateCashTender);

// Build the update shape from the unrefined object schema (Zod 4 does not
// allow .partial() on a schema that already has object-level refinements).
// Reapply the cross-field rules to the fields that are present in an update.
export const paymentUpdateSchema = paymentBaseSchema.partial().omit({ saleId: true }).superRefine(validateCashTender);

// Explicit customer credit authorization
export const saleCreditSchema = z.object({
  customerId: z.string().cuid(),
  amount: z.number().finite().positive('Credit amount must be positive').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Credit amount must have at most 2 decimal places'),
  note: z.string().max(1000).optional(),
  dueAt: z.coerce.date().optional(),
});

export const creditPaymentSchema = z.object({
  amount: z.number().finite().positive().max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces),
  method: z.enum(['CASH', 'CARD', 'MOBILE_MONEY', 'BANK_TRANSFER', 'CHECK']),
  reference: z.string().trim().max(150).optional(),
}).strict();

export const creditPinSetupSchema = z.object({
  currentPassword: z.string().min(1),
  pin: z.string().regex(/^\d{4,8}$/, 'PIN must contain 4 to 8 digits'),
}).strict();

export type SaleCreditInput = z.infer<typeof saleCreditSchema>;

// Return validation
export const returnItemSchema = z.object({
  saleItemId: z.string().cuid(),
  quantity: z.int().positive('Quantity must be positive'),
});

export const returnSchema = z.object({
  saleId: z.string().cuid(),
  items: z.array(returnItemSchema).min(1, 'At least one item must be returned'),
  reason: z.string().max(1000).optional(),
}).superRefine((data, ctx) => {
  const seenSaleItemIds = new Set<string>();
  data.items.forEach((item, index) => {
    if (seenSaleItemIds.has(item.saleItemId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['items', index, 'saleItemId'],
        message: 'A sale item may appear only once in a return',
      });
    }
    seenSaleItemIds.add(item.saleItemId);
  });
});

export type ReturnInput = z.infer<typeof returnSchema>;
export type ReturnItemInput = z.infer<typeof returnItemSchema>;

// Refund validation
export const refundSchema = z.object({
  returnId: z.string().cuid('Return ID is required'),
  paymentId: z.string().cuid(),
  amount: z.number().finite().positive('Amount must be positive').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Amount must have at most 2 decimal places'),
  reference: z.string().max(200).optional(),
});

export type RefundInput = z.infer<typeof refundSchema>;

export const creditRefundSchema = z.object({
  returnId: z.string().cuid('Return ID is required'),
  paymentId: z.string().cuid('Credit payment ID is required'),
  amount: z.number().finite().positive('Amount must be positive').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Amount must have at most 2 decimal places'),
  reference: z.string().trim().max(200).optional(),
});
export type CreditRefundInput = z.infer<typeof creditRefundSchema>;

// Proforma validation
export const proformaSchema = z.object({
  organizationId: z.string().cuid(),
  storeId: z.string().cuid(),
  proformaNumber: z.string().optional(),
  customerId: z.string().cuid().optional().transform(val => val === '' ? undefined : val),
  status: z.string().default('DRAFT'),
  subtotal: z.number().finite().nonnegative('Subtotal must be non-negative').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Subtotal must have at most 2 decimal places').default(0),
  tax: z.number().finite().nonnegative('Tax must be non-negative').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Tax must have at most 2 decimal places').default(0),
  taxRate: z.number().finite().nonnegative('Tax rate must be non-negative').default(0),
  total: z.number().finite().nonnegative('Total must be non-negative').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Total must have at most 2 decimal places').default(0),
  discount: z.number().finite().nonnegative('Discount must be non-negative').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Discount must have at most 2 decimal places').default(0),
  applyTax: z.boolean().default(true),
  validUntil: z.coerce.date().optional(),
  notes: z.string().max(1000).optional(),
  items: z.array(z.object({
    variantId: z.string().cuid(),
    quantity: z.int().positive('Quantity must be positive'),
    packaging: z.enum(['UNIT', 'PACK3', 'DOZEN', 'CASE']).default('UNIT'),
    unitPrice: z.number().finite().nonnegative('Unit price must be non-negative').max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces, 'Unit price must have at most 2 decimal places').optional(),
  })).max(100, 'A proforma cannot contain more than 100 items').optional(),
});

export const proformaUpdateSchema = proformaSchema.partial().omit({ organizationId: true, proformaNumber: true, status: true });

// ProformaItem validation
export const proformaItemSchema = z.object({
  proformaId: z.string().cuid(),
  variantId: z.string().cuid(),
  quantity: z.int().positive('Quantity must be positive'),
  packaging: z.enum(['UNIT', 'PACK3', 'DOZEN', 'CASE']).default('UNIT'),
  unitPrice: z.number().finite().nonnegative('Unit price must be non-negative').max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces, 'Unit price must have at most 2 decimal places'),
  totalPrice: z.number().finite().nonnegative('Total price must be non-negative').max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Total price must have at most 2 decimal places'),
  discount: z.number().finite().nonnegative('Discount must be non-negative').max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces, 'Discount must have at most 2 decimal places').default(0),
});

export const proformaItemUpdateSchema = proformaItemSchema.partial().omit({ proformaId: true, variantId: true });

// Customer validation
export const CUSTOMER_MAX_PAGE_SIZE = 100;

export const customerListQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  skip: z.coerce.number().int().min(0).max(1000000).default(0),
  take: z.coerce.number().int().min(1).max(CUSTOMER_MAX_PAGE_SIZE).default(50),
});

export const customerCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().email().max(320).optional().or(z.literal('')),
  phone: z.string().trim().max(50).optional().or(z.literal('')),
  address: z.string().trim().max(500).optional().or(z.literal('')),
  city: z.string().trim().max(120).optional().or(z.literal('')),
  country: z.string().trim().length(2).toUpperCase().optional().or(z.literal('')),
  isActive: z.boolean().optional(),
  creditLimit: z.number().finite().nonnegative().max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Credit limit must have at most two decimal places').nullable().optional(),
}).strict();

export const customerUpdateSchema = customerCreateSchema.partial().strict();

export const supplierCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  code: z.string().trim().max(50).optional().or(z.literal('')),
  email: z.string().trim().email().max(320).optional().or(z.literal('')),
  phone: z.string().trim().max(50).optional().or(z.literal('')),
  address: z.string().trim().max(500).optional().or(z.literal('')),
  city: z.string().trim().max(120).optional().or(z.literal('')),
  country: z.string().trim().length(2).toUpperCase().optional().or(z.literal('')),
  notes: z.string().trim().max(1000).optional().or(z.literal('')),
  isActive: z.boolean().optional(),
}).strict();

export const supplierUpdateSchema = supplierCreateSchema.partial().strict();

export const supplierListQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  includeInactive: z.coerce.boolean().default(false),
  skip: z.coerce.number().int().min(0).default(0),
  take: z.coerce.number().int().min(1).max(100).default(50),
}).strict();




export const purchaseItemInputSchema = z.object({
  variantId: z.string().cuid(),
  orderedQuantity: z.int().positive().max(1000000000),
  unitCost: z.number().finite().nonnegative().max(MAX_MONEY_10_2).refine(hasAtMostTwoDecimalPlaces, 'Unit cost must have at most 2 decimal places'),
}).strict();

export const purchaseCreateSchema = z.object({
  storeId: z.string().cuid(),
  supplierId: z.string().cuid(),
  reference: z.string().trim().min(1).max(100),
  tax: z.number().finite().nonnegative().max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Tax must have at most 2 decimal places').default(0),
  discount: z.number().finite().nonnegative().max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Discount must have at most 2 decimal places').default(0),
  notes: z.string().trim().max(1000).optional(),
  items: z.array(purchaseItemInputSchema).min(1).max(500),
}).strict();

export const purchaseListQuerySchema = z.object({
  storeId: z.string().cuid().optional(),
  supplierId: z.string().cuid().optional(),
  status: z.enum(['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED']).optional(),
  search: z.string().trim().max(100).optional(),
  skip: z.coerce.number().int().min(0).default(0),
  take: z.coerce.number().int().min(1).max(100).default(50),
}).strict();

export const purchaseReceiveSchema = z.object({
  items: z.array(z.object({
    purchaseItemId: z.string().cuid(),
    quantity: z.int().positive().max(1000000000),
  }).strict()).min(1).max(500),
}).strict();


export const supplierPaymentCreateSchema = z.object({
  storeId: z.string().cuid(),
  supplierId: z.string().cuid(),
  purchaseId: z.string().cuid().optional(),
  cashSessionId: z.string().cuid().optional(),
  amount: z.number().finite().positive().max(MAX_MONEY_12_2).refine(hasAtMostTwoDecimalPlaces, 'Payment amount must have at most 2 decimal places'),
  method: z.enum(['CASH', 'BANK', 'MONCASH', 'NATCASH', 'OTHER']),
  reference: z.string().trim().max(150).optional(),
  note: z.string().trim().max(1000).optional(),
  paidAt: z.coerce.date().optional(),
}).strict();

export const supplierPaymentListQuerySchema = z.object({
  supplierId: z.string().cuid().optional(),
  purchaseId: z.string().cuid().optional(),
  storeId: z.string().cuid().optional(),
  skip: z.coerce.number().int().min(0).default(0),
  take: z.coerce.number().int().min(1).max(100).default(50),
}).strict();

// Sales Report validation
// Report queries are deliberately bounded to prevent unbounded historical extraction.
export const SALES_REPORT_MAX_RANGE_DAYS = 366;
export const SALES_REPORT_MAX_PRODUCT_ROWS = 100;

const salesReportDateRangeRefinement = (data: { startDate?: Date; endDate?: Date }) => {
  if (data.startDate && data.endDate) {
    const rangeMs = data.endDate.getTime() - data.startDate.getTime();
    return rangeMs >= 0 && rangeMs <= SALES_REPORT_MAX_RANGE_DAYS * 24 * 60 * 60 * 1000;
  }
  return true;
};

const salesReportDateRangeMessage = {
  message: `Report date range must be between 0 and ${SALES_REPORT_MAX_RANGE_DAYS} days`,
};

export const salesReportPeriodSchema = z.object({
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
  storeId: z.string().cuid().optional(),
  granularity: z.enum(['day', 'week', 'month']),
}).refine(
  (data) => salesReportDateRangeRefinement(data),
  salesReportDateRangeMessage,
);

export const salesReportProductSchema = z.object({
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
  storeId: z.string().cuid().optional(),
  limit: z.number().int().positive().max(SALES_REPORT_MAX_PRODUCT_ROWS).default(50),
}).refine(
  (data) => salesReportDateRangeRefinement(data),
  salesReportDateRangeMessage,
);

export const salesReportStoreSchema = z.object({
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
}).refine(
  (data) => salesReportDateRangeRefinement(data),
  salesReportDateRangeMessage,
);

export const salesReportSummarySchema = z.object({
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
  storeId: z.string().cuid().optional(),
}).refine(
  (data) => salesReportDateRangeRefinement(data),
  salesReportDateRangeMessage,
);

export const salesReportPaymentMethodSchema = salesReportSummarySchema;

// Registration validation
export const registrationSchema = z.object({
  organizationName: z.string().trim().max(255, 'Organization name must be less than 255 characters').optional(),
  name: z.string().trim().min(1, 'Name is required').max(255, 'Name must be less than 255 characters'),
  email: z.string().email('Invalid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  confirmPassword: z.string().min(8, 'Password confirmation is required'),
  country: z.string().trim().length(2).default('HT').transform((value) => value.toUpperCase()),
  currency: z.string().trim().min(3).max(12).regex(/^[A-Za-z0-9_-]+$/).default('HTG').transform((value) => value.toUpperCase()),
  currencySymbol: z.string().trim().min(1).max(12).optional(),
  locale: z.string().trim().min(2).max(20).default('fr-HT'),
  timezone: z.string().trim().min(1).max(100).default('America/Port-au-Prince'),
  taxEnabled: z.boolean().default(false),
  taxRate: z.number().finite().min(0).max(100).default(0),
}).refine((data) => data.password === data.confirmPassword, {
  message: 'Passwords do not match',
  path: ['confirmPassword'],
});

export type OrganizationInput = z.infer<typeof organizationSchema>;
export type StoreInput = z.infer<typeof storeSchema>;
export type UserInput = z.infer<typeof userSchema>;
export type RoleInput = z.infer<typeof roleSchema>;
export type AdminUserCreateInput = z.infer<typeof adminUserCreateSchema>;
export type AdminUserUpdateInput = z.infer<typeof adminUserUpdateSchema>;
export type PermissionInput = z.infer<typeof permissionSchema>;
export type ProductInput = z.infer<typeof productSchema>;
export type ProductUpdateInput = z.infer<typeof productUpdateSchema>;
export type ProductVariantInput = z.infer<typeof productVariantSchema>;
export type ProductVariantUpdateInput = z.infer<typeof productVariantUpdateSchema>;
export type InventoryInput = z.infer<typeof inventorySchema>;
export type InventoryUpdateInput = z.infer<typeof inventoryUpdateSchema>;
export type InventoryMovementInput = z.infer<typeof inventoryMovementSchema>;
export type InventoryMovementUpdateInput = z.infer<typeof inventoryMovementUpdateSchema>;
export type SaleInput = z.infer<typeof saleSchema>;
export type SaleUpdateInput = z.infer<typeof saleUpdateSchema>;
export type SaleItemInput = z.infer<typeof saleItemSchema>;
export type SaleItemUpdateInput = z.infer<typeof saleItemUpdateSchema>;
export type PaymentInput = z.infer<typeof paymentSchema>;
export type PaymentUpdateInput = z.infer<typeof paymentUpdateSchema>;
export type ProformaInput = z.infer<typeof proformaSchema>;
export type ProformaUpdateInput = z.infer<typeof proformaUpdateSchema>;
export type ProformaItemInput = z.infer<typeof proformaItemSchema>;
export type ProformaItemUpdateInput = z.infer<typeof proformaItemUpdateSchema>;
export type RegistrationInput = z.infer<typeof registrationSchema>;
