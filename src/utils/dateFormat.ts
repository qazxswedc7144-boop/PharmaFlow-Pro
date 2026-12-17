const DASH = '—';
const pad = (value: number): string => String(value).padStart(2, '0');
const validDateParts = (year: number, month: number, day: number): boolean => {
  if (!Number.isInteger(year) || year < 1 || !Number.isInteger(month) || month < 1 || month > 12) return false;
  return Number.isInteger(day) && day >= 1 && day <= new Date(year, month, 0).getDate();
};
const formatParts = (year: number, month: number, day: number): string =>
  `${String(year).padStart(4, '0')}/${pad(month)}/${pad(day)}`;
const asDate = (value: unknown): Date | null => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  const dateOnly = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(text);
  if (dateOnly) {
    const year = Number(dateOnly[1]), month = Number(dateOnly[2]), day = Number(dateOnly[3]);
    if (!validDateParts(year, month, day)) return null;
    return new Date(year, month - 1, day);
  }
  const isoDateTime = /^(\d{4})-(\d{2})-(\d{2})T/.exec(text);
  if (isoDateTime && !validDateParts(Number(isoDateTime[1]), Number(isoDateTime[2]), Number(isoDateTime[3]))) return null;
  if (/^\d{1,2}[-/]\d{1,2}[-/]\d{2,4}$/.test(text)) return null;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};
export const formatDateEN = (value: unknown, fallback = DASH): string => {
  const date = asDate(value);
  return date ? formatParts(date.getFullYear(), date.getMonth() + 1, date.getDate()) : fallback;
};
export const formatDateTimeEN = (value: unknown, fallback = DASH): string => {
  if (typeof value === 'string' && /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.test(value.trim())) {
    return formatDateEN(value, fallback);
  }
  const date = asDate(value);
  return date ? `${formatParts(date.getFullYear(), date.getMonth() + 1, date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}` : fallback;
};
