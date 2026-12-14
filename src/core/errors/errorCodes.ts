export type ErrorSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export enum ErrorCode {
  ERR_VALIDATION_FAILED = 'ERR_VALIDATION_FAILED',
  ERR_TRANSACTION_FAILED = 'ERR_TRANSACTION_FAILED',
  ERR_INSUFFICIENT_STOCK = 'ERR_INSUFFICIENT_STOCK',
  ERR_PERIOD_LOCKED = 'ERR_PERIOD_LOCKED',
  ACCOUNTING_PERIOD_NOT_CONFIGURED = 'ACCOUNTING_PERIOD_NOT_CONFIGURED',
  ACCOUNTING_PERIOD_AMBIGUOUS = 'ACCOUNTING_PERIOD_AMBIGUOUS',
  ACCOUNTING_PERIOD_DATE_INVALID = 'ACCOUNTING_PERIOD_DATE_INVALID',
  ERR_ACCOUNTING_UNBALANCED = 'ERR_ACCOUNTING_UNBALANCED',
  ERR_DUPLICATE_DOCUMENT = 'ERR_DUPLICATE_DOCUMENT',
  ERR_PERMISSION_DENIED = 'ERR_PERMISSION_DENIED',
  ERR_AUTH_REQUIRED = 'ERR_AUTH_REQUIRED',
  ERR_NETWORK = 'ERR_NETWORK',
  ERR_DATABASE = 'ERR_DATABASE',
  ERR_UNKNOWN = 'ERR_UNKNOWN',
}

export const DEFAULT_ARABIC_MESSAGES: Record<ErrorCode, string> = {
  [ErrorCode.ERR_VALIDATION_FAILED]: 'بيانات غير صالحة، يرجى التحقق من المدخلات.',
  [ErrorCode.ERR_TRANSACTION_FAILED]: 'تعذر حفظ المعاملة، تم التراجع عن العملية بالكامل.',
  [ErrorCode.ERR_INSUFFICIENT_STOCK]: 'الكمية المطلوبة غير متوفرة في المخزون.',
  [ErrorCode.ERR_PERIOD_LOCKED]: 'الفترة المحاسبية مغلقة ولا يمكن التعديل أو الترحيل فيها.',
  [ErrorCode.ACCOUNTING_PERIOD_NOT_CONFIGURED]: 'لا توجد فترة محاسبية مهيأة لهذا التاريخ.',
  [ErrorCode.ACCOUNTING_PERIOD_AMBIGUOUS]: 'يوجد تداخل بين أكثر من فترة محاسبية لهذا التاريخ.',
  [ErrorCode.ACCOUNTING_PERIOD_DATE_INVALID]: 'تاريخ الفترة المحاسبية غير صالح.',
  [ErrorCode.ERR_ACCOUNTING_UNBALANCED]: 'القيد المحاسبي غير متوازن (إجمالي المدين لا يساوي الدائن).',
  [ErrorCode.ERR_DUPLICATE_DOCUMENT]: 'المستند مكرر أو المعرف موجود من قبل.',
  [ErrorCode.ERR_PERMISSION_DENIED]: 'ليس لديك الصلاحية الكافية لتنفيذ هذه العملية.',
  [ErrorCode.ERR_AUTH_REQUIRED]: 'يتطلب إجراء هذه العملية تسجيل الدخول أولاً.',
  [ErrorCode.ERR_NETWORK]: 'فشل الاتصال بالشبكة، يرجى التحقق من الاتصال بالإنترنت.',
  [ErrorCode.ERR_DATABASE]: 'حدث خطأ في قاعدة البيانات أثناء معالجة الطلب.',
  [ErrorCode.ERR_UNKNOWN]: 'حدث خطأ غير متوقع، يرجى المحاولة مرة أخرى.',
};

