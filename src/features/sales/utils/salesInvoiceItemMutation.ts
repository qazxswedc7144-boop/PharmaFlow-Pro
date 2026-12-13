import { normalizeToISODate } from '@/utils/expiryUtils';

type SalesItemRecord = Record<string, any>;

const getExpiryDate = (item: SalesItemRecord): string =>
  normalizeToISODate(item.expiryDate || item.ExpiryDate || item.expiry_date || item.expirationDate || '');

export const normalizeSalesInvoiceItemForEdit = <T extends object>(item: T): T & SalesItemRecord => {
  const source = item as SalesItemRecord;
  const productId = source.product_id || source.productId || '';
  const name = source.name || source.productName || source.Name || '';
  const qty = Number(source.qty ?? source.quantity ?? 0);
  const price = Number(source.price ?? source.unitPrice ?? 0);
  const note = source.note ?? source.notes ?? '';
  const category = source.category || source.categoryName || '';

  return {
    ...source,
    product_id: productId,
    productId,
    name,
    productName: name,
    qty,
    quantity: qty,
    price,
    unitPrice: price,
    expiryDate: getExpiryDate(source),
    note,
    notes: note,
    category,
    batchId: source.batchId ?? source.batch_id,
    batchNumber: source.batchNumber ?? source.batch_number,
  } as T & SalesItemRecord;
};

export const applySalesItemMutation = <T extends object>(
  prevItems: T[],
  incomingItem: object,
  invoiceNumber: string
): T[] => {
  const previous = prevItems as SalesItemRecord[];
  const incoming = incomingItem as SalesItemRecord;
  const id = incoming.id || `SALE-DET-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const suppliedProductId = incoming.product_id || incoming.productId;
  const productId = suppliedProductId || `manual-${id}`;
  const name = incoming.name ?? incoming.productName ?? incoming.Name ?? '';
  const qty = Number(incoming.qty ?? incoming.quantity ?? 1);
  const price = Number(incoming.price ?? incoming.unitPrice ?? 0);
  const note = incoming.note ?? incoming.notes ?? '';
  const expiryDate = getExpiryDate(incoming);
  const subtotal = qty * price;

  const newItem: SalesItemRecord = {
    ...incoming,
    id,
    product_id: productId,
    productId,
    name,
    productName: name,
    qty,
    quantity: qty,
    price,
    unitPrice: price,
    sum: subtotal,
    subtotal,
    note,
    notes: note,
    expiryDate,
    category: incoming.category ?? incoming.categoryName ?? '',
    parent_id: invoiceNumber,
    row_order: previous.length + 1,
  };

  const existingRowIndex = previous.findIndex((item) => item.id === newItem.id);
  if (existingRowIndex >= 0) {
    const existing = previous[existingRowIndex]!;
    const updated = [...previous];
    updated[existingRowIndex] = {
      ...existing,
      ...newItem,
      row_order: existing.row_order,
      batchId: existing.batchId,
      batchNumber: existing.batchNumber,
      expiryDate: expiryDate || getExpiryDate(existing),
    };
    return updated as T[];
  }

  const matchingIndex = previous.findIndex((item) => {
    if (item.price !== newItem.price) return false;
    const existingProductId = item.product_id || item.productId;
    const isSameRegisteredProduct = Boolean(
      existingProductId &&
      productId &&
      !String(existingProductId).startsWith('manual-') &&
      !String(productId).startsWith('manual-') &&
      existingProductId === productId
    );
    const isSameManualProduct =
      item.name === newItem.name &&
      (!existingProductId || String(existingProductId).startsWith('manual-')) &&
      (!productId || String(productId).startsWith('manual-'));
    return isSameRegisteredProduct || isSameManualProduct;
  });

  if (matchingIndex >= 0) {
    const existing = previous[matchingIndex]!;
    const totalQty = Number(existing.qty ?? existing.quantity ?? 0) + qty;
    const existingPrice = Number(existing.price ?? existing.unitPrice ?? price);
    const updated = [...previous];
    updated[matchingIndex] = {
      ...existing,
      qty: totalQty,
      quantity: totalQty,
      price: existingPrice,
      unitPrice: existingPrice,
      sum: totalQty * existingPrice,
      subtotal: totalQty * existingPrice,
      expiryDate: expiryDate || getExpiryDate(existing),
    };
    return updated as T[];
  }

  return [...previous, newItem] as T[];
};
