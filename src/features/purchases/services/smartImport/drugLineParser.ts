/**
 * Pure parser for Yemeni pharmaceutical invoice lines.
 * Keeps row number, drug name, strength, dosage form and distributor separate.
 */
export interface ParsedDrugLine {
  itemCode?: string;
  drugName: string;
  strength?: string;
  dosageForm?: string;
  agent?: string;
  lineBoundary: boolean;
  sourceLine: string;
}

const AGENTS = ['الفتح الاوربي', 'الفتح الأوروبي', 'سبافارما', 'المنصوب', 'الغزالي', 'الجبل', 'المصريه', 'المصرية', 'شفاكو'];
const DOSAGE_FORMS = [
  'اقراص', 'أقراص', 'قرص', 'كبسول', 'كبسولة', 'كبسولات', 'شراب', 'فوار', 'امبول', 'أمبول',
  'امبولات', 'فيال', 'فيالات', 'كريم', 'مرهم', 'قطرة', 'قطرات', 'لبوس', 'بكت', 'باكت',
  'tab', 'tabs', 'tablet', 'tablets', 'cap', 'caps', 'capsule', 'capsules', 'syrup',
  'suspension', 'sachet', 'amp', 'ampoule', 'vial', 'cream', 'ointment', 'drops', 'suppository'
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
}

function cleanOcrNoise(value: string): string {
  return value
    .replace(/\[\s*ESE\b\]?/gi, ' ')
    .replace(/\bEY\s+LV\b/gi, ' ')
    .replace(/\bII\b/g, ' ')
    .replace(/\*/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

export function parseDrugLine(sourceLine: string): ParsedDrugLine {
  let text = cleanOcrNoise(String(sourceLine || '')).replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  let itemCode: string | undefined;
  const leading = text.match(/^\s*(?:#\s*)?([A-Za-z]{1,4}[-_/]?\d{1,8}|\d{1,3})[.)-]?\s+/);
  if (leading?.[1]) {
    const remainder = text.slice(leading[0].length);
    const startsWithStrength = /^\d+(?:[.,]\d+)?\s*(?:ملجم|مجم|ملغ|mg|mcg|جم|جرام|g|gm|مل|ml|لتر|l|%)/i.test(remainder) || /^(?:ملجم|مجم|ملغ|ميكروجرام|mcg|mg|جم|جرام|غرام|gm|g|مل|ملل|ml|لتر|l|%)(?:\\s|$)/i.test(remainder);
    if (!startsWithStrength && /[\p{L}]/u.test(remainder)) {
      itemCode = leading[1];
      text = remainder;
    }
  }

  let agent: string | undefined;
  const normalized = text.toLocaleLowerCase('ar');
  for (const candidate of [...AGENTS].sort((a, b) => b.length - a.length)) {
    const index = normalized.lastIndexOf(candidate.toLocaleLowerCase('ar'));
    if (index >= 0) {
      agent = text.slice(index, index + candidate.length).trim();
      text = text.slice(0, index) + ' ' + text.slice(index + candidate.length);
      break;
    }
  }

  let strength: string | undefined;
  const strengthMatch = text.match(/(?<![\p{L}\d])\d+(?:[.,]\d+)?\s*(?:ملجم|مجم|ملغ|ميكروجرام|mcg|mg|جم|جرام|غرام|gm|g|مل|ملل|ml|لتر|l|%)(?![\p{L}])/iu);
  if (strengthMatch?.[0]) {
    strength = strengthMatch[0].replace(/\s+/g, ' ').trim();
    text = text.replace(strengthMatch[0], ' ');
  }

  let dosageForm: string | undefined;
  for (const candidate of [...DOSAGE_FORMS].sort((a, b) => b.length - a.length)) {
    const expression = new RegExp('(?:^|\\s)(' + escapeRegExp(candidate) + ')(?=$|\\s|[،,؛;])', 'i');
    const match = text.match(expression);
    if (match?.[1]) {
      dosageForm = match[1];
      text = text.replace(expression, ' ');
      break;
    }
  }

  const drugName = text.replace(/^[\s|,،;؛:#*.-]+|[\s|,،;؛:#*.-]+$/g, '').replace(/[ \t]+/g, ' ').trim();
  return {
    itemCode, drugName, strength, dosageForm, agent,
    lineBoundary: Boolean(agent || (strength && drugName) || (dosageForm && drugName)),
    sourceLine: String(sourceLine || '')
  };
}

export function parseDrugLines(text: string): ParsedDrugLine[] {
  return String(text || '').replace(/\r\n?/g, '\n').split('\n').map(line => line.trim()).filter(Boolean).map(parseDrugLine);
}
