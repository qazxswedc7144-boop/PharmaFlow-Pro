export const formatInventoryMovementTypeLabel = (type: string | null | undefined): string => {
  switch (type) {
    case 'SALE':
      return 'مبيعات';
    case 'PURCHASE':
      return 'مشتريات';
    case 'ADJUSTMENT':
      return 'تسوية';
    case 'TRANSFER':
      return 'تحويل';
    case 'RETURN':
      return 'مرتجع';
    default:
      return type ?? '';
  }
};