/** Explicit user-safe Arabic messages for known business and authorization error codes. */
export const BUSINESS_ERROR_ARABIC_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  PRICE_OVERRIDE_FORBIDDEN: 'ليس لديك صلاحية تعديل سعر البيع يدوياً.',
  DISCOUNT_LIMIT_EXCEEDED: 'تجاوز الخصم الحد المسموح به وفق سياسة المؤسسة.',
  DISCOUNT_ONLY_ALLOWED_ON_SALE: 'يُسمح بتطبيق الخصم على فواتير المبيعات فقط.',
  SALES_POLICY_UNAVAILABLE: 'تعذر تحميل سياسة المبيعات للمؤسسة.',
  SALES_POLICY_UNAVAILABLE_OFFLINE: 'سياسة المبيعات غير متاحة أثناء العمل دون اتصال.',
  SALES_POLICY_FETCH_FAILED: 'فشل جلب سياسة المبيعات.',
  SALES_POLICY_RESPONSE_INVALID: 'استجابة سياسة المبيعات غير صالحة.',
  INVALID_SALES_POLICY: 'إعدادات سياسة المبيعات غير صالحة.',
  SALES_PRICE_POLICY_MISMATCH: 'سعر البيع لا يتوافق مع سياسة التسعير المعتمدة.',
  LOCAL_PRODUCT_PRICE_UNAVAILABLE: 'لا يتوفر سعر محلي معتمد لهذا الصنف.',
  LOCAL_PRODUCT_REFERENCE_UNAVAILABLE: 'تعذر التحقق من مرجع الصنف المحلي.',
  INVALID_SALE_LINE_PRICE: 'سعر صنف فاتورة المبيعات غير صالح.',
  INVALID_SERVER_PRODUCT_PRICE: 'سعر المنتج المعتمد على الخادم غير صالح.',
  INVALID_SALE_QUANTITY: 'كمية البيع غير صالحة.',
  SALE_ITEMS_REQUIRED: 'يجب إضافة صنف واحد على الأقل إلى فاتورة المبيعات.',
  AUTHORIZATION_DENIED: 'ليس لديك الصلاحية الكافية لتنفيذ هذه العملية.',
  PERMISSION_DENIED: 'ليس لديك الصلاحية الكافية لتنفيذ هذه العملية.',
  UNAUTHENTICATED: 'انتهت جلسة الدخول أو يلزم تسجيل الدخول أولاً.',
  BRANCH_INACTIVE_OR_FORBIDDEN: 'الفرع غير نشط أو ليس لديك صلاحية الوصول إليه.',
  BRANCH_MEMBERSHIP_REQUIRED: 'يلزم وجود عضوية فعالة في الفرع لتنفيذ هذه العملية.',
  PAYMENT_REQUIRED: 'يلزم تفعيل الاشتراك أو تسوية حالة الدفع لمتابعة العملية.',
  INSUFFICIENT_STOCK: 'الكمية المطلوبة غير متوفرة في المخزون.',
  ERR_INSUFFICIENT_STOCK: 'الكمية المطلوبة غير متوفرة في المخزون.',
  EXPIRED_BATCH_REJECTED: 'لا يمكن صرف تشغيلة منتهية الصلاحية.',
  BATCH_NOT_FOUND: 'التشغيلة المطلوبة غير موجودة أو لم تعد متاحة.',
  PRODUCT_NOT_FOUND: 'الصنف المطلوب غير موجود.',
  PRODUCT_NOT_FOUND_OR_INACTIVE: 'الصنف غير موجود أو غير نشط.',
  CUSTOMER_NOT_FOUND: 'العميل المطلوب غير موجود.',
  SUPPLIER_NOT_FOUND: 'المورد المطلوب غير موجود.',
  DUPLICATE_INVOICE_ID: 'معرّف الفاتورة مستخدم من قبل.',
  DUPLICATE_INVOICE_NUMBER: 'رقم الفاتورة مستخدم من قبل.',
  INVOICE_EXISTS: 'الفاتورة موجودة مسبقاً.',
  INVALID_PURCHASE_COST: 'تكلفة شراء الصنف غير صالحة.',
  SALES_RETURN_EXCEEDS_ORIGINAL_FIFO_QUANTITY: 'كمية المرتجع تتجاوز الكمية المتبقية المسموح بإرجاعها من البيع الأصلي.',
  ORIGINAL_SALE_NOT_FOUND: 'فاتورة البيع الأصلية غير موجودة.',
  ORIGINAL_SALE_NOT_ELIGIBLE: 'فاتورة البيع الأصلية غير مؤهلة لتنفيذ هذا المرتجع.',
  FIFO_RETURN_COST_UNAVAILABLE: 'تعذر تحديد تكلفة FIFO الأصلية للمرتجع.',
  IDEMPOTENCY_CONFLICT: 'تعارض في هوية العملية؛ يرجى تحديث البيانات قبل إعادة المحاولة.',
  IDEMPOTENCY_PAYLOAD_MISMATCH: 'تم استخدام معرّف العملية نفسه مع بيانات مختلفة.',
  ACCOUNTING_PERIOD_LOCKED: 'الفترة المحاسبية مغلقة ولا يمكن التعديل أو الترحيل فيها.',
  ACCOUNTING_PERIOD_NOT_CONFIGURED: 'لا توجد فترة محاسبية مهيأة لهذا التاريخ.',
  ACCOUNTING_PERIOD_AMBIGUOUS: 'يوجد تداخل بين أكثر من فترة محاسبية لهذا التاريخ.',
  ACCOUNTING_PERIOD_DATE_INVALID: 'تاريخ الفترة المحاسبية غير صالح.',
  INVOICE_VALIDATION_FAILED: 'بيانات الفاتورة غير مكتملة أو غير متطابقة، يرجى مراجعة الأصناف والإجمالي.',
});

const BUSINESS_ERROR_CODES = Object.keys(BUSINESS_ERROR_ARABIC_MESSAGES)
  .sort((left, right) => right.length - left.length);

export function resolveBusinessErrorCode(message: string): string | null {
  if (message.includes('غير مصرح لك بـ')) return 'PERMISSION_DENIED';
  const normalized = message.toUpperCase();
  return BUSINESS_ERROR_CODES.find(code =>
    new RegExp('(^|[^A-Z0-9_])' + code + '([^A-Z0-9_]|$)', 'i').test(normalized)
  ) || null;
}

export function resolveBusinessErrorMessage(message: string): string | null {
  const code = resolveBusinessErrorCode(message);
  return code ? BUSINESS_ERROR_ARABIC_MESSAGES[code] ?? null : null;
}
