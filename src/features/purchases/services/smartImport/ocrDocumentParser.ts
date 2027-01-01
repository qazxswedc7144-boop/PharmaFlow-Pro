import { createWorker } from 'tesseract.js';
import { ExtractedImportRow } from './types';
import { parseDrugLine } from './drugLineParser';

export type OCRRow = Partial<ExtractedImportRow>;

export interface OCRResult {
  rows: OCRRow[];
  supplier?: string;
  invoiceNumber?: string;
  date?: string;
  rawText?: string;
}

// ---------------------------------------------------------------------------
// 1. Text & Digit Normalization
// ---------------------------------------------------------------------------

/**
 * Normalizes Eastern Arabic (٠-٩) and Persian (۰-۹) digits to standard ASCII (0-9).
 * Also converts Arabic decimal comma (٫) and separator (٬).
 */
export function normalizeArabicDigits(value: string): string {
  if (!value) return '';
  const arabicDigits = '٠١٢٣٤٥٦٧٨٩';
  const easternDigits = '۰۱۲۳۴۵۶۷۸۹';
  return value
    .replace(/[٠-٩]/g, char => String(arabicDigits.indexOf(char)))
    .replace(/[۰-۹]/g, char => String(easternDigits.indexOf(char)))
    .replace(/\u066B/g, '.') // Arabic decimal separator
    .replace(/\u066C/g, ',') // Arabic thousands separator
    .replace(/(\d)[،](?=\d)/g, '$1,'); // OCR Arabic comma between digits
}

/**
 * Cleans and normalizes Arabic text (removes harakat/tashkeel, tatweel, standardizes alef/taa/yaa).
 */
export function normalizeArabicText(value: string): string {
  if (!value) return '';
  return value
    .replace(/[\u064B-\u065F\u0670]/g, '') // Tashkeel / Harakat
    .replace(/\u0640/g, '') // Tatweel (Kashida)
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ة(?=[\s\p{P}]|$)/gu, 'ه')
    .replace(/ى(?=[\s\p{P}]|$)/gu, 'ي')
    .replace(/[\u200B-\u200D\uFEFF]/g, '') // Zero-width spaces
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Standardizes raw OCR output by handling line breaks and spaces.
 */
export function normalizeOCRText(text: string): string {
  if (!text) return '';
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Parses numeric strings into numbers safely. Handles thousands commas and decimal points.
 */
export function parseNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  let clean = normalizeArabicDigits(value).trim();

  // Strip currency markers
  clean = clean
    .replace(/(?:ج\.م|د\.أ|ر\.س|ريال|جنيه|دينار|درهم|EGP|SAR|USD|JOD|EUR|LE|\$|€|£)/gi, '')
    .trim();

  // Handle accounting brackets (120.00) => -120.00
  const isNegative = clean.startsWith('(') && clean.endsWith(')');
  clean = clean.replace(/[()]/g, '');

  // Handle number separators
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(clean)) {
    // European style 1.250,50
    clean = clean.replace(/\./g, '').replace(',', '.');
  } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(clean)) {
    // US style 1,250.50
    clean = clean.replace(/,/g, '');
  } else if (clean.includes(',') && !clean.includes('.')) {
    if (/,\d{1,2}$/.test(clean)) {
      clean = clean.replace(',', '.');
    } else {
      clean = clean.replace(/,/g, '');
    }
  }

  clean = clean.replace(/[^\d.-]/g, '');
  if (!clean || clean === '-' || clean === '.') return undefined;

  const parsed = Number(clean);
  if (!Number.isFinite(parsed)) return undefined;
  return isNegative ? -Math.abs(parsed) : parsed;
}

// ---------------------------------------------------------------------------
// 2. Metadata Extraction (Date, Invoice Number, Supplier)
// ---------------------------------------------------------------------------

/**
 * Extracts invoice date supporting standard formats (YYYY-MM-DD, DD/MM/YYYY, etc.)
 */
export function parseOCRDate(raw: string): string | undefined {
  const value = normalizeArabicDigits(raw).trim();
  const parts = value.split(/[-/.\\]/);
  if (parts.length < 2 || parts.length > 3) return undefined;
  let year: number, month: number, day: number;
  if (parts[0]?.length === 4) { year = Number(parts[0]); month = Number(parts[1]); day = parts[2] ? Number(parts[2]) : 1; }
  else if (parts[parts.length - 1]?.length === 4) {
    year = Number(parts[parts.length - 1]); const a = Number(parts[0]), b = Number(parts[1]);
    if (a > 12 && b <= 12) { day = a; month = b; }
    else if (b > 12 && a <= 12) { month = a; day = b; }
    else { day = parts.length === 3 ? a : 1; month = parts.length === 3 ? b : a; }
  } else if (parts[parts.length - 1]?.length === 2) {
    if (value.includes('.')) return undefined;
    year = 2000 + Number(parts[parts.length - 1]); month = Number(parts[0]); day = 1;
  }
  else return undefined;
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (year < 2020 || year > 2050 || month < 1 || month > 12 || day < 1 || day > maxDay) return undefined;
  return year + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0');
}

/** Extracts invoice date from invoice metadata in the header, never from item expiry rows. */
export function extractDate(text: string): string | undefined {
  const normalized = normalizeArabicDigits(text).replace(/\s*([/.-])\s*/g, '$1');
  const lines = normalized.split('\n').map(line => line.trim()).filter(Boolean);
  const headerEnd = lines.findIndex(looksLikeHeader);
  const headerLines = headerEnd >= 0 ? lines.slice(0, headerEnd) : lines;
  const label = /(?:تاريخ\s*الفاتورة|تاريخ\s*المستند|تاريخ\s*التحرير|التاريخ|invoice\s*date|inv\.?\s*date|date)/i;
  const datePattern = /(?:20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]20\d{2}|\d{1,2}[-/.]20\d{2})/;

  for (let i = 0; i < headerLines.length; i++) {
    const line = headerLines[i] ?? '';
    if (label.test(line)) {
      const sameLineDate = line.match(datePattern)?.[0];
      if (sameLineDate) {
        const parsed = parseOCRDate(sameLineDate);
        if (parsed) return parsed;
      }
      const adjacentDate = headerLines[i + 1]?.match(datePattern)?.[0];
      if (adjacentDate) {
        const parsed = parseOCRDate(adjacentDate);
        if (parsed) return parsed;
      }
    } else {
      const reversed = line.match(new RegExp('(' + datePattern.source + ')\\s*[:：#-]?\\s*(?:التاريخ|تاريخ\\s*الفاتورة|invoice\\s*date|date)', 'i'));
      if (reversed?.[1]) {
        const parsed = parseOCRDate(reversed[1]);
        if (parsed) return parsed;
      }
    }
  }

  // OCR may lose the date label. Restrict fallback candidates to the header above the table.
  const today = new Date();
  const latestAllowed = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 30);
  if (headerEnd >= 0) {
    for (const line of headerLines) {
      const matches = line.match(new RegExp(datePattern.source, 'g')) ?? [];
      for (const candidate of matches) {
        const parsed = parseOCRDate(candidate);
        if (!parsed) continue;
        const [year, month, day] = parsed.split('-').map(Number);
        if (year === undefined || month === undefined || day === undefined) continue;
        const candidateDate = new Date(year, month - 1, day);
        if (candidateDate <= latestAllowed) return parsed;
      }
    }
  }
  return undefined;
}

