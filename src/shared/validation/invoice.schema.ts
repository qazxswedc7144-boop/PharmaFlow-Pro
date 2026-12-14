// src/shared/validation/invoice.schema.ts
import { z } from "zod";
import { MoneySchema, QuantitySchema, OptionalStringSchema } from "./common.schema";

const HISTORICAL_PARTNER_ID = /^(?:CUS|CUST|C|SUP|SUPP|S)-[A-Za-z0-9_-]{3,80}$/;
const HISTORICAL_PRODUCT_ID = /^(?:PRD|PROD)-[A-Za-z0-9_-]{3,80}$/;
const isUuid = (value: string): boolean => z.string().uuid().safeParse(value).success;

const StrictExpiryDateSchema = z.preprocess((value, ctx) => {
  const invalid = (message: string): never => {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    return z.NEVER;
  };
  if (value === undefined || value === null) return value;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? invalid("تاريخ الصلاحية غير صالح") : value;
  }
  if (typeof value !== "string") return invalid("صيغة تاريخ الصلاحية غير مدعومة");

  const text = value.trim();
  if (!text) return invalid("تاريخ الصلاحية الفارغ يجب حذفه من الفاتورة");
  const datePart = text.match(/^([0-9]{4})[-/]([0-9]{2})[-/]([0-9]{2})/);
  if (!datePart) return invalid("تاريخ الصلاحية يجب أن يكون تاريخاً تقويمياً صالحاً");

  const year = Number(datePart[1]);
  const month = Number(datePart[2]);
  const day = Number(datePart[3]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const maxDay = daysInMonth[month - 1] ?? 0;
  if (month < 1 || month > 12 || day < 1 || day > maxDay) {
    return invalid("تاريخ الصلاحية غير موجود في التقويم");
  }
  if (text.length > 10) {
    if (text[10] !== "T" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T/.test(text)) {
      return invalid("تاريخ الصلاحية بصيغة ISO غير صالح");
    }
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? invalid("تاريخ الصلاحية بصيغة ISO غير صالح") : parsed;
  }
  const normalized = new Date(0);
  normalized.setUTCHours(0, 0, 0, 0);
  normalized.setUTCFullYear(year, month - 1, day);
  return normalized;
}, z.date().nullable().optional());

export const InvoiceItemSchema = z.object({
  productId: z.string().refine(
    value => isUuid(value) || HISTORICAL_PRODUCT_ID.test(value),
    "معرّف المنتج يجب أن يكون UUID صالحاً أو معرّفاً تاريخياً معتمداً"
  ),
  qty: QuantitySchema,
  price: MoneySchema,
  expiryDate: StrictExpiryDateSchema,
  note: OptionalStringSchema
}).strict();

export const InvoiceSchema = z.object({
  invoiceNumber: z.string().trim().min(3, "رقم الفاتورة يجب أن يحتوي على 3 أرقام أو حروف على الأقل").max(50),
  type: z.enum(["SALE", "PURCHASE", "RETURN_SALE", "RETURN_PURCHASE"]),
  partnerId: z.string().refine(
    value => isUuid(value) || HISTORICAL_PARTNER_ID.test(value),
    "معرّف الشريك يجب أن يكون UUID صالحاً أو معرّفاً تاريخياً معتمداً"
  ).nullable().optional(),
  partnerType: z.enum(["CUSTOMER", "SUPPLIER"]).nullable().optional(),
  totalAmount: MoneySchema,
  discountPercent: z.coerce.number().finite().min(0).max(100).optional(),
  status: z.enum(["DRAFT", "PENDING", "CONFIRMED", "CANCELLED"]).default("DRAFT"),
  paymentStatus: z.enum(["PAID", "UNPAID", "PARTIALLY_PAID"]).default("UNPAID"),
  documentStatus: z.enum(["ACTIVE", "POSTED", "ARCHIVED", "LOCKED"]).default("ACTIVE"),
  items: z.array(InvoiceItemSchema).min(1, "يجب أن تحتوي الفاتورة على صنف واحد على الأقل")
}).strict();

export type InvoiceDTO = z.infer<typeof InvoiceSchema>;
export type InvoiceItemDTO = z.infer<typeof InvoiceItemSchema>;
