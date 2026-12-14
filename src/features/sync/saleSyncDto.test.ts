import { describe, expect, it } from 'vitest';
import { InvoiceSchema } from '@/shared/validation/invoice.schema';
import { toSaleSyncDTO } from './saleSyncDto';

const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';

describe('toSaleSyncDTO', () => {
  it('maps SalesWorkflowResult into the strict flat server invoice contract', () => {
    const result = {
      refId: 'local-sale-001',
      sale: {
        id: 'local-sale-001',
        invoiceNumber: 'INV-1001',
        type: 'SALE',
        partnerId: CUSTOMER_ID,
        partnerType: 'CUSTOMER',
        totalAmount: 200,
        items: [
          {
            productId: PRODUCT_ID,
            quantity: 2,
            unitPrice: 100,
            note: 'test item',
          },
        ],
        paymentStatus: 'Cash',
        documentStatus: 'POSTED',
        tenantId: 'tenant-local-only',
        branchId: 'branch-local-only',
        transactionUuid: 'local-idempotency-only',
      },
    };

    const dto = toSaleSyncDTO(result);

    expect(dto).toEqual({
      invoiceNumber: 'INV-1001',
      type: 'SALE',
      partnerId: CUSTOMER_ID,
      partnerType: 'CUSTOMER',
      totalAmount: 200,
      status: 'DRAFT',
      paymentStatus: 'PAID',
      documentStatus: 'ACTIVE',
      items: [
        {
          productId: PRODUCT_ID,
          qty: 2,
          price: 100,
          note: 'test item',
        },
      ],
    });
    expect(InvoiceSchema.parse(dto)).toEqual(dto);
    expect(dto).not.toHaveProperty('tenantId');
    expect(dto).not.toHaveProperty('branchId');
    expect(dto).not.toHaveProperty('transactionUuid');
    expect(dto).not.toHaveProperty('sale');
    expect(dto).not.toHaveProperty('refId');
  });

  it('maps the canonical SalesInvoice fields returned by the local repository', () => {
    const dto = toSaleSyncDTO({
      refId: 'local-sale-canonical',
      sale: {
        id: 'local-sale-canonical',
        SaleID: 'INV-1005',
        customerId: CUSTOMER_ID,
        grandTotal: 125,
        financialStatus: 'Partially Paid',
        items: [{ productId: PRODUCT_ID, qty: 1, price: 125 }],
      },
    });

    expect(dto.invoiceNumber).toBe('INV-1005');
    expect(dto.partnerId).toBe(CUSTOMER_ID);
    expect(dto.totalAmount).toBe(125);
    expect(dto.paymentStatus).toBe('PARTIALLY_PAID');
    expect(InvoiceSchema.parse(dto)).toEqual(dto);
  });

  it('maps cash placeholder partners to null instead of sending a non-UUID local sentinel', () => {
    const dto = toSaleSyncDTO({
      refId: 'local-sale-002',
      sale: {
        invoiceNumber: 'INV-1002',
        totalAmount: 50,
        partnerId: 'CUST-GEN',
        partnerType: 'CUSTOMER',
        paymentStatus: 'Cash',
        items: [{ productId: PRODUCT_ID, qty: 1, price: 50 }],
      },
    });

    expect(dto.partnerId).toBeNull();
    expect(InvoiceSchema.parse(dto)).toEqual(dto);
  });

  it('does not silently coerce an invalid product identifier into an accepted DTO', () => {
    expect(() => toSaleSyncDTO({
      refId: 'local-sale-003',
      sale: {
        invoiceNumber: 'INV-1003',
        totalAmount: 50,
        items: [{ productId: 'PRODUCT-1', qty: 1, price: 50 }],
      },
    })).toThrow();
  });

  it('rejects return documents instead of syncing them as stock-depleting sales', () => {
    expect(() => toSaleSyncDTO({
      refId: 'local-return-001',
      sale: {
        invoiceNumber: 'RET-1001',
        type: 'RETURN_SALE',
        isReturn: true,
        totalAmount: 50,
        items: [{ productId: PRODUCT_ID, qty: 1, price: 50 }],
      },
    })).toThrow('SALE_SYNC_DTO_UNSUPPORTED_RETURN');
  });

  it('documents that the previous nested workflow envelope is not an InvoiceSchema payload', () => {
    const legacyEnvelope = {
      id: 'local-sale-004',
      refId: 'local-sale-004',
      sale: {
        invoiceNumber: 'INV-1004',
        type: 'SALE',
        totalAmount: 50,
        items: [{ productId: PRODUCT_ID, qty: 1, price: 50 }],
      },
      workflowId: 'workflow-004',
      operationType: 'POST',
    };

    expect(InvoiceSchema.safeParse(legacyEnvelope).success).toBe(false);
  });

  it('accepts UUID and explicitly supported historical partner identifiers, but rejects placeholders', () => {
    for (const partnerId of [
      CUSTOMER_ID,
      'CUS-1765700000000',
      'CUST-123456',
      'C-123456',
      'SUP-123456',
      'SUPP-123456',
      'S-123456',
    ]) {
      const dto = toSaleSyncDTO({
        sale: {
          invoiceNumber: 'LEGACY-PARTNER',
          partnerId,
          totalAmount: 10,
          items: [{ productId: PRODUCT_ID, qty: 1, price: 10 }],
        },
      });
      expect(dto.partnerId).toBe(partnerId);
    }

    for (const partnerId of ['manual-123', 'PARTNER-123', 'CUS-12']) {
      expect(() => toSaleSyncDTO({
        sale: {
          invoiceNumber: 'INVALID-PARTNER',
          partnerId,
          totalAmount: 10,
          items: [{ productId: PRODUCT_ID, qty: 1, price: 10 }],
        },
      })).toThrow();
    }

    for (const partnerId of ['', '   ']) {
      expect(InvoiceSchema.safeParse({
        invoiceNumber: 'INVALID-EMPTY-PARTNER',
        type: 'SALE',
        partnerId,
        totalAmount: 10,
        items: [{ productId: PRODUCT_ID, qty: 1, price: 10 }],
      }).success).toBe(false);
    }
  });

  it('accepts UUID and explicitly supported historical product identifiers, but rejects placeholders', () => {
    for (const productId of [PRODUCT_ID, 'PRD-123456', 'PROD-123456']) {
      const dto = toSaleSyncDTO({
        sale: {
          invoiceNumber: 'LEGACY-PRODUCT',
          totalAmount: 10,
          items: [{ productId, qty: 1, price: 10 }],
        },
      });
      expect(dto.items[0]!.productId).toBe(productId);
    }

    for (const productId of ['manual-123', '', '   ', 'PRODUCT-123', 'PRD-12']) {
      expect(() => toSaleSyncDTO({
        sale: {
          invoiceNumber: 'INVALID-PRODUCT',
          totalAmount: 10,
          items: [{ productId, qty: 1, price: 10 }],
        },
      })).toThrow();
    }
  });

  it('omits blank expiry dates and normalizes valid calendar dates without rollover', () => {
    for (const expiryDate of ['', '   ']) {
      const dto = toSaleSyncDTO({
        sale: {
          invoiceNumber: 'EMPTY-EXPIRY',
          totalAmount: 10,
          items: [{ productId: PRODUCT_ID, qty: 1, price: 10, expiryDate }],
        },
      });
      expect(dto.items[0]!).not.toHaveProperty('expiryDate');
    }

    for (const expiryDate of ['2027/12/05', '2027-12-05']) {
      const dto = toSaleSyncDTO({
        sale: {
          invoiceNumber: 'VALID-EXPIRY',
          totalAmount: 10,
          items: [{ productId: PRODUCT_ID, qty: 1, price: 10, expiryDate }],
        },
      });
      expect(dto.items[0]!.expiryDate).toBeInstanceOf(Date);
      expect(dto.items[0]!.expiryDate?.toISOString()).toBe('2027-12-05T00:00:00.000Z');
    }
  });

  it('rejects impossible calendar dates, malformed expiry text, and Invalid Date objects', () => {
    for (const expiryDate of ['2028-02-30', '2027-13-01', 'not-a-date']) {
      expect(() => toSaleSyncDTO({
        sale: {
          invoiceNumber: 'INVALID-EXPIRY',
          totalAmount: 10,
          items: [{ productId: PRODUCT_ID, qty: 1, price: 10, expiryDate }],
        },
      })).toThrow();
    }

    expect(() => toSaleSyncDTO({
      sale: {
        invoiceNumber: 'INVALID-DATE-OBJECT',
        totalAmount: 10,
        items: [{ productId: PRODUCT_ID, qty: 1, price: 10, expiryDate: new Date(Number.NaN) }],
      },
    })).toThrow();

    expect(InvoiceSchema.safeParse({
      invoiceNumber: 'EMPTY-EXPIRY-SCHEMA',
      type: 'SALE',
      totalAmount: 10,
      items: [{ productId: PRODUCT_ID, qty: 1, price: 10, expiryDate: '' }],
    }).success).toBe(false);
  });

  it('generates distinct RFC 4122 version 4 entity UUIDs', async () => {
    const uuidUtils = await import('@/utils/uuid');
    const generateEntityUuid = (uuidUtils as any).generateEntityUuid as (() => string) | undefined;
    expect(generateEntityUuid).toBeTypeOf('function');
    const first = generateEntityUuid!();
    const second = generateEntityUuid!();
    const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    expect(first).toMatch(uuidV4);
    expect(second).toMatch(uuidV4);
    expect(second).not.toBe(first);
  });

});