export function extractInvoiceNumber(text: string): string | undefined {
  const normalized = normalizeArabicDigits(text);
  const lines = normalized.split('\n').map(line => line.trim()).filter(Boolean);
  const headerEnd = lines.findIndex(looksLikeHeader);
  const headerLines = headerEnd >= 0 ? lines.slice(0, headerEnd) : lines;
  const invoiceLabel = /(?:رقم\s*الفاتورة|رقم\s*الفاتوره|فاتورة\s*رقم|فاتوره\s*رقم|الفاتورة\s*رقم|الفاتوره\s*رقم|رقم\s*السند|سند\s*رقم|رقم\s*القائمة|رقم\s*الاشعار|رقم\s*المرجع|رقم\s*الطلبية|invoice\s*(?:no|number|#)?|inv\s*(?:no|number|#)?|bill\s*(?:no|#)?)/i;
  const validNumber = (value: string): string | undefined => {
    const candidate = value.trim().replace(/^[#:\s]+|[#:\s]+$/g, '');
    if (/^7\d{8}$/.test(candidate) || /^04[-\s]?\d+/.test(candidate)) return undefined;
    if (/^\d{4,8}$/.test(candidate)) return candidate;
    // Preserve legitimate invoice references such as INV-2026-001 without
    // accepting date-shaped values or phone-like digit sequences.
    if (
      candidate.length >= 4 &&
      candidate.length <= 20 &&
      /[A-Za-z]/.test(candidate) &&
      /\d/.test(candidate) &&
      /^[A-Za-z0-9][A-Za-z0-9/_-]*$/.test(candidate) &&
      !/^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}$/.test(candidate)
    ) return candidate;
    return undefined;
  };

  for (let i = 0; i < headerLines.length; i++) {
    const line = headerLines[i] ?? '';
    if (/رقم\s*(?:العميل|القيد)/i.test(line) || !invoiceLabel.test(line)) continue;
    const beforeLabel = line.match(/([A-Za-z0-9][A-Za-z0-9/_-]{2,19})\s*(?:رقم\s*الفاتورة|رقم\s*الفاتوره|فاتورة\s*رقم|فاتوره\s*رقم|invoice\s*(?:no|number|#)?)/i)?.[1];
    const afterLabel = line.match(/(?:رقم\s*الفاتورة|رقم\s*الفاتوره|فاتورة\s*رقم|فاتوره\s*رقم|الفاتورة\s*رقم|الفاتوره\s*رقم|رقم\s*السند|سند\s*رقم|invoice\s*(?:no|number|#)?|inv\s*(?:no|number|#)?|bill\s*(?:no|#)?)\s*[:：#-]?\s*([A-Za-z0-9][A-Za-z0-9/_-]{2,19})/i)?.[1];
    const sameLine = validNumber(beforeLabel ?? afterLabel ?? '');
    if (sameLine) return sameLine;
    const adjacent = validNumber(headerLines[i + 1] ?? '') ?? validNumber(headerLines[i - 1] ?? '');
    if (adjacent) return adjacent;
  }
  return undefined;
}

export interface SupplierExtractionDetails {
  supplierName?: string;
  strategy?: 'EXPLICIT_LABEL' | 'HEADER_COMPANY' | 'PROXIMITY_META' | 'CATALOG_MATCH';
  confidence: number;
  reason: string;
  candidateLines?: string[];
}

/**
 * Extracts detailed supplier metadata from OCR text using 4 distinct strategies:
 * 1. Explicit supplier keywords/labels (المورد / موردية / supplier / vendor)
 * 2. Company name / brand in invoice header (top lines)
 * 3. Proximity to invoice number and date lines
 * 4. Catalog matching against known suppliers if provided
 */
export function extractSupplierDetails(
  text: string, 
  knownSuppliers?: (string | { name?: string; Supplier_Name?: string })[]
): SupplierExtractionDetails {
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean)
    .filter(line => !/^(?:السادة|الساده)(?=\s|[:：/\\-]|$)/i.test(line));

  if (lines.length === 0) {
    return {
      supplierName: undefined,
      confidence: 0,
      reason: 'نص المستند فارغ ولا يحتوي على بيانات مورد'
    };
  }

  const cleanValue = (val: string): string => {
    return val
      .replace(/^[-*•:#\s\/\\]+|[-*•:#\s\/\\]+$/g, '')
      .replace(/\s+0$/, '')
      .replace(/\s+/g, ' ')
      .replace(/[\s:;,.+]+$/, '')
      .trim();
  };

  const blacklistKeywords = [
    'فاتورة',
    'فاتوره',
    'ضريبية',
    'ضريبه',
    'مبيعات',
    'مشتريات',
    'عرض أسعار',
    'سند',
    'إشعار',
    'المملكة',
    'الجمهورية',
    'وزارة',
    'tax invoice',
    'sales invoice',
    'cash receipt',
    'تلفون',
    'هاتف',
    'فاكس',
    'ص.ب',
    'سجل تجاري',
    'رقم ضريبي',
    'الرقم الضريبي',
    'العنوان',
    'شارع',
    'صندوق بريد',
    'tel',
    'phone',
    'email',
    'vat',
    'c.r'
  ];

  // Helper to check if line is purely blacklisted
  const isBlacklisted = (lineStr: string): boolean => {
    const norm = normalizeArabicText(lineStr).toLowerCase();
    return blacklistKeywords.some(b => norm.includes(b));
  };

  // --- STRATEGY 1: Explicit Supplier Labels ---
  const explicitPattern = /^(?:المورد|اسم المورد|مورد|موردية|الموردية|جهة التوريد|الجهة الموردة|الشركة الموردة|مستودع|supplier|vendor|from|billed by|issuer|sold by)\s*[:：\-\/]/i;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    if (explicitPattern.test(line)) {
      const parts = line.split(/[:：\-\/]/);
      if (parts.length >= 2) {
        const val = cleanValue(parts.slice(1).join(':'));
        if (val.length >= 3 && !looksLikeHeader(val) && !isBlacklisted(val)) {
          return {
            supplierName: val,
            strategy: 'EXPLICIT_LABEL',
            confidence: 0.95,
            reason: `تم التعرف على المورد بواسطة دلالة صريحة في المستند: "${val}"`
          };
        }
      }
      // Check next line if current line only had the label
      if (i + 1 < lines.length) {
        const rawNext = lines[i + 1];
        if (rawNext) {
          const nextLine = cleanValue(rawNext);
          if (nextLine.length >= 3 && !looksLikeHeader(nextLine) && !isBlacklisted(nextLine)) {
            return {
              supplierName: nextLine,
              strategy: 'EXPLICIT_LABEL',
              confidence: 0.92,
              reason: `تم التعرف على المورد في السطر التالي لدلالة التوريد: "${nextLine}"`
            };
          }
        }
      }
    }
  }

  // --- STRATEGY 4 (Early Check): Catalog match against known suppliers ---
  if (knownSuppliers && knownSuppliers.length > 0) {
    const knownNames: string[] = knownSuppliers
      .map(s => typeof s === 'string' ? s : (s.Supplier_Name || s.name || ''))
      .map(s => s.trim())
      .filter(s => s.length >= 3);

    const topCandidateLines = lines.slice(0, 15).map(l => cleanValue(l)).filter(l => l.length >= 3 && !isBlacklisted(l));
    for (const line of topCandidateLines) {
      const normLine = normalizeArabicText(line).toLowerCase();
      for (const kName of knownNames) {
        const normK = normalizeArabicText(kName).toLowerCase();
        if (normLine === normK || normLine.includes(normK) || normK.includes(normLine)) {
          return {
            supplierName: kName,
            strategy: 'CATALOG_MATCH',
            confidence: 0.96,
            reason: `تم التعرف على المورد عبر مطابقته مع المورد المسجل في النظام: "${kName}"`
          };
        }
      }
    }
  }

  // --- STRATEGY 2: Company / Depot in Invoice Header (Top 10 lines) ---
  const companyKeywords = [
    'شركة',
    'مؤسسة',
    'مستودع',
    'مكتب',
    'مجموعة',
    'فارما',
    'pharma',
    'pharmaceutical',
    'medical',
    'distribut',
    'trading',
    'warehouse',
    'depot',
    'موزع',
    'ادوية',
    'أدوية',
    'صيدلية',
    'معمل',
    'مستلزمات',
    'توزيع',
    'وكالة',
    'وكيل',
    'تجارة',
    'استيراد'
  ];

  const topLines = lines.slice(0, 12);
  for (const line of topLines) {
    const cleaned = cleanValue(line);
    if (cleaned.length < 3 || cleaned.length > 80) continue;
    if (isBlacklisted(cleaned) || looksLikeHeader(cleaned)) continue;

    const normLine = normalizeArabicText(cleaned).toLowerCase();
    const hasCompanyKeyword = companyKeywords.some(c => normLine.includes(c));
    if (hasCompanyKeyword) {
      return {
        supplierName: cleaned,
        strategy: 'HEADER_COMPANY',
        confidence: 0.88,
        reason: `تم استخراج اسم الشركة الموردة من ترويسة الفاتورة: "${cleaned}"`
      };
    }
  }

  // --- STRATEGY 3: Proximity to Invoice Number and Date ---
  const metaAnchorRegex = /(?:رقم الفاتورة|فاتورة رقم|فاتورة\s*#|invoice\s*no|bill\s*no|التاريخ|تاريخ الفاتورة|date)/i;
  for (let i = 0; i < Math.min(lines.length, 15); i++) {
    const line = lines[i];
    if (!line) continue;
    if (metaAnchorRegex.test(line)) {
      // 3a. Check if the line itself contains a supplier separated by delimiter
      if (line.includes('|') || line.includes(' - ') || line.includes('//')) {
        const segments = line.split(/[|\-\/]/).map(s => cleanValue(s));
        for (const seg of segments) {
          if (seg.length >= 4 && !metaAnchorRegex.test(seg) && !isBlacklisted(seg) && !looksLikeHeader(seg)) {
            return {
              supplierName: seg,
              strategy: 'PROXIMITY_META',
              confidence: 0.78,
              reason: `تم استخراج اسم المورد بجوار بيانات الفاتورة والتاريخ: "${seg}"`
            };
          }
        }
      }

      // 3b. Check the preceding lines (1 or 2 lines above the metadata anchor)
      for (let prev = i - 1; prev >= Math.max(0, i - 2); prev--) {
        const rawPrev = lines[prev];
        if (!rawPrev) continue;
        const prevLine = cleanValue(rawPrev);
        if (prevLine.length >= 4 && prevLine.length <= 60 && !isBlacklisted(prevLine) && !looksLikeHeader(prevLine) && !metaAnchorRegex.test(prevLine)) {
          // Reject if it's purely digits or dates
          if (/^[\d\s\-\/.:]+$/.test(prevLine)) continue;
          return {
            supplierName: prevLine,
            strategy: 'PROXIMITY_META',
            confidence: 0.75,
            reason: `تم العثور على اسم محتمل للمورد في السطر السابق لبيانات الفاتورة: "${prevLine}"`
          };
        }
      }
    }
  }

  // If all 4 strategies failed to reliably detect a supplier:
  return {
    supplierName: undefined,
    confidence: 0.30,
    reason: 'لم يتم العثور على اسم المورد صراحة في ترويسة المستند أو بجوار رقم الفاتورة والتاريخ (يحتاج مراجعة واختيار يدوي)'
  };
}

/**
 * Extracts supplier name from explicit labels or from invoice header company indicators.
 */
export function extractSupplier(
  text: string, 
  knownSuppliers?: (string | { name?: string; Supplier_Name?: string })[]
): string | undefined {
  const result = extractSupplierDetails(text, knownSuppliers);
  return result.supplierName;
}

// ---------------------------------------------------------------------------
// 3. Header & Footer Detection
// ---------------------------------------------------------------------------

/**
 * Detects whether a line represents the table column header.
 */
export function looksLikeHeader(line: string): boolean {
  const norm = normalizeArabicText(line).toLowerCase();

  const keywords = [
    'صنف',
    'اسم الصنف',
    'الدواء',
    'الماده',
    'البيان',
    'الوصف',
    'كميه',
    'الكميه',
    'العدد',
    'سعر',
    'السعر',
    'سعر الوحده',
    'سعر الشراء',
    'اجمالي',
    'الاجمالي',
    'القيمه',
    'المجموع',
    'المبلغ',
    'باركود',
    'الباركود',
    'تشغيله',
    'التشغيله',
    'دفعه',
    'صلاحيه',
    'الصلاحيه',
    'انتهاء',
    'بونص',
    'مجاني',
    'خصم',
    'الخصم',
    'item',
    'description',
    'product',
    'medicine',
    'quantity',
    'qty',
    'price',
    'rate',
    'total',
    'amount',
    'barcode',
    'batch',
    'expiry',
    'exp',
    'bonus',
    'discount',
    'disc'
  ];

  let matches = 0;
  for (const kw of keywords) {
    if (norm.includes(kw)) {
      matches++;
    }
  }

  return matches >= 2;
}

/**
 * Detects whether a line is a footer / summary line (e.g. Grand Total, Net, VAT, Signatures).
 */
export function looksLikeFooter(line: string): boolean {
  const norm = normalizeArabicText(line).toLowerCase();

  const footerKeywords = [
    'اجمالي:', 'الاجمالي:', 'الإجمالي:', 'استلمت البضاعة', 'تنبيه هام', 'وقت الحفظ', 'وقت طباعة الفاتورة', 'امين المخازن', 'اسم المحصل',
    'اجمالي عام',
    'الاجمالي العام',
    'اجمالي الفاتوره',
    'إجمالي الفاتورة',
    'صافي الفاتوره',
    'صافي القيمة',
    'المجموع الكلي',
    'المجموع النهائي',
    'المجموع المنقول',
    'مجموع منقول',
    'مجموع الصفحة',
    'المنقول',
    'المبلغ المطلوب',
    'المسدد',
    'المدفوع',
    'المتبقي',
    'الباقي',
    'الرصيد السابق',
    'الرصيد الحالي',
    'قيمه الضريبه',
    'ضريبه القيمه المضافه',
    'مجموع الضريبه',
    'اجمالي الخصم',
    'الخصم الاضافي',
    'توقيع المستلم',
    'توقيع المحاسب',
    'امين المستودع',
    'grand total',
    'total invoice',
    'net amount',
    'subtotal',
    'total vat',
    'tax amount',
    'total discount',
    'balance due',
    'amount due',
    'carried forward',
    'brought forward',
    'page total',
    'signature'
  ];

  return footerKeywords.some(kw => norm.includes(kw)) ||
    /(?:فقط|الاجمالي).*(?:ريال|جنيه|دولار|دينار|درهم)/i.test(norm) ||
    /^فقط\s+/i.test(norm);
}

// ---------------------------------------------------------------------------
// 4. Intelligent Row Parsing
// ---------------------------------------------------------------------------

// Factory functions for regex patterns to prevent global lastIndex state persistence
function getPharmaStrengthRegex(): RegExp {
  return /\b\d+(?:\.\d+)?\s*(?:mg|g|gm|ml|mcg|iu|l|tab|tabs|cap|caps|sachet|amp|vial|مجم|ملجم|مل|جم|جرام|ملغ|قرص|كبسوله|كبسولة|امبول|فيال|حبه|حبة|باكت|شريط|ك)(?=\s|$|[|,;])/gi;
}
function getPackRegex(): RegExp {
  return /\b\d+\s*[*xX×]\s*\d+\b/g;
}
function getPharmaNameProtectedRegex(): RegExp {
  return /\b(?:Omega|أوميجا|اوميجا)\s*\d+\b|\b(?:Vit(?:amin)?|فيتامين)\s*[A-Za-z0-9]+\b|\b\d+(?:\.\d+)?\s*%|\b\d+(?:\.\d+)?\/\d+(?:\.\d+)?\b/gi;
}
const EXPIRY_PATTERN = /(?<![\d.])(?:20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]20\d{2}|20\d{2}[-/.]\d{1,2}|\d{1,2}[-/]20\d{2}|\d{1,2}[-/]\d{2})(?![\d.])/;
const BATCH_PATTERN = /(?:^|[\s:;()\-])(?:BN|LOT|BATCH|B\.N\.|تشغيلة|دفعة)[:\s#-]*([A-Za-z0-9/]{2,15})(?![A-Za-z0-9])/i;

export interface ExtractedTokens {
  productName: string;
  numbers: number[];
  productCode?: string;
  expiryDate?: string;
  batchNumber?: string;
  barcode?: string;
  unit?: string;
  itemCode?: string;
  strength?: string;
  dosageForm?: string;
  agent?: string;
}

export interface ResolvedNumbers {
  quantity: number;
  unitPrice: number;
  total?: number;
  bonusQty?: number;
  discountPercent?: number;
  isHeuristic: boolean;
}

/**
 * De-glues concatenated tokens produced by OCR where whitespace was omitted.
 * Handles:
 * - Leading product code or barcode attached to word (e.g. "10042Panadol" -> "10042 Panadol")
 * - Lowercase followed by uppercase (CamelCase, e.g. "PanadolExtra" -> "Panadol Extra")
 * - Word followed by pharmaceutical strength (e.g. "Cataflam50mg" -> "Cataflam 50mg", "Augmentin1g" -> "Augmentin 1g")
 * - Word followed by pack count (e.g. "Brufen400mg 30Tab" -> "Brufen 400mg 30 Tab")
 */
export function deGlueTokens(line: string): string {
  if (!line) return '';
  let text = line;

  // 1. Separate code / barcode at start or boundary:
  // e.g. "10042Panadol" -> "10042 Panadol", "6221234Panadol" -> "6221234 Panadol"
  text = text.replace(/(^|[\s|;,؛\t])(\d{3,14})([a-zA-Z\u0621-\u064A]{2,})/g, (match, prefix, digits, word) => {
    // If the letters are purely a pharma unit (e.g. 500mg, 10tab, 1g), don't split here
    if (/^(?:mg|g|gm|ml|mcg|iu|l|tab|tabs|cap|caps|sachet|amp|vial|مجم|مل|جم|جرام|ملغ|قرص|كبسوله|كبسولة|امبول|فيال|حبه|حبة|باكت|شريط)$/i.test(word)) {
      return match;
    }
    return `${prefix}${digits} ${word}`;
  });

  // 2. Separate lowercase followed by uppercase (CamelCase words, e.g. "PanadolExtra" -> "Panadol Extra")
  text = text.replace(/([a-z\u0621-\u064A])([A-Z])/g, '$1 $2');

  // 3. Separate word followed by pharmaceutical strength
  // e.g. "Cataflam50mg" -> "Cataflam 50mg", "Augmentin1g" -> "Augmentin 1g", "كتافلام50مجم" -> "كتافلام 50مجم"
  text = text.replace(
    /([a-zA-Z\u0621-\u064A])(\d+(?:\.\d+)?\s*(?:mg|g|gm|ml|mcg|iu|l|tab|tabs|cap|caps|sachet|amp|vial|مجم|مل|جم|جرام|ملغ|قرص|كبسوله|كبسولة|امبول|فيال|حبه|حبة|باكت|شريط)\b)/gi,
    '$1 $2'
  );

  // 4. Separate word followed by pack count (e.g. "14Tab" -> "14 Tab", "20Caps" -> "20 Caps")
  text = text.replace(
    /(\d+)(tab|tabs|cap|caps|sachet|amp|vial|قرص|كبسوله|كبسولة|امبول|فيال|حبه|حبة|باكت|شريط)\b/gi,
    '$1 $2'
  );

  return text;
}

/**
 * Cleans tokens and extracts name, numbers, expiry, batch, barcode, and product code while protecting drug strengths.
 */
export function extractRowComponents(line: string): ExtractedTokens | null {
  let text = normalizeArabicDigits(line).trim();
  if (text.length < 2) return null;
  text = text.replace(/(\d)[،](?=\d)/g, '$1,');
  const unitMatches = Array.from(text.matchAll(/(?:باكت|باكيت|حبه|حبة|قرص|كبسوله|كبسولة|فيال|علبه|علبة|شريط|قطعه|قطعة|unit|pack|pcs?)(?=\s|$|[|,])/gi));
  const unitMatch = unitMatches[unitMatches.length - 1];
  const unit = unitMatch?.[0];
  if (unitMatch && unit) text = text.slice(0, unitMatch.index) + ' ' + text.slice((unitMatch.index ?? 0) + unit.length);

  // Apply intelligent OCR token de-gluing
  text = deGlueTokens(text);

  // 1. Check for Expiry Date
  let expiryDate: string | undefined;
  const expMatch = text.match(EXPIRY_PATTERN);
  if (expMatch?.[0]) { expiryDate = parseOCRDate(expMatch[0]); if (expiryDate) text = text.replace(expMatch[0], ' '); }

  // 2. Check for Batch Number
  let batchNumber: string | undefined;
  const batchMatch = text.match(BATCH_PATTERN);
  if (batchMatch && batchMatch[0]) {
    const rawVal = batchMatch[1] || batchMatch[0];
    batchNumber = rawVal.replace(/^[-_:/#\s]+|[-_:/#\s]+$/g, '');
    text = text.replace(batchMatch[0], ' ');
  }

  // 3. Protect pharmaceutical strengths (e.g. 500mg, 10ml, 1g)
  // Replace spaces in strength with an underscore so they remain a single non-numeric token
  const strengthMatches = text.match(getPharmaStrengthRegex()) || [];
  const protectedStrengths: string[] = [];
  strengthMatches.forEach((s, idx) => {
    const placeholder = `__STRG${String.fromCharCode(65 + (idx % 26))}__`;
    protectedStrengths.push(s);
    text = text.replace(s, placeholder);
  });

  // 4. Protect pack patterns (e.g. 10x10)
  const packMatches = text.match(getPackRegex()) || [];
  const protectedPacks: string[] = [];
  packMatches.forEach((p, idx) => {
    const placeholder = `__PACK${String.fromCharCode(65 + (idx % 26))}__`;
    protectedPacks.push(p);
    text = text.replace(p, placeholder);
  });

  // 5. Protect pharma names with numbers (e.g. Omega 3, Vitamin D3, 0.1%)
  const nameNumMatches = text.match(getPharmaNameProtectedRegex()) || [];
  const protectedNameNums: string[] = [];
  nameNumMatches.forEach((m, idx) => {
    const placeholder = `__NNUM${String.fromCharCode(65 + (idx % 26))}__`;
    protectedNameNums.push(m);
    text = text.replace(m, placeholder);
  });

  // Split into whitespace or pipe delimited tokens
  const rawTokens = text.split(/[\s|;؛\t]+/).filter(Boolean);
  if (rawTokens.length === 0) return null;

  // 6. Check if first token is a sequence index (e.g. "1", "2", "1.", "#1", "01")
  let startIndex = 0;
  const firstRaw = rawTokens[0];
  if (firstRaw && /^#?\d{1,3}[.)-]?$/.test(firstRaw)) {
    const seqNum = Number(firstRaw.replace(/[^\d]/g, ''));
    if (seqNum >= 1 && seqNum <= 999 && rawTokens.length > 1) {
      startIndex = 1; // Skip sequence number so it doesn't pollute name or quantity
    }
  }

  let tokens = rawTokens.slice(startIndex);
  let productCode: string | undefined;
  let barcode: string | undefined;

  // 7. Check if leading token before product name is a Product Code or Barcode
  const candidateCode = tokens[0];
  const nextToken = tokens[1];
  if (tokens.length > 1 && candidateCode && nextToken) {
    // Check barcode (8-14 consecutive digits)
    if (/^\d{8,14}$/.test(candidateCode)) {
      barcode = candidateCode;
      tokens = tokens.slice(1);
    }
    // Check product code (3-7 digits or alphanumeric code like ITM-12, A100, P-01)
    else if (
      (/^\d{3,7}$/.test(candidateCode) || /^[A-Za-z]{1,4}[-#/]?\d{2,8}$/.test(candidateCode)) &&
      // Must be followed by product name part (not another number)
      !/^\d+(?:\.\d+)?$/.test(nextToken)
    ) {
      productCode = candidateCode;
      tokens = tokens.slice(1);
    }
  }

  const nameParts: string[] = [];
  const numbers: number[] = [];

  for (const token of tokens) {
    if (!token) continue;

    // If it's a protected placeholder, it's definitely part of the product name
    if (token.startsWith('__STRG') || token.startsWith('__PACK') || token.startsWith('__NNUM')) {
      nameParts.push(token);
      continue;
    }

    // Check for barcode (8-14 consecutive digits without decimal) if not already set
    if (!barcode && /^\d{8,14}$/.test(token)) {
      barcode = token;
      continue;
    }

    const hasLetters = /[A-Za-z\u0621-\u064A]/.test(token);
    const isCurrencyToken = /(?:ج\.م|د\.أ|ر\.س|ريال|جنيه|دينار|درهم|EGP|SAR|USD|JOD|EUR|LE)$/i.test(token);
    const num = hasLetters && !isCurrencyToken ? undefined : parseNumber(token);
    if (num !== undefined) {
      numbers.push(num);
    } else {
      nameParts.push(token);
    }
  }

  // Restore protected drug strengths and packings
  let productName = nameParts.join(' ').trim();
  protectedStrengths.forEach((s, idx) => {
    const placeholder = `__STRG${String.fromCharCode(65 + (idx % 26))}__`;
    productName = productName.replace(placeholder, s);
  });
  protectedPacks.forEach((p, idx) => {
    const placeholder = `__PACK${String.fromCharCode(65 + (idx % 26))}__`;
    productName = productName.replace(placeholder, p);
  });
  protectedNameNums.forEach((m, idx) => {
    const placeholder = `__NNUM${String.fromCharCode(65 + (idx % 26))}__`;
    productName = productName.replace(placeholder, m);
  });

  // Clean trailing punctuation
  productName = productName.replace(/^[-*•:#\s]+|[-*•:#\s]+$/g, '').trim();

  const drugLine = parseDrugLine(productName);
  const rowIdentity = parseDrugLine(line);
  return {
    productName: drugLine.drugName || productName,
    numbers, productCode, itemCode: rowIdentity.itemCode, strength: drugLine.strength,
    dosageForm: drugLine.dosageForm, agent: drugLine.agent,
    expiryDate, batchNumber, barcode, unit
  };
}

/**
 * Resolves quantity, unit price, total, bonus quantity, and discount from extracted numbers.
 * Supports 4-5 numbers (Bonus Quantity, Discounts, Subtotal, Total).
 * Uses mathematical correlation as a weighting factor rather than discarding valid OCR data.
 */
export function resolveNumbers(numbers: number[]): ResolvedNumbers {
  if (numbers.length === 0) {
    return { quantity: 0, unitPrice: 0, total: 0, isHeuristic: true };
  }

  if (numbers.length === 1) {
    return { quantity: 0, unitPrice: 0, total: 0, isHeuristic: true };
  }

  if (numbers.length === 2) {
    const n1 = numbers[0] ?? 0;
    const n2 = numbers[1] ?? 0;
    if (Number.isInteger(n1) && n1 > 0 && n1 <= 1000) {
      return { quantity: n1, unitPrice: n2, total: n1 * n2, isHeuristic: false };
    }
    if (Number.isInteger(n2) && n2 > 0 && n2 <= 1000 && n1 > n2) {
      return { quantity: n2, unitPrice: n1, total: n1 * n2, isHeuristic: false };
    }
    return { quantity: 0, unitPrice: 0, total: 0, isHeuristic: true };
  }

  // If 3 or more numbers: evaluate candidate mathematical assignments
  interface CandidateMatch {
    q: number;
    p: number;
    t: number;
    bonusQty?: number;
    discountPercent?: number;
    error: number;
    score: number;
  }

  const candidates: CandidateMatch[] = [];

  // Strategy 1: Standard multiplication (Q * P ≈ T)
  // When 4 or 5 numbers are present, leftover numbers can be Bonus Quantity or Discount
  for (let i = 0; i < numbers.length; i++) {
    for (let j = 0; j < numbers.length; j++) {
      if (i === j) continue;
      for (let k = 0; k < numbers.length; k++) {
        if (k === i || k === j) continue;
        const q = numbers[i] ?? 0;
        const p = numbers[j] ?? 0;
        const t = numbers[k] ?? 0;

        if (q > 0 && p >= 0 && t > 0) {
          const product = q * p;
          const error = Math.abs(product - t);
          const relativeError = error / t;

          if (error < 0.15 || relativeError < 0.02) {
            let score = 100 - error;
            // Positional weighting: Total typically appears at higher index than Quantity and Price
            if (k > i && k > j) score += 30;
            // Quantity is typically an integer
            if (Number.isInteger(q) && q <= 5000) score += 20;
            if (t >= p) score += 15;
            // Quantity usually precedes Price in LTR or follows in RTL
            if (i < j) score += 10;

            let bonusQty: number | undefined;
            let discountPercent: number | undefined;

            // Check leftover numbers for Bonus or Discount
            const unusedIndices: number[] = [];
            for (let u = 0; u < numbers.length; u++) {
              if (u !== i && u !== j && u !== k) unusedIndices.push(u);
            }

            for (const u of unusedIndices) {
              const val = numbers[u] ?? 0;
              // If it sits between quantity and price, and is an integer <= quantity: likely bonus
              if (u > i && u < j && Number.isInteger(val) && val <= q && val > 0 && !bonusQty) {
                bonusQty = val;
              } else if (Number.isInteger(val) && val > 0 && val <= 500 && !bonusQty) {
                bonusQty = val;
              } else if (val > 0 && val < 100 && !discountPercent) {
                discountPercent = val;
              }
            }

            candidates.push({ q, p, t, bonusQty, discountPercent, error, score });
          }
        }
      }
    }
  }

  // Strategy 2: Multiplication with Discount (Q * P * (1 - D/100) ≈ T)
  if (numbers.length >= 4) {
    for (let i = 0; i < numbers.length; i++) {
      for (let j = 0; j < numbers.length; j++) {
        if (i === j) continue;
        for (let d = 0; d < numbers.length; d++) {
          if (d === i || d === j) continue;
          for (let k = 0; k < numbers.length; k++) {
            if (k === i || k === j || k === d) continue;
            const q = numbers[i] ?? 0;
            const p = numbers[j] ?? 0;
            const disc = numbers[d] ?? 0;
            const t = numbers[k] ?? 0;

            if (q > 0 && p > 0 && disc > 0 && disc < 100 && t > 0) {
              const expectedTotal = q * p * (1 - disc / 100);
              const error = Math.abs(expectedTotal - t);
              const relativeError = error / t;

              if (error < 0.2 || relativeError < 0.02) {
                let score = 95 - error;
                if (k > i && k > j) score += 30;
                if (Number.isInteger(q) && q <= 5000) score += 20;
                if (d > i && d > j && d < k) score += 15;

                let bonusQty: number | undefined;
                if (numbers.length >= 5) {
                  for (let u = 0; u < numbers.length; u++) {
                    if (u !== i && u !== j && u !== d && u !== k) {
                      const bVal = numbers[u] ?? 0;
                      if (Number.isInteger(bVal) && bVal > 0) bonusQty = bVal;
                    }
                  }
                }

                candidates.push({ q, p, t, bonusQty, discountPercent: disc, error, score });
              }
            }
          }
        }
      }
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.score - a.score || a.error - b.error);
    const best = candidates[0];
    if (best) {
      return {
        quantity: best.q,
        unitPrice: best.p,
        total: best.t,
        bonusQty: best.bonusQty,
        discountPercent: best.discountPercent,
        isHeuristic: false
      };
    }
  }

  // Fallback if no exact mathematical match was discovered:
  // Do NOT blindly assume first number is Quantity.
  if (numbers.length >= 3) {
    let qIdx = 0;
    let pIdx = 1;

    // If first is decimal and second is integer, second is likely Quantity
    if (!Number.isInteger(numbers[0]) && Number.isInteger(numbers[1]) && (numbers[1] ?? 0) > 0) {
      qIdx = 1;
      pIdx = 0;
    }

    const candidateQuantity = numbers[qIdx] ?? 0;
    const q = Number.isInteger(candidateQuantity) && candidateQuantity > 0 ? candidateQuantity : 0;
    const p = (numbers[pIdx] ?? 0) >= 0 ? (numbers[pIdx] ?? 0) : 0;
    const lastIdx = numbers.length - 1;
    const t = numbers[lastIdx] ?? q * p;

    let bonusQty: number | undefined;
    if (numbers.length >= 4) {
      for (let u = 0; u < numbers.length; u++) {
        if (u !== qIdx && u !== pIdx && u !== lastIdx) {
          const val = numbers[u] ?? 0;
          if (Number.isInteger(val) && val > 0 && val <= q) {
            bonusQty = val;
            break;
          }
        }
      }
    }

    return {
      quantity: q,
      unitPrice: p,
      total: t,
      bonusQty,
      isHeuristic: true
    };
  }

  const rawQ = numbers[0] ?? 0;
  const rawP = numbers[1] ?? 0;
  return {
    quantity: Number.isInteger(rawQ) && rawQ > 0 ? rawQ : 0,
    unitPrice: rawP >= 0 ? rawP : 0,
    total: numbers[2] ?? rawQ * rawP,
    isHeuristic: false
  };
}

/**
 * Parses a single line of OCR text into an OCRRow.
 * Does NOT drop rows if some fields are missing; keeps them with appropriate review status.
 */
export function parseRow(line: string): OCRRow | null {
  if (!line || line.length < 2 || looksLikeFooter(line) || /(?:تلفون|هاتف|فاكس|\b(?:tel|phone)\b|المركز الرئيسي)/i.test(line)) return null;
  const c = extractRowComponents(line);
  if (!c || !c.productName || c.productName.length < 2 || looksLikeFooter(c.productName)) return null;
  const n = c.numbers;
  let quantity = 0, unitPrice = 0, total = 0, qi = -1, pi = -1, ti = -1, best = Infinity;
  for (let q = 0; q < n.length; q++) {
    const qty = n[q] ?? 0;
    if (!Number.isInteger(qty) || qty <= 0 || qty > 5000) continue;
    for (let p = 0; p < n.length; p++) {
      if (p === q || (n[p] ?? 0) <= 0) continue;
      for (let t = 0; t < n.length; t++) {
        const amount = n[t] ?? 0;
        if (t === q || t === p || amount <= 0 || Math.abs(qty * (n[p] ?? 0) - amount) > Math.max(0.02, amount * 0.005)) continue;
        const score = Math.abs(t - (n.length - 1)) * 10 + Math.log10(qty + 1) * 20 + ((n[p] ?? 0) < qty ? 10 : 0) + (p < q ? 2 : 0);
        if (score < best) { best = score; quantity = qty; unitPrice = n[p] ?? 0; total = amount; qi = q; pi = p; ti = t; }
      }
    }
  }
  let status: ExtractedImportRow['status'] = 'VALID';
  const validationIssues: string[] = [];
  let bonusQty: number | undefined;
  let discountPercent: number | undefined;
  if (qi >= 0) {
    const unusedNumbers = n.filter((_, i) => i !== qi && i !== pi && i !== ti && (n[i] ?? -1) >= 0);
    bonusQty = unusedNumbers.length ? Math.min(...unusedNumbers) : undefined;
  } else {
    // Preserve support for legacy invoices without an explicit total column, but flag the heuristic.
    const fallback = resolveNumbers(n);
    quantity = fallback.quantity;
    unitPrice = fallback.unitPrice;
    total = fallback.total ?? quantity * unitPrice;
    bonusQty = fallback.bonusQty;
    discountPercent = fallback.discountPercent;
    status = 'WARNING';
    validationIssues.push('تعذر مطابقة الكمية والسعر مع إجمالي الصف حسابياً؛ يرجى المراجعة');
  }
  if (quantity <= 0) { status = 'WARNING'; validationIssues.push('الكمية مفقودة أو غير مقروءة؛ أدخلها يدوياً قبل التطبيق'); }
  if (unitPrice <= 0) { status = 'WARNING'; validationIssues.push('سعر الوحدة مفقود أو غير مقروء؛ راجعه قبل التطبيق'); }
  if (!/[A-Za-z\\u0621-\\u064A]/.test(c.productName)) return null;
  return {
    rowNumber: 0, productName: c.productName, productCode: c.productCode, itemCode: c.itemCode,
    strength: c.strength, dosageForm: c.dosageForm, agent: c.agent, quantity, unitPrice, total,
    bonusQty, discountPercent, expiryDate: c.expiryDate, batchNumber: c.batchNumber, barcode: c.barcode, unit: c.unit,
    status, validationIssues
  };
}

function createReviewRowFromDrugLine(line: string, rowNumber: number): OCRRow | null {
  const components = extractRowComponents(line);
  const parsed = parseDrugLine(components?.productName || line);
  const hasDrugBoundary = Boolean(
    parsed.lineBoundary || components?.itemCode || components?.strength || components?.dosageForm || components?.agent
  );
  const drugName = components?.productName || parsed.drugName;
  if (!hasDrugBoundary || drugName.length < 2 || looksLikeFooter(drugName)) return null;
  return {
    rowNumber,
    productName: drugName,
    productCode: components?.productCode,
    itemCode: parsed.itemCode || components?.itemCode,
    strength: components?.strength || parsed.strength,
    dosageForm: components?.dosageForm || parsed.dosageForm,
    agent: components?.agent || parsed.agent,
    expiryDate: components?.expiryDate,
    batchNumber: components?.batchNumber,
    barcode: components?.barcode,
    unit: components?.unit,
    quantity: 0,
    unitPrice: 0,
    status: 'WARNING',
    validationIssues: ['الكمية أو بيانات السعر غير مكتملة؛ راجع هذا السطر يدوياً قبل التطبيق']
  };
}

/**
 * Extracts item rows from the raw OCR text while ignoring headers and summary footers.
 * Supports multi-page documents by ignoring repeated table headers and page break markers.
 */
export function extractRowsFromOCRText(rawText: string): OCRRow[] {
  const normalizedText = normalizeOCRText(rawText);
  if (!normalizedText) return [];
  const lines = normalizedText.split('\n').map(line => line.trim()).filter(line => line.length >= 2);
  const rows: OCRRow[] = [];
  const headerFound = lines.some(looksLikeHeader);
  let tableStarted = false;
  let pendingName = '';

  const isExcludedNoise = (line: string): boolean => {
    const normalized = normalizeArabicText(line);
    return looksLikeFooter(line) ||
      /^(?:تلفون|هاتف|فاكس|تلفي|العنوان|اب شارع|المركز الرئيسي|فرع|رقم الصفحة|عدد مرات الطباعة|رقم العميل|رقم القيد|المطلوب من|مندوب البيع|المستودع|ملاحظات|Page|Tel|Fax|Phone)(?:\s|:|$)/i.test(normalized) ||
      /(?:تلفون|هاتف|فاكس|\b(?:tel|phone)\b)/i.test(normalized);
  };

  for (const line of lines) {
    if (looksLikeHeader(line)) { tableStarted = true; pendingName = ''; continue; }
    if (isExcludedNoise(line)) {
      if (looksLikeFooter(line) && tableStarted && rows.length > 0) break;
      continue;
    }

    const normalizedLine = normalizeArabicDigits(line);
    const hasDigits = /\d/.test(normalizedLine);
    const hasDate = EXPIRY_PATTERN.test(normalizedLine);

    if (!hasDigits && !hasDate) {
      const drugLine = parseDrugLine(line);
      if (drugLine.lineBoundary) {
        if (pendingName) {
          const pendingRow = parseRow(pendingName);
          if (pendingRow) rows.push({ ...pendingRow, rowNumber: rows.length + 1 });
          else {
            const reviewRow = createReviewRowFromDrugLine(pendingName, rows.length + 1);
            if (reviewRow) rows.push(reviewRow);
          }
        }
        pendingName = line;
      } else {
        const shortContinuation = line.trim().split(/\\s+/).length <= 3 && line.trim().length <= 25;
        if (rows.length > 0 && shortContinuation) {
          const previous = rows[rows.length - 1];
          if (previous?.productName) previous.productName = (previous.productName + ' ' + line).trim();
        } else pendingName = (pendingName + ' ' + line).trim();
      }
      continue;
    }
    const candidate = pendingName ? pendingName + ' ' + line : line;
    pendingName = '';
    const row = parseRow(candidate);
    if (!row) {
      const reviewRow = createReviewRowFromDrugLine(candidate, rows.length + 1);
      if (reviewRow) rows.push(reviewRow);
      continue;
    }
    if (!row.productName || looksLikeHeader(row.productName) || looksLikeFooter(row.productName)) continue;

    const arithmeticMatches = Math.abs((row.quantity ?? 0) * (row.unitPrice ?? 0) - (row.total ?? 0)) <=
      Math.max(0.02, (row.total ?? 0) * 0.005);
    const hasDrugLineBoundary = parseDrugLine(candidate).lineBoundary;
    if (!headerFound && row.status !== 'VALID' && !hasDrugLineBoundary) continue;
    if (!headerFound && row.status === 'VALID' && !arithmeticMatches) continue;

    rows.push({ ...row, rowNumber: rows.length + 1 });
  }
  if (pendingName) {
    const pendingRow = parseRow(pendingName);
    if (pendingRow) rows.push({ ...pendingRow, rowNumber: rows.length + 1 });
    else {
      const reviewRow = createReviewRowFromDrugLine(pendingName, rows.length + 1);
      if (reviewRow) rows.push(reviewRow);
    }
  }
  return rows;
}


// ---------------------------------------------------------------------------
// 4.5. Geometry-aware OCR word parsing
// ---------------------------------------------------------------------------
export interface OCRWordLike { text: string; confidence?: number; bbox?: { x0: number; y0: number; x1: number; y1: number }; }
export interface OCRColumnLayout {
  centers: Partial<Record<'productName' | 'quantity' | 'unitPrice' | 'total' | 'batchNumber' | 'expiryDate' | 'barcode' | 'bonusQty', number>>;
  width: number;
}
interface OCRWordLine { words: OCRWordLike[]; y: number; height: number; }
const HEADER_FIELD_PATTERNS: Array<[keyof OCRColumnLayout['centers'], RegExp]> = [
  ['productName', /(?:صنف|اسم|الدواء|الماده|البيان|الوصف|item|description|product|medicine|drug)/i],
  ['quantity', /(?:كميه|الكميه|العدد|عدد|qty|quantity|count)/i],
  ['unitPrice', /(?:سعر|السعر|الوحده|price|rate|unit\s*cost)/i],
  ['total', /(?:اجمالي|الاجمالي|المبلغ|القيمه|total|amount|line\s*sum)/i],
  ['batchNumber', /(?:تشغيله|التشغيله|دفعه|batch|lot)/i],
  ['expiryDate', /(?:صلاحيه|الصلاحيه|انتهاء|expiry|exp)/i],
  ['barcode', /(?:باركود|الباركود|barcode|ean|gtin)/i],
  ['bonusQty', /(?:بونص|مجاني|bonus|free\s*qty)/i]
];
function wordCenter(word: OCRWordLike): number { return ((word.bbox?.x0 ?? 0) + (word.bbox?.x1 ?? 0)) / 2; }
function wordHeight(word: OCRWordLike): number { return Math.max(1, (word.bbox?.y1 ?? 0) - (word.bbox?.y0 ?? 0)); }
function groupOCRWordsIntoLines(words: OCRWordLike[]): OCRWordLine[] {
  const valid = words.filter(word => typeof word.text === 'string' && word.text.trim() && word.bbox &&
    [word.bbox.x0, word.bbox.y0, word.bbox.x1, word.bbox.y1].every(Number.isFinite) &&
    word.bbox.x1 > word.bbox.x0 && word.bbox.y1 > word.bbox.y0)
    .sort((a, b) => ((a.bbox!.y0 + a.bbox!.y1) / 2) - ((b.bbox!.y0 + b.bbox!.y1) / 2));
  const heights = valid.map(wordHeight).sort((a, b) => a - b);
  const tolerance = Math.max(4, (heights[Math.floor(heights.length / 2)] ?? 10) * 0.62);
  const lines: OCRWordLine[] = [];
  for (const word of valid) {
    const y = (word.bbox!.y0 + word.bbox!.y1) / 2;
    const existing = lines.find(line => Math.abs(line.y - y) <= Math.max(tolerance, Math.min(line.height, wordHeight(word)) * 0.45));
    if (existing) {
      existing.words.push(word);
      existing.y = existing.words.reduce((sum, item) => sum + (item.bbox!.y0 + item.bbox!.y1) / 2, 0) / existing.words.length;
      existing.height = Math.max(existing.height, wordHeight(word));
    } else lines.push({ words: [word], y, height: wordHeight(word) });
  }
  return lines.sort((a, b) => a.y - b.y);
}
function lineText(words: OCRWordLike[]): string {
  const rtl = words.some(word => /[\u0600-\u06FF]/.test(word.text));
  return [...words].sort((a, b) => rtl ? wordCenter(b) - wordCenter(a) : wordCenter(a) - wordCenter(b))
    .map(word => word.text.trim()).filter(Boolean).join(' ');
}
function detectOCRColumnLayout(header: OCRWordLine, pageWidth: number): OCRColumnLayout {
  const buckets = new Map<string, number[]>();
  for (const word of header.words) {
    const normalized = normalizeArabicText(word.text).toLowerCase();
    for (const [field, pattern] of HEADER_FIELD_PATTERNS) if (pattern.test(normalized)) {
      const values = buckets.get(field) ?? []; values.push(wordCenter(word)); buckets.set(field, values);
    }
  }
  const centers: OCRColumnLayout['centers'] = {};
  for (const [field, values] of buckets) centers[field as keyof OCRColumnLayout['centers']] =
    values.reduce((sum, value) => sum + value, 0) / values.length;
  return { centers, width: Math.max(1, pageWidth) };
}
function isNonItemOCRLine(value: string): boolean {
  const normalized = normalizeArabicText(value).toLowerCase();
  return !value.trim() || looksLikeHeader(value) || looksLikeFooter(value) ||
    /(?:تلفون|هاتف|فاكس|\b(?:tel|phone|fax|email)\b|العنوان|شارع|صندوق بريد|المركز الرئيسي|اسم المورد|المورد|supplier|vendor|invoice\s*(?:no|date)|رقم الفاتورة|تاريخ الفاتورة|ملاحظات|توقيع|صفحة|page\s*\d)/i.test(normalized) ||
    /^(?:شركة|مؤسسة|مستودع|الجمهورية|المملكة)\b/i.test(normalized);
}
function normalizeOCRCell(words: OCRWordLike[]): string {
  return lineText(words).replace(/[|;؛]+/g, ' ').replace(/\s+/g, ' ').trim();
}
function nearestColumnField(x: number, layout: OCRColumnLayout): keyof OCRColumnLayout['centers'] | undefined {
  const columns = Object.entries(layout.centers)
    .filter((entry): entry is [keyof OCRColumnLayout['centers'], number] => typeof entry[1] === 'number')
    .map(([field, center]) => ({ field, center }))
    .sort((a, b) => a.center - b.center);
  if (!columns.length) return undefined;

  const productIndex = columns.findIndex(column => column.field === 'productName');
  if (productIndex >= 0) {
    const product = columns[productIndex]!;
    const leftBoundary = productIndex === 0 ? 0 : (columns[productIndex - 1]!.center + product.center) / 2;
    const rightBoundary = productIndex === columns.length - 1 ? layout.width :
      (product.center + columns[productIndex + 1]!.center) / 2;
    const leftGap = productIndex === 0 ? layout.width : product.center - columns[productIndex - 1]!.center;
    const rightGap = productIndex === columns.length - 1 ? layout.width : columns[productIndex + 1]!.center - product.center;
    const safetyMargin = Math.max(2, Math.min(layout.width * 0.01, Math.min(leftGap, rightGap) * 0.06));
    if (x >= leftBoundary + safetyMargin && x <= rightBoundary - safetyMargin) return 'productName';
  }

  const numericColumns = columns.filter(column => column.field !== 'productName');
  const candidates = numericColumns.map(column => ({ ...column, distance: Math.abs(x - column.center) }))
    .sort((a, b) => a.distance - b.distance);
  const best = candidates[0];
  if (!best) return undefined;
  const bestIndex = numericColumns.findIndex(column => column.field === best.field);
  const adjacentGaps = [
    bestIndex > 0 ? best.center - numericColumns[bestIndex - 1]!.center : Infinity,
    bestIndex < numericColumns.length - 1 ? numericColumns[bestIndex + 1]!.center - best.center : Infinity
  ].filter(Number.isFinite);
  const nearestGap = adjacentGaps.length ? Math.min(...adjacentGaps) : layout.width * 0.16;
  const maxDistance = Math.min(layout.width * 0.13, nearestGap * 0.42);
  const second = candidates[1];
  if (best.distance > maxDistance ||
      (second && Math.abs(second.distance - best.distance) < Math.max(2, layout.width * 0.012))) return undefined;
  return best.field;
}
function parseSpatialDate(value: string): string | undefined {
  const normalized = normalizeArabicDigits(value).trim();
  const monthYear = normalized.match(/^(0?[1-9]|1[0-2])[-/](20\d{2})$/);
  if (monthYear?.[1] && monthYear[2]) return monthYear[2] + '-' + monthYear[1].padStart(2, '0') + '-01';
  const match = normalized.match(EXPIRY_PATTERN);
  return match?.[0] ? parseOCRDate(match[0]) : undefined;
}

/** Minimal shape accepted from Tesseract.js v7 or legacy flat-word responses. */
export interface TesseractOCRDataLike {
  blocks?: unknown;
  words?: unknown;
}

function isValidOCRWord(value: unknown): value is OCRWordLike {
  if (!value || typeof value !== 'object') return false;
  const word = value as Record<string, unknown>;
  const bbox = word.bbox;
  if (typeof word.text !== 'string' || !word.text.trim() || !bbox || typeof bbox !== 'object') return false;
  const box = bbox as Record<string, unknown>;
  return [box.x0, box.y0, box.x1, box.y1].every(item => typeof item === 'number' && Number.isFinite(item)) &&
    (box.x1 as number) > (box.x0 as number) && (box.y1 as number) > (box.y0 as number);
}

/** Extracts valid word boxes from Tesseract.js v7 hierarchy, then legacy data.words. */
export function extractOCRWordsFromResult(data: TesseractOCRDataLike | null | undefined): OCRWordLike[] {
  if (!data || typeof data !== 'object') return [];
  const hierarchicalWords: OCRWordLike[] = [];
  if (Array.isArray(data.blocks)) {
    for (const block of data.blocks) {
      if (!block || typeof block !== 'object') continue;
      const paragraphs = (block as { paragraphs?: unknown }).paragraphs;
      if (!Array.isArray(paragraphs)) continue;
      for (const paragraph of paragraphs) {
        if (!paragraph || typeof paragraph !== 'object') continue;
        const lines = (paragraph as { lines?: unknown }).lines;
        if (!Array.isArray(lines)) continue;
        for (const line of lines) {
          if (!line || typeof line !== 'object') continue;
          const words = (line as { words?: unknown }).words;
          if (!Array.isArray(words)) continue;
          for (const word of words) if (isValidOCRWord(word)) {
            const value = word as OCRWordLike;
            hierarchicalWords.push({ text: value.text, bbox: value.bbox, ...(typeof value.confidence === 'number' ? { confidence: value.confidence } : {}) });
          }
        }
      }
    }
  }
  if (hierarchicalWords.length) return hierarchicalWords;
  if (!Array.isArray(data.words)) return [];
  return data.words.filter(isValidOCRWord).map(word => ({
    text: word.text, bbox: word.bbox, ...(typeof word.confidence === 'number' ? { confidence: word.confidence } : {})
  }));
}

/** Requires a recognizable header layout; otherwise callers must use the legacy text parser. */
export function extractRowsFromOCRWords(words: OCRWordLike[]): OCRRow[] {
  const lines = groupOCRWordsIntoLines(words); if (lines.length < 2) return [];
  const headerIndex = lines.findIndex(line =>
    HEADER_FIELD_PATTERNS.filter(([, pattern]) => pattern.test(normalizeArabicText(lineText(line.words)))).length >= 2);
  if (headerIndex < 0) return [];
  const allX = words.flatMap(word => word.bbox ? [word.bbox.x0, word.bbox.x1] : []);
  const pageWidth = Math.max(...allX, 1);
  const layout = detectOCRColumnLayout(lines[headerIndex]!, pageWidth);
  if (layout.centers.productName === undefined ||
      (layout.centers.quantity === undefined && layout.centers.unitPrice === undefined)) return [];
  const rows: OCRRow[] = []; let previousRow: OCRRow | undefined; let pendingProductName = '';
  for (const line of lines.slice(headerIndex + 1)) {
    const fullText = lineText(line.words);
    if (isNonItemOCRLine(fullText)) { if (looksLikeFooter(fullText)) break; continue; }
    const cells: Partial<Record<keyof OCRColumnLayout['centers'], OCRWordLike[]>> = {};
    let unmappedNumeric = false;
    for (const word of line.words) {
      const field = nearestColumnField(wordCenter(word), layout);
      if (!field) {
        if (/[\d٠-٩۰-۹]/.test(word.text) && !/(?:mg|ml|مجم|مل|جم|%)/i.test(word.text)) unmappedNumeric = true;
        continue;
      }
      (cells[field] ??= []).push(word);
    }
    const productName = normalizeOCRCell(cells.productName ?? []);
    const quantityText = normalizeOCRCell(cells.quantity ?? []), unitPriceText = normalizeOCRCell(cells.unitPrice ?? []);
    const totalText = normalizeOCRCell(cells.total ?? []), batchNumber = normalizeOCRCell(cells.batchNumber ?? []) || undefined;
    const expiryText = normalizeOCRCell(cells.expiryDate ?? []), barcode = normalizeOCRCell(cells.barcode ?? []) || undefined;
    const bonusText = normalizeOCRCell(cells.bonusQty ?? []);
    const quantity = parseNumber(quantityText), unitPrice = parseNumber(unitPriceText), total = parseNumber(totalText);
    const expiryDate = expiryText ? parseSpatialDate(expiryText) : undefined, bonusQty = parseNumber(bonusText);
    if (!quantityText && !unitPriceText && !totalText && !batchNumber && !expiryText && !barcode && !bonusText) {
      if (productName) {
        const parsedLine = parseDrugLine(fullText || productName);
        if (parsedLine.lineBoundary) {
          if (pendingProductName) {
            const pending = parseDrugLine(pendingProductName);
            rows.push({ rowNumber: rows.length + 1, productName: pending.drugName || pendingProductName,
              itemCode: pending.itemCode, strength: pending.strength, dosageForm: pending.dosageForm, agent: pending.agent,
              quantity: 0, unitPrice: 0, status: 'WARNING',
              validationIssues: ['الكمية وسعر الوحدة غير مقروءين في هذا السطر؛ راجعه يدوياً'] });
          }
          pendingProductName = fullText || productName;
        } else if (previousRow) previousRow.productName = (String(previousRow.productName ?? '') + ' ' + productName).trim();
        else pendingProductName = (pendingProductName + ' ' + productName).trim();
      } else if (pendingProductName && fullText) pendingProductName = (pendingProductName + ' ' + fullText).trim();
      continue;
    }
    const completeProductName = (pendingProductName + ' ' + productName).trim();
    pendingProductName = '';
    if (!completeProductName || !/[\\p{L}]/u.test(completeProductName)) continue;
    const parsedDrug = parseDrugLine(completeProductName);
    const parsedLineMetadata = parseDrugLine(fullText);
    const issues: string[] = [];
    if (quantity === undefined || quantity <= 0) issues.push('تعذر تحديد الكمية من عمودها المكاني');
    if (unitPrice === undefined || unitPrice <= 0) issues.push('تعذر تحديد سعر الوحدة من عموده المكاني');
    if (layout.centers.total !== undefined && total === undefined) issues.push('تعذر تحديد إجمالي السطر من عموده المكاني');
    if (unmappedNumeric) issues.push('توجد قيمة رقمية خارج الأعمدة المعروفة؛ لم يتم تخمين تصنيفها');
    if (expiryText && !expiryDate) issues.push('تعذر تفسير تاريخ الصلاحية');
    if (batchNumber && /^\d{8,14}$/.test(batchNumber)) issues.push('قيمة التشغيلة تشبه باركوداً؛ تتطلب مراجعة');
    const row: OCRRow = { rowNumber: rows.length + 1, productName: parsedDrug.drugName || completeProductName,
      itemCode: parsedDrug.itemCode || parsedLineMetadata.itemCode,
      strength: parsedDrug.strength || parsedLineMetadata.strength,
      dosageForm: parsedDrug.dosageForm || parsedLineMetadata.dosageForm,
      agent: parsedDrug.agent || parsedLineMetadata.agent,
      quantity: quantity ?? 0, unitPrice: unitPrice ?? 0, total, batchNumber, expiryDate, barcode, bonusQty,
      status: issues.length || quantity === undefined || quantity <= 0 || unitPrice === undefined || unitPrice <= 0 ? 'WARNING' : 'VALID',
      validationIssues: [...issues, ...(quantity === undefined || quantity <= 0 ? ['الكمية مفقودة أو غير مقروءة؛ أدخلها يدوياً قبل التطبيق'] : []),
        ...(unitPrice === undefined || unitPrice <= 0 ? ['سعر الوحدة مفقود أو غير مقروء؛ راجعه قبل التطبيق'] : [])] };
    rows.push(row); previousRow = row;
  }
  if (pendingProductName) {
    const pending = parseDrugLine(pendingProductName);
    rows.push({ rowNumber: rows.length + 1, productName: pending.drugName || pendingProductName,
      itemCode: pending.itemCode, strength: pending.strength, dosageForm: pending.dosageForm, agent: pending.agent,
      quantity: 0, unitPrice: 0, status: 'WARNING',
      validationIssues: ['الكمية وسعر الوحدة غير مقروءين في هذا السطر؛ راجعه يدوياً'] });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// 5. OCRDocumentParser Class (Public API)
// ---------------------------------------------------------------------------

export class OCRDocumentParser {
  /**
   * Local OCR engine using Tesseract.js (ara+eng).
   * Parses image and extracts rows, supplier, invoice number, date, and rawText.
   */
  static async parseDocument(file: File | string): Promise<OCRResult> {
    let worker: Awaited<ReturnType<typeof createWorker>> | null = null;

    try {
      console.log('🧠 Starting real local OCR engine (Tesseract)...');

      worker = await createWorker('ara+eng');
      const { prepareImageForOCR } = await import('./ocrImagePreprocessor');
      const ocrInput = await prepareImageForOCR(file);
      let result = await worker.recognize(ocrInput, {}, { blocks: true });
      let rawText = normalizeOCRText(result.data.text || '');
      let words = extractOCRWordsFromResult(result.data as unknown as TesseractOCRDataLike);
      let spatialRows = words.length ? extractRowsFromOCRWords(words) : [];
      let rows = spatialRows.length > 0 ? spatialRows : extractRowsFromOCRText(rawText);

      // If enhancement yields no rows, retry exactly once with the untouched original input.
      if (rows.length === 0 && ocrInput !== file) {
        console.warn('⚠️ Enhanced OCR found no rows; retrying the original image once.');
        result = await worker.recognize(file, {}, { blocks: true });
        rawText = normalizeOCRText(result.data.text || '');
        words = extractOCRWordsFromResult(result.data as unknown as TesseractOCRDataLike);
        spatialRows = words.length ? extractRowsFromOCRWords(words) : [];
        rows = spatialRows.length > 0 ? spatialRows : extractRowsFromOCRText(rawText);
      }

      if (!rawText) {
        console.warn('⚠️ Tesseract returned empty text for enhanced and original inputs.');
        return { rows: [], rawText: '' };
      }

      console.log(
        `✅ Local OCR completed. Characters: ${rawText.length}, rows detected: ${rows.length}`
      );

      return {
        rows,
        supplier: extractSupplier(rawText),
        invoiceNumber: extractInvoiceNumber(rawText),
        date: extractDate(rawText),
        rawText
      };
    } catch (error) {
      console.error('❌ Local OCR engine failed:', error);
      throw new Error(
        `فشل محرك OCR المحلي: ${error instanceof Error ? error.message : 'خطأ غير معروف'}`
      );
    } finally {
      if (worker) {
        try {
          await worker.terminate();
        } catch (terminateError) {
          console.warn('⚠️ Failed to terminate OCR worker cleanly:', terminateError);
        }
      }
    }
  }

  /**
   * Synchronously parses already-extracted or mock OCR text.
   */
  static parseText(rawText: string): OCRResult {
    const normalized = normalizeOCRText(rawText || '');
    if (!normalized) {
      return { rows: [], rawText: '' };
    }
    const rows = extractRowsFromOCRText(normalized);
    return {
      rows,
      supplier: extractSupplier(normalized),
      invoiceNumber: extractInvoiceNumber(normalized),
      date: extractDate(normalized),
      rawText: normalized
    };
  }
}
