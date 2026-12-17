const MOVEMENT_TYPE_LABELS: Record<string, string> = {
  SALE: 'مبيعات',
  PURCHASE: 'مشتريات',
  ADJUSTMENT: 'تسوية',
  TRANSFER: 'تحويل',
  RETURN: 'مرتجع'
};

export const formatInventoryMovementTypeLabel = (type: string | null | undefined): string => {
  if (!type) return '';
  return MOVEMENT_TYPE_LABELS[type] ?? type;
};
