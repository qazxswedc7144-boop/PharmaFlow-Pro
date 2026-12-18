export const formatInventoryMovementTypeLabel = (type: string | null | undefined): string => {
  switch (type) {
    case 'SALE':
      return 'مبيعات';
    case 'PURCHASE':
      return 'مشتريات';
    case 'ADJUSTMENT':
      return 'تسوية';
    case 'TRANSFER':
    case 'TRANSFER_IN':
    case 'TRANSFER_OUT':
      return 'تحويل';
    case 'RETURN':
      return 'مرتجع';
    case 'PURCHASE_RETURN':
      return 'مرتجع مشتريات';
    case 'SALE_RETURN':
      return 'مرتجع مبيعات';
    default:
      return type ?? '';
  }
};
