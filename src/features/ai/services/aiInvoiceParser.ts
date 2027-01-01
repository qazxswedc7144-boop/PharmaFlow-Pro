import { ai, PHARMAFLOW_GEMINI_MODEL } from '@features/ai/services/gemini';
import { ParsedInvoiceSchema } from '@/shared/validation/ai.schema';

export interface ParsedInvoiceItem {
  name: string;
  quantity: number;
  price: number;
  total?: number;
  expiryDate?: string;
  barcode?: string;
  discountPercent?: number;
  bonusQty?: number;
  batchNumber?: string;
  itemCode?: string;
  strength?: string;
  dosageForm?: string;
  agent?: string;
  unit?: string;
  notes?: string;
}

export interface ParsedInvoice {
  type: 'cash' | 'credit' | 'return';
  supplier: string;
  invoice_number: string;
  date?: string;
  currency?: string;
  notes: string;
  items: ParsedInvoiceItem[];
  status: 'Draft'; // 1. Any invoice processed/read via AI model must obligatorily be saved with "Draft" status.
  warning: string; // 4. Mandatory warning message stating it is awaiting human audit/review.
  discardedColumnsCount?: number;
}

let lastAICall = 0;

/**
 * 2. يمنع منعاً باتاً تمرير أو ترحيل الفاتورة مباشرة إلى الحسابات أو المخازن من خلال هذا الملف.
 * يقتصر دور هذا الملف حصراً على معالجة واستخراج البيانات (Pure Data Extractor) ولا يحتوي على أي ممر أو تحويل مباشر في المعاملات/المخازن.
 */

/**
 * 3. دالة تحقق (Validation Check) تمنع تغيير حالة الفاتورة من 'Draft' إلى 'Approved' أو 'Posted' 
 * إلا إذا كان المستخدم الحالي يمتلك صلاحية محاسبية أو إدارية معتمدة.
 * 
 * @param user كائن المستخدم الحالي ويشتمل على حقل role
 * @param targetStatus الحالة المستهدفة المراد التغيير إليها
 * @returns كائن يحتوي على نتيجة التحقق ورسالة الخطأ إن وجدت
 */
export function validateStatusTransition(
  user: { role: string } | null | undefined,
  targetStatus: string
): { success: boolean; error?: string } {
  if (!targetStatus) {
    return { success: true };
  }

  const normTarget = targetStatus.toUpperCase();

  // منع تغيير الحالة للفواتير من Draft إلى Approved أو Posted إلا بوجود صلاحية مناسبة
  if (normTarget === 'APPROVED' || normTarget === 'POSTED') {
    const role = user?.role;
    if (role !== 'Accountant' && role !== 'Admin') {
      return {
        success: false,
        error: "🚫 عذراً، لا تمتلك الصلاحيات المحاسبية أو الإدارية اللازمة لاعتماد أو ترحيل الفاتورة. يُسمح فقط للمحاسبين (Accountant) والمدراء (Admin) بإجراء هذا التحويل."
      };
    }
  }

  return { success: true };
}

/**
 * يقوم بتحليل وقراءة نص الفاتورة عبر نموذج الذكاء الاصطناعي مع فرض حالة "مسودة" إجبارياً وبانتظار التدقيق البشري.
 */
function normalizeNumericValue(value: unknown): unknown {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return value;
  let normalized = value.trim()
    .replace(/[٠-٩]/g, (digit) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(digit)))
    .replace(/[۰-۹]/g, (digit) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(digit)))
    .replace(/٫/g, '.')
    .replace(/٬/g, ',');
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(normalized)) normalized = normalized.replace(/,/g, '');
  else if (/^\d+,\d+$/.test(normalized)) normalized = normalized.replace(',', '.');
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : value;
}

function createAbortError(): Error {
  const error = new Error('تم إلغاء تحليل الفاتورة.');
  error.name = 'AbortError';
  return error;
}

