import { db } from '@/core/db';
import { CurrencyService } from '@/services/localization/CurrencyService';
import { PrintTemplateEngine } from '@/services/integrity/shared/templateEngineService';
import { authService } from '@features/auth/services/authService';
import { useAuthStore } from '@/store/authStore';
import { jsPDF } from 'jspdf';
import html2canvas from 'html2canvas';
import { formatDateEN, formatDateTimeEN } from '@/utils/dateFormat';

/**
 * دالة تنظيف النصوص لمنع ثغرات XSS
 */
const sanitizeHTML = (str: any): string => {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&' + 'amp;')
    .replace(/</g, '&' + 'lt;')
    .replace(/>/g, '&' + 'gt;')
    .replace(/"/g, '&' + 'quot;')
    .replace(/'/g, '&' + '#039;');
};

export interface ReportPrintInvoiceConfig {
  pharmacyName?: string;
  companyName?: string;
  organizationName?: string;
  branchName?: string;
  address?: string;
  phone?: string;
  taxNumber?: string;
  footerNote?: string;
}

/**
 * Resolves the pharmacy identity consistently for print and rasterized PDF.
 * M20 repository search found no existing pharmacy_name/company_name setting keys,
 * so only the verified invoice_config key is consulted before the safe fallback.
 */
export async function resolveReportPharmacyName(
  meta: ReportPdfMeta = {},
  invoiceConfig?: ReportPrintInvoiceConfig | null
): Promise<string> {
  const explicitName = typeof meta.pharmacyName === 'string' ? meta.pharmacyName.trim() : '';
  if (explicitName) return explicitName;

  const configured = invoiceConfig === undefined
    ? await db.getSetting("invoice_config") as ReportPrintInvoiceConfig | null
    : invoiceConfig;
  const configuredName = [configured?.pharmacyName, configured?.companyName, configured?.organizationName]
    .find(value => typeof value === 'string' && value.trim())?.trim() || '';
  if (configuredName) return configuredName;
  const authState = useAuthStore.getState();
  const currentUser = authState.user || authService.getCurrentUser();
  const sessionName = [(currentUser as any)?.pharmacyName, (currentUser as any)?.organizationName,
    (currentUser as any)?.tenantName, (currentUser as any)?.companyName]
    .find(value => typeof value === 'string' && value.trim());
  return typeof sessionName === 'string' ? sessionName.trim() : "PharmaFlow Pro";
}


export async function resolveReportBranchName(meta: ReportPdfMeta = {}, invoiceConfig?: ReportPrintInvoiceConfig | null): Promise<string> {
  const explicitName = typeof meta.branchName === 'string' ? meta.branchName.trim() : '';
  if (explicitName) return explicitName;
  const authState = useAuthStore.getState();
  const currentUser = authState.user || authService.getCurrentUser();
  const sessionBranchName = [(currentUser as any)?.branchName, (currentUser as any)?.branch_name,
    (currentUser as any)?.activeBranchName].find(value => typeof value === 'string' && value.trim());
  if (typeof sessionBranchName === 'string' && sessionBranchName.trim()) return sessionBranchName.trim();
  const branchId = String(authState.branchId || (currentUser as any)?.branchId || (currentUser as any)?.branch_id || '').trim();
  if (branchId) {
    try {
      const branch = await db.branches.get(branchId) as any;
      const branchName = [branch?.name, branch?.branchName, branch?.Branch_Name, branch?.branch_name]
        .find(value => typeof value === 'string' && value.trim());
      if (typeof branchName === 'string' && branchName.trim()) return branchName.trim();
    } catch {
      // A missing local branch projection must not prevent document export.
    }
  }
  return typeof invoiceConfig?.branchName === 'string' ? invoiceConfig.branchName.trim() : '';
}

const buildReportFooterText = (pharmacyName: string, branchName: string, footerNote?: string): string =>
  [pharmacyName, branchName, footerNote?.trim()].filter(Boolean).join(' — ');

const reportColumnClass = (column: string): string => {
  const label = String(column || '').trim().toLowerCase();
  if (/(اسم|العميل|المورد|customer|supplier|name)/i.test(label)) return 'name-column';
  if (/(رقم الفاتورة|نوع المستند|التاريخ|حالة الدفع|طريقة الدفع|invoice number|document type|date|status|payment method)/i.test(label)) return 'compact-column';
  if (/(المبلغ|الإجمالي|amount|total)/i.test(label)) return 'amount-column';
  return '';
};

const isReportAmountColumn = (column: string): boolean =>
  /(المبلغ|الإجمالي|amount|total)/i.test(String(column || ''));

const renderReportCellValue = (column: string, value: unknown): string => {
  const safeValue = sanitizeHTML(value);
  return isReportAmountColumn(column) ? '<bdi dir="ltr">' + safeValue + '</bdi>' : safeValue;
};

const buildReportFooterMarkup = (columns: string[], footerRow?: string[]): string => {
  if (!footerRow?.length) return '';
  const amountIndex = columns.findIndex(isReportAmountColumn);
  const label = String(footerRow[0] ?? '');
  const amount = amountIndex >= 0 ? String(footerRow[amountIndex] ?? '') : '';
  const onlyLabelAndAmount = Boolean(label) && amountIndex > 0 &&
    footerRow.every((value, index) => index === 0 || index === amountIndex || !String(value ?? '').trim());
  if (onlyLabelAndAmount) {
    const trailingSpan = columns.length - amountIndex - 1;
    return '<tfoot><tr class="summary-row"><td colspan="' + amountIndex + '">' + sanitizeHTML(label) +
      '</td><td class="amount-column">' + renderReportCellValue(columns[amountIndex]!, amount) + '</td>' +
      (trailingSpan > 0 ? '<td colspan="' + trailingSpan + '"></td>' : '') + '</tr></tfoot>';
  }
  return '<tfoot><tr class="summary-row">' + columns.map((column, index) =>
    '<td class="' + reportColumnClass(column) + '">' + renderReportCellValue(column, footerRow[index] ?? '') + '</td>'
  ).join('') + '</tr></tfoot>';
};

function buildReportIdentityMarkup(meta: ReportPdfMeta, configured: ReportPrintInvoiceConfig | null, pharmacyName: string, timestampLabel: string): { header: string; metadata: string } {
  const branchName = typeof meta.branchName === 'string' ? meta.branchName.trim() : '';
  const address = (typeof meta.branchAddress === 'string' ? meta.branchAddress.trim() : '') || configured?.address?.trim() || '';
  const phone = (typeof meta.branchPhone === 'string' ? meta.branchPhone.trim() : '') || configured?.phone?.trim() || '';
  const header = '<header class="pharmacy-header"><h1>' + sanitizeHTML(pharmacyName) + '</h1>' + (branchName ? '<p>' + sanitizeHTML(branchName) + '</p>' : '') + (address ? '<p>' + sanitizeHTML(address) + '</p>' : '') + (phone ? '<p>الهاتف: ' + sanitizeHTML(phone) + '</p>' : '') + (configured?.taxNumber ? '<p>الرقم الضريبي: ' + sanitizeHTML(configured.taxNumber) + '</p>' : '') + '</header>';
  const printedAt = sanitizeHTML(meta.printedAt || formatDateTimeEN(new Date()));
  const metadataItems = [meta.userName ? '<span>المستخدم: ' + sanitizeHTML(meta.userName) + '</span>' : '', meta.userRole ? '<span>الدور: ' + sanitizeHTML(meta.userRole) + '</span>' : '', meta.cashboxName ? '<span>الصندوق: ' + sanitizeHTML(meta.cashboxName) + '</span>' : '', (meta.startDate || meta.endDate) ? '<span>الفترة: ' + sanitizeHTML(meta.startDate ? formatDateEN(meta.startDate) : '—') + ' إلى ' + sanitizeHTML(meta.endDate ? formatDateEN(meta.endDate) : '—') + '</span>' : '', meta.recordCount !== undefined ? '<span>عدد السجلات: ' + sanitizeHTML(meta.recordCount) + '</span>' : '', meta.currency ? '<span>العملة: ' + sanitizeHTML(meta.currency) + '</span>' : '', '<span>' + sanitizeHTML(timestampLabel) + ': ' + printedAt + '</span>'].filter(Boolean).join('');
  return { header, metadata: '<div class="print-meta">' + metadataItems + '</div>' };
}
function reportDocumentStyles(): string {
  return ['@page { margin: 10mm; }','* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }','html, body { direction: rtl; text-align: right; font-family: Tahoma, Arial, sans-serif; color: #17212b; background: #fff; margin: 0; padding: 0; }','body { font-size: 11px; }','.pharmacy-header { text-align: center; border-bottom: 2px solid #1e4d4d; padding-bottom: 8px; margin-bottom: 12px; }','.pharmacy-header h1 { margin: 0 0 4px; font-size: 18px; }','.pharmacy-header p { margin: 2px 0; }','.report-title { margin: 10px 0 12px; text-align: center; font-size: 16px; }','.print-meta { display: flex; justify-content: flex-start; align-items: center; gap: 8px 16px; flex-wrap: wrap; margin-bottom: 18px; font-size: 11px; direction: rtl; text-align: right; }','table { width: 100%; max-width: 100%; border-collapse: collapse; table-layout: fixed; }','thead { display: table-header-group; }','tr { break-inside: avoid; page-break-inside: avoid; }','.empty-row td { text-align: center; padding: 18px 8px; color: #64748b; }','th, td { border: 1px solid #cbd5e1; padding: 9px 8px; line-height: 1.45; text-align: right; vertical-align: middle; overflow-wrap: anywhere; }','.report-table th { text-align: center; }','.report-table thead th { white-space: nowrap; padding: 5px 6px; line-height: 1.25; }','.report-table tfoot tr.summary-row td { padding: 5px 6px; line-height: 1.25; }','.report-table td.name-column, .report-table td.compact-column { text-align: center; }','.report-table td.amount-column { direction: ltr; unicode-bidi: isolate; text-align: center; }','th { background: #E6F2F1 !important; background-color: #E6F2F1 !important; color: #0F3D3E !important; font-weight: 700 !important; border: 1px solid #B8D4D2; border-bottom: 2.5px solid #1E4D4D !important; opacity: 1 !important; }','tr.even { background: #f8fafc; }','tfoot .summary-row { background: #edf5f5; color: #1E4D4D; font-weight: 700; }','tfoot td { background: #edf5f5; color: #1E4D4D; font-weight: 700; border-top: 2px solid #1E4D4D; }','.report-footer { margin-top: auto; padding-top: 8px; border-top: 1px solid #cbd5e1; text-align: center; color: #64748b; font-size: 9px; }','@media print { html, body { width: 100% !important; max-width: 100% !important; overflow: visible !important; } table { width: 100% !important; } th, td { overflow-wrap: anywhere; word-break: normal; } body { overflow: visible !important; } }','@media print and (max-width: 148mm) { body { font-size: 9px; } .pharmacy-header h1 { font-size: 15px; } .report-title { font-size: 13px; } th, td { padding: 3px 2px; font-size: 8px; } }','@media screen { body { padding: 14px; } }','@media (max-width: 600px) { body { font-size: 10px; } th, td { padding: 4px 3px; } }'].join('\n');
}
/**
 * CSS for the off-screen rasterization root only. Unlike reportDocumentStyles(),
 * this stylesheet is injected into the live document and must never affect its
 * surrounding application UI.
 */
export function buildScopedPdfRenderStyles(scope = '.pf-pdf-render-root'): string {
  const root = scope.trim();
  if (!root) throw new Error("PDF_RENDER_SCOPE_REQUIRED");

  return [
    `${root}, ${root} * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }`,
    `${root} { direction: rtl; text-align: right; font-family: Tahoma, Arial, sans-serif; color: #17212b; background: #fff; margin: 0; padding: 0; font-size: 11px; }`,
    `${root} .pharmacy-header { text-align: center; border-bottom: 2px solid #1e4d4d; padding-bottom: 8px; margin-bottom: 12px; }`,
    `${root} .pharmacy-header h1 { margin: 0 0 4px; font-size: 18px; }`,
    `${root} .pharmacy-header p { margin: 2px 0; }`,
    `${root} .report-title { margin: 10px 0 12px; text-align: center; font-size: 16px; }`,
    `${root} .print-meta { display: flex; justify-content: flex-start; align-items: center; gap: 8px 16px; flex-wrap: wrap; margin-bottom: 18px; font-size: 11px; direction: rtl; text-align: right; }`,
    `${root} table { width: 100%; max-width: 100%; border-collapse: collapse; table-layout: fixed; }`,
    `${root} thead { display: table-header-group; }`,
    `${root} tr { break-inside: avoid; page-break-inside: avoid; }`,
    `${root} .empty-row td { text-align: center; padding: 18px 8px; color: #64748b; }`,
    `${root} th, ${root} td { border: 1px solid #cbd5e1; padding: 9px 7px; line-height: 1.45; text-align: right; vertical-align: middle; overflow-wrap: anywhere; }`,
    `${root} .report-table th { text-align: center; }`,
    `${root} .report-table thead th { white-space: nowrap; padding: 5px 6px; line-height: 1.25; }`,
    `${root} .report-table tfoot tr.summary-row td { padding: 5px 6px; line-height: 1.25; }`,
    `${root} .report-table td.name-column, ${root} .report-table td.compact-column { text-align: center; }`,
    `${root} .report-table td.amount-column { direction: ltr; unicode-bidi: isolate; text-align: center; }`,
    `${root} th { background: #E6F2F1 !important; background-color: #E6F2F1 !important; color: #0F3D3E !important; font-weight: 700 !important; border: 1px solid #B8D4D2; border-bottom: 2.5px solid #1E4D4D !important; opacity: 1 !important; }`,
    `${root} tr.even, ${root} tbody tr:nth-child(even) { background: #f8fafc; }`,
    `${root} tfoot .summary-row { background: #edf5f5; color: #1E4D4D; font-weight: 700; }`,
    `${root} tfoot td { background: #edf5f5; color: #1E4D4D; font-weight: 700; border-top: 2px solid #1E4D4D; }`,
    `${root} .report-footer { margin-top: auto; padding-top: 8px; border-top: 1px solid #cbd5e1; text-align: center; color: #64748b; font-size: 9px; }`
  ].join('\n');
}

/** Build the complete, escaped RTL HTML document used by the report print iframe. */
export async function buildReportPrintHtml(
  title: string,
  columns: string[],
  rows: any[][],
  filename = "report_document",
  meta: ReportPdfMeta = {}
): Promise<string> {
  const configured = await db.getSetting("invoice_config") as ReportPrintInvoiceConfig | null;
  const pharmacyName = await resolveReportPharmacyName(meta, configured);
  const invoice = { pharmacyName, taxNumber: configured?.taxNumber || "", footerNote: configured?.footerNote || "" };
  const branchName = await resolveReportBranchName(meta, configured);
  const identityMeta: ReportPdfMeta = { ...meta, branchName: meta.branchName || branchName };
  const identity = buildReportIdentityMarkup(identityMeta, configured, pharmacyName, meta.timestampLabel || "تاريخ الطباعة");
  const headerCells = columns.map(column => `<th class="${reportColumnClass(column)}" scope="col">${sanitizeHTML(column)}</th>`).join("");
  const bodyRows = rows.length
    ? rows.map((row, rowIndex) => `<tr class="${rowIndex % 2 ? "even" : "odd"}">${columns.map((column, columnIndex) =>
        `<td class="${reportColumnClass(column)}">${renderReportCellValue(column, row?.[columnIndex] ?? "")}</td>`
      ).join("")}</tr>`).join("")
    : `<tr class="empty-row"><td colspan="${Math.max(columns.length, 1)}">لا توجد بيانات مسجلة</td></tr>`;
  const footerCells = buildReportFooterMarkup(columns, meta.footerRow);
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${sanitizeHTML(filename)}</title>
<style>
${reportDocumentStyles()}
</style>
</head>
<body>
${identity.header}
<h2 class="report-title">${sanitizeHTML(title)}</h2>
${identity.metadata}
<table class="report-table" dir="rtl"><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody>${footerCells}</table>
<footer class="report-footer">${sanitizeHTML(buildReportFooterText(pharmacyName, identityMeta.branchName || '', invoice.footerNote))}<span class="page-number"></span></footer>
</body></html>`;
}


export interface ReportPdfMeta {
  startDate?: string;
  endDate?: string;
  branchName?: string;
  currency?: string;
  summaryRows?: Array<[string, string]>;
  pharmacyName?: string;
  printedAt?: string;
  footerRow?: string[];
  recordCount?: number;
  branchAddress?: string;
  branchPhone?: string;
  userName?: string;
  userRole?: string;
  cashboxName?: string;
  timestampLabel?: string;
}

export type PdfShareResult =
  | { status: "shared" }
  | { status: "cancelled" }
  | { status: "downloaded"; reason: string };

const validatedPdfFiles = new WeakSet<File>();

const downloadPdfFile = (file: File): void => {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
};

const validatePdfFile = async (file: File): Promise<void> => {
  if (!(file instanceof File) || file.type !== "application/pdf" || !/\.pdf$/i.test(file.name)) {
    throw new Error("INVALID_PDF_FILE");
  }
  if (!validatedPdfFiles.has(file)) {
    const signature = new TextDecoder().decode(await file.slice(0, 5).arrayBuffer());
    if (signature !== "%PDF-") throw new Error("INVALID_PDF_SIGNATURE");
    validatedPdfFiles.add(file);
  }
};

/**
 * Export Service - محرك الطباعة والتصدير الموحد المطور (Unified Template Engine)
 */
export const ExportService = {
  /**
   * تصدير البيانات إلى ملف CSV
   */
  exportToCSV: async (data: any[], filename: string, headers?: string[]) => {
    const resolvedHeaders = headers?.length
      ? headers
      : data?.length
        ? Object.keys(data[0] ?? {})
        : [];
    if (resolvedHeaders.length === 0) {
      if (typeof window !== "undefined") window.alert("لا توجد بيانات متاحة للتصدير حالياً");
      return;
    }

    const escapeCsv = (value: unknown) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    const csvContent = [
      resolvedHeaders.map(escapeCsv).join(","),
      ...(data || []).map(row => resolvedHeaders.map(header => escapeCsv(row?.[header])).join(","))
    ].join("\r\n");
    const blob = new Blob([String.fromCharCode(0xFEFF), csvContent], { type: "text/csv;charset=utf-8;" });
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.setAttribute("href", url);
    link.setAttribute("download", `${filename.replace(/\.csv$/i, "")}.csv`);
    link.style.visibility = "hidden";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);

    await db.addAuditLog("SYSTEM", "OTHER", filename, "تم تصدير البيانات بصيغة جدولية (CSV)");
  },

  /**
   * تصدير جداول البيانات بصيغة Excel XML Spreadsheet الرسمية المتوافقة مع Microsoft Excel و Google Sheets
   */
  exportToExcel: async function(items: any[], fileName: string, customHeaders?: string[]) {
    const headers = customHeaders?.length
      ? customHeaders
      : items?.length
        ? Object.keys(items[0] ?? {})
        : [];
    if (headers.length === 0) {
      if (typeof window !== "undefined") window.alert("لا توجد بيانات متاحة للتصدير حالياً");
      return;
    }

    const escapeXml = (unsafe: any) => {
      if (unsafe === null || unsafe === undefined) return "";
      return String(unsafe)
        .replace(/&/g, "&" + "amp;")
        .replace(/</g, "&" + "lt;")
        .replace(/>/g, "&" + "gt;")
        .replace(/"/g, "&" + "quot;")
        .replace(/'/g, "&" + "apos;");
    };

    let xml = `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
xmlns:o="urn:schemas-microsoft-com:office:office"
xmlns:x="urn:schemas-microsoft-com:office:excel"
xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"
xmlns:html="http://www.w3.org/TR/REC-html40">
<Styles>
<Style ss:ID="Default" ss:Name="Normal">
 <Alignment ss:Vertical="Center" ss:ReadingOrder="RightToLeft"/>
 <Font ss:FontName="Segoe UI" ss:Size="11" ss:Color="#1E293B"/>
</Style>
<Style ss:ID="Header">
 <Alignment ss:Horizontal="Center" ss:Vertical="Center"/>
 <Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="2" ss:Color="#0F766E"/></Borders>
 <Font ss:FontName="Segoe UI" ss:Size="11" ss:Bold="1" ss:Color="#FFFFFF"/>
 <Interior ss:Color="#1E4D4D" ss:Pattern="Solid"/>
</Style>
<Style ss:ID="RowEven"><Alignment ss:Vertical="Center"/><Interior ss:Color="#F8FAFC" ss:Pattern="Solid"/></Style>
<Style ss:ID="RowOdd"><Alignment ss:Vertical="Center"/><Interior ss:Color="#FFFFFF" ss:Pattern="Solid"/></Style>
</Styles>
<Worksheet ss:Name="${escapeXml(fileName.substring(0, 31))}">
<Table ss:DefaultRowHeight="22" ss:DefaultColumnWidth="120">
<Row ss:Height="26">
${headers.map(h => `<Cell ss:StyleID="Header"><Data ss:Type="String">${escapeXml(h)}</Data></Cell>`).join("\n")}
</Row>
`;
    (items || []).forEach((item, index) => {
      const styleId = index % 2 === 0 ? "RowOdd" : "RowEven";
      xml += `<Row ss:Height="20">\n`;
      headers.forEach(header => {
        const value = item?.[header] ?? "";
        const isNumber = typeof value === "number";
        xml += `<Cell ss:StyleID="${styleId}"><Data ss:Type="${isNumber ? "Number" : "String"}">${escapeXml(value)}</Data></Cell>\n`;
      });
      xml += "</Row>\n";
    });
    xml += "</Table></Worksheet></Workbook>";

    const blob = new Blob([xml], { type: "application/vnd.ms-excel;charset=utf-8;" });
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.setAttribute("href", url);
    link.setAttribute("download", `${fileName.replace(/\.xls$/i, "")}.xls`);
    link.style.visibility = "hidden";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);

    await db.addAuditLog("SYSTEM", "OTHER", fileName, "تم تصدير تقرير بصيغة Excel (XLS/Spreadsheet)");
  },

  /**
   * Create a real, multi-page A4 PDF file. Each bounded HTML page is rasterized
   * independently so a long report never becomes one oversized canvas.
   */
  createPDFFile: async (
    title: string,
    columns: string[],
    rows: any[][],
    filename: string,
    meta: ReportPdfMeta = {}
  ): Promise<File> => {
    if (typeof document === "undefined" || typeof window === "undefined") {
      throw new Error("PDF_DOM_UNAVAILABLE");
    }
    const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4", compress: true });
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const margin = 10;
    const maxCanvasWidth = 1600;
    const maxCanvasHeight = 2400;
    const sourceRows = Array.isArray(rows) ? rows : [];
    const chunks: any[][] = [];
    const initialChunkSize = 14;
    if (sourceRows.length === 0) chunks.push([]);
    else for (let i = 0; i < sourceRows.length; i += initialChunkSize) chunks.push(sourceRows.slice(i, i + initialChunkSize));
    let pageCount = 0;
    const invoiceConfig = await db.getSetting("invoice_config") as ReportPrintInvoiceConfig | null;
    const effectiveMeta: ReportPdfMeta = { ...meta, timestampLabel: meta.timestampLabel || "تاريخ التصدير" };
    const resolvedPharmacyName = await resolveReportPharmacyName(effectiveMeta, invoiceConfig);
    const resolvedBranchName = await resolveReportBranchName(effectiveMeta, invoiceConfig);
    effectiveMeta.branchName = effectiveMeta.branchName || resolvedBranchName;
    const reportFooterText = buildReportFooterText(resolvedPharmacyName, effectiveMeta.branchName || '', invoiceConfig?.footerNote);

    const renderChunk = async (chunk: any[][], isFinalChunk = false): Promise<void> => {
      const root = document.createElement("section");
      root.className = "pf-pdf-render-root";
      root.setAttribute("dir", "rtl");
      root.lang = "ar";
      root.style.cssText = "position:fixed;left:-10000px;top:0;width:900px;max-width:900px;min-height:1273px;display:flex;flex-direction:column;background:#fff;color:#17212b;padding:34px;box-sizing:border-box;font-family:Tahoma,Arial,sans-serif;direction:rtl;text-align:right;";
      const identity = buildReportIdentityMarkup(effectiveMeta, invoiceConfig, resolvedPharmacyName, effectiveMeta.timestampLabel || "تاريخ التصدير");
      const header = identity.header + '<h2 class="report-title">' + sanitizeHTML(title) + '</h2>' + identity.metadata;
      const summary = meta.summaryRows?.length
        ? '<section style="margin:0 0 18px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px">' +
          meta.summaryRows.map(([label,value]) => '<div style="border:1px solid #cbd5e1;padding:9px;border-radius:6px"><strong>' + sanitizeHTML(label) + '</strong><div>' + sanitizeHTML(value) + '</div></div>').join('') +
          '</section>'
        : '';
      const head = '<thead><tr>' + columns.map(column => '<th class="' + reportColumnClass(column) + '" style="background:#E6F2F1 !important;background-color:#E6F2F1 !important;color:#0F3D3E !important;font-weight:700 !important;border:1px solid #B8D4D2;border-bottom:2.5px solid #1E4D4D !important;padding:5px 6px;line-height:1.25;white-space:nowrap;text-align:center;opacity:1 !important;">' + sanitizeHTML(column) + '</th>').join('') + '</tr></thead>'; 
      const body = chunk.length
        ? '<tbody>' + chunk.map(row => '<tr>' + columns.map((column, index) => '<td class="' + reportColumnClass(column) + '">' + renderReportCellValue(column, row?.[index] ?? '') + '</td>').join('') + '</tr>').join('') + '</tbody>'
        : '<tbody><tr><td colspan="' + Math.max(columns.length,1) + '" style="text-align:center;padding:30px">لا توجد بيانات مسجلة</td></tr></tbody>';
      const footer = isFinalChunk ? buildReportFooterMarkup(columns, meta.footerRow) : '';
      root.innerHTML = header + summary +
        '<table class="report-table" style="width:100%;border-collapse:collapse;table-layout:fixed;font-size:15px">' + head + body + footer + '</table>' +
        '<footer class="report-footer">' + sanitizeHTML(reportFooterText) + '</footer>'; 
      const style = document.createElement("style");
      style.textContent = buildScopedPdfRenderStyles();
      root.appendChild(style);
      document.body.appendChild(root);
      try {
        if (document.fonts?.ready) await document.fonts.ready;
        const measuredHeight = Math.max(root.scrollHeight, root.getBoundingClientRect().height);
        if (measuredHeight > 1750) {
          root.remove();
          if (chunk.length > 1) {
            const middle = Math.ceil(chunk.length / 2);
            await renderChunk(chunk.slice(0, middle), false);
            await renderChunk(chunk.slice(middle), isFinalChunk);
            return;
          }

          // Split an oversized single record into continuation rows instead
          // of rasterizing a canvas taller than the bounded page viewport.
          const sourceRow = chunk[0] || [];
          const firstHalf: any[] = [];
          const secondHalf: any[] = [];
          let didSplit = false;
          sourceRow.forEach((value: any, index: number) => {
            const characters = Array.from(String(value ?? ""));
            if (characters.length > 1) didSplit = true;
            const middle = Math.ceil(characters.length / 2);
            firstHalf[index] = characters.slice(0, middle).join("");
            secondHalf[index] = characters.slice(middle).join("");
          });
          if (!didSplit) throw new Error("PDF_ROW_EXCEEDS_CANVAS_LIMIT");
          await renderChunk([firstHalf], false);
          await renderChunk([secondHalf], isFinalChunk);
          return;
        }
        const canvas = await html2canvas(root, {
          scale: 1.25, useCORS: true, logging: false, backgroundColor: "#ffffff",
          width: 900, windowWidth: 900, windowHeight: Math.min(Math.max(measuredHeight, 900), 1750)
        });
        if (!canvas.width || !canvas.height || canvas.width > maxCanvasWidth || canvas.height > maxCanvasHeight) {
          throw new Error("PDF_CANVAS_DIMENSIONS_EXCEEDED");
        }
        const image = canvas.toDataURL("image/jpeg", 0.92);
        const availableWidth = pageWidth - margin * 2;
        const availableHeight = pageHeight - margin * 2 - 8;
        const ratio = Math.min(availableWidth / canvas.width, availableHeight / canvas.height);
        const width = canvas.width * ratio;
        const height = canvas.height * ratio;
        if (pageCount > 0) pdf.addPage();
        pdf.addImage(image, "JPEG", (pageWidth - width) / 2, margin, width, height, undefined, "FAST");
        pageCount += 1;
      } finally {
        root.remove();
      }
    };

    for (let index = 0; index < chunks.length; index += 1) await renderChunk(chunks[index]!, index === chunks.length - 1);
    for (let page = 1; page <= pageCount; page += 1) {
      pdf.setPage(page);
      pdf.setFontSize(8);
      pdf.setTextColor(100);
      pdf.text(`Page ${page} of ${pageCount}`, pageWidth / 2, pageHeight - 4, { align: "center" });
    }
    const output = pdf.output("arraybuffer");
    const fileName = (filename.replace(/\.pdf$/i, "") || "report") + ".pdf";
    const file = new File([new Uint8Array(output)], fileName, { type: "application/pdf" });
    const signature = new TextDecoder().decode(await file.slice(0, 5).arrayBuffer());
    if (signature !== "%PDF-") throw new Error("PDF_GENERATION_INVALID_SIGNATURE");
    validatedPdfFiles.add(file);
    await db.addAuditLog("SYSTEM", "OTHER", fileName, "تم إنشاء ملف PDF ثنائي متعدد الصفحات");
    return file;
  },

  /**
   * UI callers should pass a ready File so the native share call remains in
   * the original user-activation path.
   */
  sharePDFFile: async (
    fileOrBuilder: File | (() => Promise<File>),
    title: string
  ): Promise<PdfShareResult> => {
    const file = typeof fileOrBuilder === "function" ? await fileOrBuilder() : fileOrBuilder;
    if (!(file instanceof File) || file.type !== "application/pdf" || !/\.pdf$/i.test(file.name)) {
      throw new Error("INVALID_PDF_FILE");
    }
    // Files returned by createPDFFile are signature-validated and marked before
    // the click handler runs; skip an async read so navigator.share retains activation.
    if (!validatedPdfFiles.has(file)) await validatePdfFile(file);
    const shareNavigator = typeof navigator !== "undefined" ? navigator : undefined;
    if (shareNavigator && typeof shareNavigator.share === "function" &&
        typeof shareNavigator.canShare === "function" &&
        shareNavigator.canShare({ files: [file] })) {
      try {
        await shareNavigator.share({ files: [file], title });
        return { status: "shared" };
      } catch (error) {
        const name = (error as any)?.name;
        if (name === "AbortError") return { status: "cancelled" };
        if (name === "NotAllowedError") {
          downloadPdfFile(file);
          return { status: "downloaded", reason: "USER_ACTIVATION_EXPIRED" };
        }
        throw error;
      }
    }
    downloadPdfFile(file);
    return { status: "downloaded", reason: "FILE_SHARING_UNAVAILABLE" };
  },

  /** Download a validated binary PDF directly without invoking any print UI. */
  downloadPDFFile: async (
    title: string,
    columns: string[],
    rows: any[][],
    filename: string,
    meta: ReportPdfMeta = {}
  ): Promise<File> => {
    const file = await ExportService.createPDFFile(title, columns, rows, filename, meta);
    await validatePdfFile(file);
    downloadPdfFile(file);
    return file;
  },

  /** Print the complete RTL report through an isolated iframe and propagate setup/print errors. */
  printReportDocument: async (
    title: string,
    columns: string[],
    rows: any[][],
    filename: string,
    meta: ReportPdfMeta = {}
  ): Promise<void> => {
    const html = await buildReportPrintHtml(title, columns, rows, filename, meta);
    const frame = document.createElement("iframe");
    frame.setAttribute("title", "Report print document");
    frame.setAttribute("aria-hidden", "true");
    frame.style.position = "fixed";
    frame.style.right = "0";
    frame.style.bottom = "0";
    frame.style.width = "1px";
    frame.style.height = "1px";
    frame.style.border = "0";
    frame.style.opacity = "0";
    frame.style.pointerEvents = "none";
    document.body.appendChild(frame);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        frame.remove();
      };
      const fail = (error: unknown) => {
        cleanup();
        if (settled) return;
        settled = true;
        reject(error);
      };
      const printWhenReady = async () => {
        try {
          const printDocument = frame.contentDocument;
          const printWindow = frame.contentWindow;
          if (!printDocument || !printWindow) throw new Error("PRINT_FRAME_UNAVAILABLE");
          if (printDocument.fonts?.ready) {
            try { await printDocument.fonts.ready; } catch { /* Use system Arabic fonts. */ }
          }
          printWindow.addEventListener("afterprint", cleanup, { once: true });
          printWindow.focus();
          printWindow.print();
          void db.addAuditLog("SYSTEM", "OTHER", filename, "تم تجهيز تقرير حركة الصندوق للطباعة").catch((error) => {
            console.error("[ExportService] Print audit log failed:", error);
          });
          if (!settled) {
            settled = true;
            resolve();
          }
          window.setTimeout(cleanup, 60000);
        } catch (error) {
          fail(error);
        }
      };
      try {
        const printDocument = frame.contentDocument;
        if (!printDocument) throw new Error("PRINT_FRAME_UNAVAILABLE");
        printDocument.open();
        printDocument.write(html);
        printDocument.close();
        if (printDocument.readyState === "complete") {
          void printWhenReady();
        } else {
          frame.addEventListener("load", () => { void printWhenReady(); }, { once: true });
        }
      } catch (error) {
        fail(error);
      }
    });
  },

  /**
   * تصدير PDF للعناصر الرسومية
   */
  exportToPDFFile: async (titleOrElement: string | HTMLElement, columnsOrFilename: string[] | string, rows?: any[][], filename?: string, meta: ReportPdfMeta = {}) => {
    try {
      if (typeof titleOrElement === "string" && Array.isArray(columnsOrFilename)) {
        const html = await buildReportPrintHtml(
          titleOrElement,
          columnsOrFilename,
          Array.isArray(rows) ? rows : [],
          filename || "report_document",
          meta
        );
        const frame = document.createElement("iframe");
        frame.setAttribute("title", "Report print document");
        frame.setAttribute("aria-hidden", "true");
        frame.style.position = "fixed";
        frame.style.right = "0";
        frame.style.bottom = "0";
        frame.style.width = "1px";
        frame.style.height = "1px";
        frame.style.border = "0";
        frame.style.opacity = "0";
        frame.style.pointerEvents = "none";
        document.body.appendChild(frame);

        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          frame.remove();
        };
        try {
          const printDocument = frame.contentDocument;
          const printWindow = frame.contentWindow;
          if (!printDocument || !printWindow) throw new Error("PRINT_FRAME_UNAVAILABLE");
          printDocument.open();
          printDocument.write(html);
          printDocument.close();
          const printAfterReady = async () => {
            try {
              if (printDocument.fonts?.ready) await printDocument.fonts.ready;
            } catch { /* Continue with system Arabic fonts when web fonts are unavailable. */ }
            printWindow.addEventListener("afterprint", cleanup, { once: true });
            printWindow.focus();
            printWindow.print();
            window.setTimeout(cleanup, 60000);
          };
          if (printDocument.readyState === "complete") {
            void printAfterReady();
          } else {
            printWindow.addEventListener("load", () => { void printAfterReady(); }, { once: true });
          }
        } catch (error) {
          cleanup();
          throw error;
        }
        await db.addAuditLog("SYSTEM", "OTHER", filename || "report_document", "تم تجهيز تقرير للطباعة بصيغة PDF");
        return;
      }

      if (
        (typeof titleOrElement === "string" &&
          (titleOrElement.startsWith("#") || titleOrElement.startsWith(".") || document.getElementById(titleOrElement))) ||
        titleOrElement instanceof HTMLElement
      ) {
        const element = titleOrElement instanceof HTMLElement
          ? titleOrElement
          : (document.getElementById(titleOrElement as string) || document.querySelector(titleOrElement as string));
        const elementFilename = typeof columnsOrFilename === "string" ? columnsOrFilename : "report_document";
        if (element) {
          const canvas = await html2canvas(element as HTMLElement, {
            scale: 2, useCORS: true, logging: false, backgroundColor: "#ffffff"
          });
          const imgData = canvas.toDataURL("image/png");
          const pdf = new jsPDF({
            orientation: canvas.width > canvas.height ? "landscape" : "portrait",
            unit: "mm", format: "a4"
          });
          const pdfWidth = pdf.internal.pageSize.getWidth();
          const pdfHeight = (canvas.height * pdfWidth) / canvas.width;
          pdf.addImage(imgData, "PNG", 0, 10, pdfWidth, pdfHeight);
          pdf.save(`${elementFilename}.pdf`);
          await db.addAuditLog("SYSTEM", "OTHER", elementFilename, "تم تصدير التقرير بصيغة PDF بنجاح");
          return;
        }
      }
      throw new Error("UNSUPPORTED_PDF_EXPORT_ARGUMENTS");
    } catch (error) {
      console.error("[ExportService] PDF export error:", error);
      alert("حدث خطأ أثناء تجهيز التقرير للطباعة. يرجى المحاولة مرة أخرى.");
    }
  },
  /**
   * محرك الطباعة الموحد عبر نافذة منبثقة (Popup Print)
   */
  exportToPDF: async (data: any, type: 'SALE' | 'PURCHASE' | 'VOUCHER' | 'REPORT') => {
    const activeTemplate = await PrintTemplateEngine.getActiveTemplate(type);
    const layoutConfig = JSON.parse(activeTemplate.TemplateLayoutJSON || '{}');
    const printWindow = window.open('', '_blank');
    
    if (!printWindow) {
      alert('يرجى السماح بالنوافذ المنبثقة (Popups) لعرض المستند للطباعة.');
      return;
    }
    
    const invoiceConfig = await db.getSetting('invoice_config', {
      pharmacyName: 'PharmaFlow Pro',
      address: 'الموقع غير محدد',
      phone: '-',
      taxNumber: '-',
      footerNote: 'شكراً لتعاملكم معنا'
    });
    
    const refId = data.SaleID || data.invoiceId || data.purchase_id || data.id || 'N/A';
    const date = formatDateEN(data.date || data.Date || Date.now());
    const total = data.finalTotal || data.totalAmount || data.amount || 0;
    const currency = data.currency || CurrencyService.getCurrentCurrencyCode();
    const user = authService.getCurrentUser();
    
    let contentHtml = '';
    
    if (type === 'REPORT') {
      contentHtml = `
        <div style="margin-bottom: 2rem;">
          <h2 style="font-size: 18px; font-weight: 900; border-bottom: 2px solid ${layoutConfig.primaryColor || '#1E4D4D'}; padding-bottom: 8px; margin-bottom: 16px; color: ${layoutConfig.primaryColor || '#1E4D4D'}">تقرير إحصائي: ${sanitizeHTML(data.reportName || 'عام')}</h2>
          <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px;">
             ${(data.summary || []).map((s: any) => `
               <div style="padding: 16px; background: #f8fafa; border-radius: 12px; border: 1px solid #edf2f2;">
                  <p style="font-size: 10px; font-weight: bold; opacity: 0.5; text-transform: uppercase; margin: 0 0 4px 0;">${sanitizeHTML(s.label)}</p>
                  <p style="font-size: 16px; font-weight: 900; margin: 0; color: #1e293b;">${sanitizeHTML(s.value)}</p>
               </div>
             `).join('')}
          </div>
        </div>
        <table style="width: 100%; text-align: right; border-collapse: collapse; margin-top: 16px;">
          <thead>
            <tr style="background-color: #f1f5f5; border-bottom: 2px solid #cbd5e1;">
               ${(data.headers || []).map((h: string) => `<th style="padding: 12px 8px; font-size: 12px; font-weight: 900; color: #334155;">${sanitizeHTML(h)}</th>`).join('')}
            </tr>
          </thead>
          <tbody>
            ${(data.rows || []).map((row: any, idx: number) => `
              <tr style="border-bottom: 1px solid #f1f5f5; background-color: ${idx % 2 === 0 ? '#ffffff' : '#fafcfc'};">
                ${(data.headers || []).map((h: string) => {
                  const keyIndex = data.headers.indexOf(h);
                  const fallbackKey = Object.keys(row)[keyIndex];
                  const fallbackVal = fallbackKey !== undefined ? row[fallbackKey] : '';
                  return `<td style="padding: 12px 8px; font-size: 12px; font-weight: 700; color: #1e293b;">${sanitizeHTML(row[h] || fallbackVal || '')}</td>`;
                }).join('')}
              </tr>
            `).join('')}
          </tbody>
        </table>
      `;
    } else {
      contentHtml = `
        <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin-bottom: 24px; background: #f8fafa; padding: 16px; border-radius: 16px;">
           <div>
              <p style="font-size: 9px; font-weight: 900; opacity: 0.4; text-transform: uppercase; margin: 0;">الطرف الثاني / العميل</p>
              <p style="font-size: 14px; font-weight: 900; margin: 4px 0 0 0;">${sanitizeHTML(data.customerId || data.partnerName || data.name || 'عميل نقدي')}</p>
           </div>
           <div style="text-align: left;">
              <p style="font-size: 9px; font-weight: 900; opacity: 0.4; text-transform: uppercase; margin: 0;">الرقم الضريبي</p>
              <p style="font-size: 14px; font-weight: 900; margin: 4px 0 0 0;">${sanitizeHTML(invoiceConfig.taxNumber)}</p>
           </div>
        </div>
        <table style="width: 100%; text-align: right; border-collapse: collapse; margin-bottom: 32px;">
          <thead>
            <tr style="border-bottom: 2px solid ${layoutConfig.primaryColor || '#1E4D4D'};">
              <th style="padding: 10px 4px; font-size: 12px; font-weight: 900;">الصنف / البيان</th>
              <th style="padding: 10px 4px; text-align: center; font-size: 12px; font-weight: 900;">الكمية</th>
              <th style="padding: 10px 4px; text-align: left; font-size: 12px; font-weight: 900;">المجموع</th>
            </tr>
          </thead>
          <tbody>
            ${(data.items || []).map((it: any) => `
              <tr style="border-bottom: 1px solid #f8fafa;">
                <td style="padding: 12px 4px; font-size: 12px; font-weight: 700;">${sanitizeHTML(it.name)}</td>
                <td style="padding: 12px 4px; text-align: center; font-size: 12px; font-weight: 700;">${sanitizeHTML(it.qty)}</td>
                <td style="padding: 12px 4px; text-align: left; font-size: 12px; font-weight: 900;">${Number(it.sum || 0).toLocaleString()}</td>
              </tr>
            `).join('')}
            ${type === 'VOUCHER' ? `<tr><td colspan="3" style="padding: 24px; text-align: center; font-weight: bold; border: 2px dashed #e2e8f0; border-radius: 12px; margin-top: 16px;">${sanitizeHTML(data.notes || 'لا توجد ملاحظات')}</td></tr>` : ''}
          </tbody>
        </table>
        <div style="display: flex; justify-content: flex-end; padding-top: 16px; border-top: 4px double #e2e8f0;">
          <div style="text-align: left;">
            <p style="font-size: 10px; font-weight: 900; opacity: 0.4; text-transform: uppercase; margin: 0;">الإجمالي النهائي المستحق</p>
            <p style="font-size: 24px; font-weight: 900; color: ${layoutConfig.primaryColor || '#1E4D4D'}; margin: 4px 0 0 0;">${total.toLocaleString()} <span style="font-size: 12px;">${currency}</span></p>
          </div>
        </div>
      `;
    }
    
    const html = `
      <!DOCTYPE html>
      <html dir="${activeTemplate.RTL_Support ? 'rtl' : 'ltr'}" lang="ar">
        <head>
          <meta charset="UTF-8">
          <title>${activeTemplate.TemplateName}_${refId}</title>
          <style>
            @import url('https://fonts.googleapis.com/css2?family=Cairo:wght@400;700;900&display=swap');
            /* إجبار المتصفح على طباعة الألوان والخلفيات */
            * {
              -webkit-print-color-adjust: exact !important;
              print-color-adjust: exact !important;
              color-adjust: exact !important;
            }
            body { font-family: 'Cairo', sans-serif; padding: 30px; background: #ffffff; color: #1e293b; margin: 0; direction: rtl; }
            .print-container { max-width: 750px; margin: 0 auto; border: 1px solid #e2e8f0; padding: 32px; border-radius: 16px; background: #ffffff; }
            .no-print { display: flex; gap: 12px; justify-content: center; margin-top: 30px; }
            button { padding: 12px 28px; border-radius: 14px; font-weight: 900; font-family: 'Cairo', sans-serif; cursor: pointer; border: none; font-size: 14px; box-shadow: 0 4px 12px rgba(0,0,0,0.08); transition: all 0.2s; }
            button:disabled { opacity: 0.5; cursor: not-allowed; }
            /* إعدادات الطباعة الصارمة لمنع الصفحة البيضاء */
            @media print { 
              @page { size: A4; margin: 10mm; }
              body { padding: 0 !important; background: white !important; font-size: 12pt; }
              .no-print { display: none !important; } 
              .print-container { border: none !important; box-shadow: none !important; padding: 0 !important; max-width: 100% !important; border-radius: 0 !important; }
            }
          </style>
        </head>
        <body>
          <div class="print-container">
            <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 24px; border-bottom: 2px solid ${layoutConfig.primaryColor || '#1E4D4D'}; padding-bottom: 16px;">
              <div>
                <h1 style="font-size: 20px; font-weight: 900; color: ${layoutConfig.primaryColor || '#1E4D4D'}; margin: 0 0 4px 0;">${sanitizeHTML(invoiceConfig.pharmacyName)}</h1>
                <p style="font-size: 11px; font-weight: bold; opacity: 0.7; margin: 0 0 2px 0;">${sanitizeHTML(invoiceConfig.address)}</p>
                <p style="font-size: 11px; font-weight: bold; opacity: 0.7; margin: 0;">هاتف: ${sanitizeHTML(invoiceConfig.phone)}</p>
              </div>
              <div style="text-align: left;">
                <h2 style="font-size: 16px; font-weight: 900; margin: 0 0 4px 0; text-transform: uppercase;">${
                  type === 'SALE' ? 'فاتورة مبيعات' : 
                  type === 'PURCHASE' ? 'فاتورة مشتريات' : 
                  type === 'VOUCHER' ? 'سند مالي' : 'تقرير نظام'
                }</h2>
                <p style="font-size: 13px; font-weight: 900; margin: 0 0 2px 0;">#${sanitizeHTML(refId)}</p>
                <p style="font-size: 11px; font-weight: bold; opacity: 0.7; margin: 0;">${date}</p>
              </div>
            </div>
            ${contentHtml}
            <div style="margin-top: 40px; padding-top: 16px; border-top: 1px solid #f1f5f5; text-align: center;">
               <p style="font-size: 11px; font-weight: bold; color: #64748b; font-style: italic; margin: 0 0 8px 0;">${sanitizeHTML(invoiceConfig.footerNote)}</p>
               <div style="opacity: 0.4; font-size: 9px; font-weight: 900; text-transform: uppercase;">Printed by: ${sanitizeHTML(user?.User_Name || 'Unknown')} | Template: ${activeTemplate.TemplateName}</div>
            </div>
          </div>
          <div class="no-print">
             <!-- الزر معطل مبدئياً حتى يتم تحميل الخط -->
             <button id="print-btn" onclick="window.print()" style="background: #1E4D4D; color: white;" disabled>
               جاري تجهيز المستند...
             </button>
             <button onclick="window.close()" style="background: #f1f5f9; color: #64748b; border: 1px solid #e2e8f0;">إغلاق</button>
          </div>
          <!-- سكربت ذكي لانتظار تحميل الخط العربي قبل السماح بالطباعة -->
          <script>
            document.fonts.ready.then(function() {
              const btn = document.getElementById('print-btn');
              btn.disabled = false;
              btn.innerText = 'طباعة المستند 🖨️';
            });
          </script>
        </body>
      </html>
    `;
    
    printWindow.document.open();
    printWindow.document.write(html);
    printWindow.document.close();
    
    await db.addAuditLog(
      'SYSTEM', 
      type === 'REPORT' ? 'OTHER' : type as any, 
      refId, 
      `تم طباعة مستند [${type}] باستخدام قالب [${activeTemplate.TemplateName}] بصيغة PDF/PRINT`
    );
  }
};