export async function parseInvoice(text: string, options: { signal?: AbortSignal } = {}): Promise<ParsedInvoice> {
  if (options.signal?.aborted) throw createAbortError();
  const now = Date.now();

  // حماية من استدعاءات API المتكررة (Rate Limit Protection)
  if (now - lastAICall < 3000) {
    console.warn("⛔ تم منع استدعاء AI (Rate Limit Protection)");
    throw new Error("تجاوز عدد مرات الاستدعاء المسموح بها محلياً. يرجى الانتظار قليلاً.");
  }

  lastAICall = now;

  if (!text || text.trim().length < 10) {
    throw new Error("نص الفاتورة غير كافي للتحليل التلقائي.");
  }

  // الرسالة التحذيرية الموحدة الخاصة بالتدقيق البشري
  const humanReviewWarning = "⚠️ هذه الفاتورة تم توليدها تلقائياً بوسطة الذكاء الاصطناعي، وهي بانتظار المراجعة والتدقيق البشري واليدوي الفوري قبل الاعتماد.";

  try {
    const prompt = `أنت محرك استخراج بيانات فواتير صيدلانية. استخرج البيانات الموجودة فعلياً في المستند فقط، ولا تخمّن أو تختلق أي قيمة أو تاريخ.
اقرأ الترويسة كاملة والجدول كاملاً، ولا تتوقف بعد أول صفوف ظاهرة.
حقول الترويسة: supplier، invoice_number، date بصيغة YYYY-MM-DD إن كان مقروءاً، currency كما تظهر. احذف الحقول غير الموجودة ولا تستنتج تاريخاً.
حقول كل صف: itemCode (رقم الصنف/السطر فقط)، name (drugName النظيف فقط)، strength (التركيز/الحجم مثل 3 ملجم أو 500 ملجم أو 100 مل أو 5% أو 1 جم أو 250 mg)، dosageForm (الشكل الصيدلاني مثل أقراص/كبسول/شراب/فوار/أمبول/فيال/كريم/مرهم/قطرة/لبوس/بكت أو tab/cap)، agent (الوكيل/الموزع مثل الغزالي/سبافارما/الجبل/المنصوب/الفتح الاوربي/المصرية/شفاكو)، quantity، price (سعر الوحدة)، bonusQty، unit، expiryDate، total، barcode، discountPercent، batchNumber (رقم التشغيلة).
قواعد فصل الحقول الدوائية والرقمية إلزامية:
- ميّز بدقة بين سعر الوحدة (unitPrice ويُكتب في JSON داخل الحقل price)، والكمية (quantity)، وإجمالي السطر (total)، ورقم التشغيلة (batchNumber). لا تنقل قيمة من عمود إلى آخر ولا تخلط الأرقام أو الرموز أو الأكواد بين هذه الحقول.
- اقرأ عناوين الأعمدة ومحاذاة كل قيمة مع عمودها قبل استخراجها. لا تعتبر رقم التشغيلة سعراً أو كمية أو إجمالياً، ولا تعتبر الباركود أو رقم الصنف أو رقم الفاتورة قيمة مالية.
- افصل المكونات الخمسة ولا تخلطها: itemCode ليس quantity أو strength أو price؛ name يحتوي drugName وحده بعد حذف ضجيج OCR اللاتيني العشوائي مثل [ESE وII و* وEY LV؛ strength وdosageForm وagent حقول مستقلة ولا تدمجها داخل name.
- agent حقل موزع/وكيل مستقل ويحدد نهاية السطر الدوائي؛ لا تلحقه باسم الدواء ولا تدمج سطرين متجاورين حتى لو التفّ النص بصرياً.
- افصل أيضاً price وquantity وbonusQty وbatchNumber وtotal وbarcode. لا تستنتج الكمية من السعر أو رقم التشغيلة؛ إذا لم تكن الكمية مقروءة فأعد quantity: 0 كي يظهر الصف للمراجعة ولا تضع 1 افتراضياً.
- name هو اسم الدواء أو المستلزم الطبي وحده؛ لا تضف داخله اسم المورد أو الشركة أو الوكيل أو العنوان أو الترويسة أو الهواتف أو الملاحظات أو الإجماليات أو الضرائب أو الخصومات العامة أو أي نص غير دوائي.
- لا تُدرج الترويسة أو اسم المورد أو العناوين أو أرقام الهواتف أو الملاحظات أو عبارات التذييل أو المجاميع أو أي نص غير دوائي كصف صنف. تجاهل الصفوف التي لا تمثل دواءً أو مستلزماً طبياً فعلياً.
- لا تحذف أي صنف دوائي حقيقي، ولا تدمج صنفين في اسم واحد، ولا تضع معلومات الأعمدة الأخرى داخل name. إذا تعذر تحديد اسم دوائي حقيقي لصف ما، فلا تنشئ له صنفاً بالتخمين.
استخرج كل الأصناف الدوائية الحقيقية دون اختصار. لا تحوّل إجمالي الفاتورة إلى إجمالي صنف، ولا تستنتج سعراً أو كمية أو رقم تشغيلة غير مقروء. أعد JSON صالحاً فقط. type يجب أن يكون cash أو credit أو return.
{
  "type": "cash",
  "supplier": "",
  "invoice_number": "",
  "notes": "",
  "items": [{
    "name": "",
    "quantity": 0,
    "price": 0,
    "bonusQty": 0,
    "unit": "",
    "expiryDate": "",
    "total": 0
  }]
}
المستند:
${text}
`;

    const response = await ai.models.generateContent({
      model: PHARMAFLOW_GEMINI_MODEL,
      contents: prompt,
      signal: options.signal,
      throwOnError: true
    });
    if (options.signal?.aborted) throw createAbortError();

    let jsonStr = response.text;
    if (!jsonStr) {
      throw new Error('لم يتم استلام أي بيانات أو استجابة من نموذج الذكاء الاصطناعي.');
    }
    
    // تنظيف المخرجات من كتل الماركداون البرمجية إن وجدت
    jsonStr = jsonStr.trim();
    if (jsonStr.includes('{')) {
      const startIndex = jsonStr.indexOf('{');
      const endIndex = jsonStr.lastIndexOf('}');
      if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
        jsonStr = jsonStr.substring(startIndex, endIndex + 1);
      }
    }

    const parsedObject: unknown = JSON.parse(jsonStr);
    if (!parsedObject || typeof parsedObject !== 'object' || Array.isArray(parsedObject)) throw new Error('استجابة Gemini ليست كائن فاتورة صالحاً.');
    const rawObject = parsedObject as Record<string, unknown>;
    if (!Array.isArray(rawObject.items)) throw new Error('استجابة Gemini لا تحتوي جدول أصناف صالحاً.');
    const normalizedItems = rawObject.items.map((rawItem) => {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return rawItem;
      const item = rawItem as Record<string, unknown>;
      return {
        ...item,
        quantity: normalizeNumericValue(item.quantity),
        price: normalizeNumericValue(item.price),
        total: normalizeNumericValue(item.total),
        discountPercent: normalizeNumericValue(item.discountPercent),
        bonusQty: normalizeNumericValue(item.bonusQty),
        expiryDate: item.expiryDate ?? undefined,
        barcode: item.barcode ?? undefined,
        batchNumber: item.batchNumber ?? undefined,
        itemCode: item.itemCode ?? undefined,
        strength: item.strength ?? undefined,
        dosageForm: item.dosageForm ?? undefined,
        agent: item.agent ?? undefined,
        unit: item.unit ?? undefined,
        notes: item.notes ?? undefined
      };
    });
    const validation = ParsedInvoiceSchema.safeParse({
      ...rawObject,
      supplier: rawObject.supplier ?? undefined,
      invoice_number: rawObject.invoice_number ?? undefined,
      date: rawObject.date ?? undefined,
      currency: rawObject.currency ?? undefined,
      notes: rawObject.notes ?? undefined,
      items: normalizedItems
    });
    if (!validation.success) {
      throw new Error(`فشل التحقق من بيانات الفاتورة المستخرجة: ${validation.error.issues.map((issue) => issue.message).join('؛ ')}`);
    }
    const validatedData = validation.data;
    const items: ParsedInvoiceItem[] = validatedData.items.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      price: item.price,
      total: item.total,
      expiryDate: item.expiryDate || undefined,
      barcode: item.barcode || undefined,
      discountPercent: item.discountPercent,
      bonusQty: item.bonusQty,
      batchNumber: item.batchNumber || undefined,
      itemCode: item.itemCode || undefined,
      strength: item.strength || undefined,
      dosageForm: item.dosageForm || undefined,
      agent: item.agent || undefined,
      unit: item.unit || undefined,
      notes: item.notes || undefined
    }));
    if (items.length === 0) throw new Error('لم يتم استخراج أي صنف صالح من الفاتورة.');
    return {
      type: validatedData.type,
      supplier: validatedData.supplier === 'غير معروف' ? '' : (validatedData.supplier || ''),
      invoice_number: validatedData.invoice_number === '---' ? '' : (validatedData.invoice_number || ''),
      date: validatedData.date || undefined,
      currency: validatedData.currency || undefined,
      notes: validatedData.notes
        ? `[استيراد ذكي: تم تصفية الأعمدة الزائدة والاحتفاظ بالبيانات المطلوبة فقط] ${validatedData.notes}`
        : '[استيراد ذكي: تم تصفية الأعمدة الزائدة والاحتفاظ بالبيانات المطلوبة فقط]',
      items,
      status: 'Draft',
      warning: humanReviewWarning
    };

  } catch (error) {
    if (options.signal?.aborted) throw createAbortError();
    console.error('AI Parse Error:', error instanceof Error ? error.message : 'Unknown parsing error');
    throw error instanceof Error ? error : new Error('فشل تحليل بيانات الفاتورة بواسطة Gemini.');
  }
}

