vi.mock("html2canvas", () => ({
  default: vi.fn(async () => ({
    width: 900,
    height: 900,
    toDataURL: () => "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD6pooooA//2Q=="
  }))
}));
import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/core/db", () => ({
  db: {
    getSetting: vi.fn(),
    addAuditLog: vi.fn().mockResolvedValue(undefined)
  }
}));

import { db } from "@/core/db";
import { ExportService, buildReportPrintHtml, buildScopedPdfRenderStyles, resolveReportPharmacyName } from "./exportService";
import html2canvas from "html2canvas";
import { formatDateEN, formatDateTimeEN } from "@/utils/dateFormat";
const countPdfPagesFromBytes = (bytes: Uint8Array): number => {
  const source = new TextDecoder("latin1").decode(bytes);
  return (source.match(/\/Type\s*\/Page\b/g) || []).length;
};

const stubPdfDomEnvironment = () => {
  const click = vi.fn();
  const documentStub: any = {
    createElement: vi.fn(() => {
      let html = "";
      const element: any = {
        style: {},
        setAttribute: vi.fn(),
        children: [] as any[],
        appendChild: vi.fn(function(this: any, child: any) { this.children.push(child); }),
        remove: vi.fn(),
        click,
        get innerHTML() { return html; },
        set innerHTML(value: string) { html = value; },
        get scrollHeight() { return Math.ceil(html.length / 4); },
        getBoundingClientRect() { return { height: this.scrollHeight }; }
      };
      return element;
    }),
    body: { appendChild: vi.fn() },
    fonts: { ready: Promise.resolve() }
  };
  vi.stubGlobal("document", documentStub);
  vi.stubGlobal("window", { setTimeout: vi.fn() });
  return { click, documentStub };
};


describe("report print document", () => {
  it("does not retain the global selector that hides the report root", async () => {
    const indexHtml = await readFile(new URL("../../../index.html", import.meta.url), "utf8");
    expect(indexHtml).not.toContain("#root > div > div:not(.print-container)");
  });

  it("builds an Arabic RTL report with pharmacy identity, table data, and escaped content", async () => {
    vi.mocked(db.getSetting).mockResolvedValue({
      pharmacyName: "صيدلية النور",
      address: "شارع الجمهورية",
      phone: "777123456",
      taxNumber: "TAX-001",
      footerNote: "شكراً لكم"
    } as any);

    const html = await buildReportPrintHtml(
      '<img src=x onerror=alert(1)> تقرير',
      ["اسم الصنف", "الكمية"],
      [["دواء <script>alert(1)</script>", 4]],
      "print-regression"
    );

    expect(html).toContain('dir="rtl"');
    expect(html).toContain("صيدلية النور");
    expect(html).toContain("شارع الجمهورية");
    expect(html).toContain("777123456");
    expect(html).toContain("TAX-001");
    expect(html).toContain("تقرير");
    expect(html).toContain("اسم الصنف");
    expect(html).toContain("الكمية");
    expect(html).toContain("دواء &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("<thead>");
    expect(html).toContain("<tbody>");
    expect(html).toContain("break-inside: avoid");
    expect(html).not.toContain("اتجاه المستند: RTL");
  });

  it("renders the unified light mint-teal header, totals footer, and compact report metadata", async () => {
    vi.mocked(db.getSetting).mockResolvedValueOnce({
      pharmacyName: "صيدلية الإعدادات",
      address: "",
      phone: "",
      taxNumber: "",
      footerNote: ""
    } as any);
    const html = await buildReportPrintHtml("تقرير الأرشيف", ["البيان", "المبلغ"], [["فاتورة", "100 YER"]], "archive", {
      recordCount: 1,
      startDate: "2026/01/01",
      endDate: "2026/12/17",
      printedAt: "2026/12/17 10:00",
      footerRow: ["الإجمالي", "100 YER"]
    });
    expect(html).toContain("صيدلية الإعدادات");
    expect(html).toContain("th { background: #E6F2F1 !important; background-color: #E6F2F1 !important; color: #0F3D3E !important; font-weight: 700 !important; border: 1px solid #B8D4D2; border-bottom: 2.5px solid #1E4D4D !important; opacity: 1 !important; }");
    expect(html).toContain("tfoot .summary-row { background: #edf5f5; color: #1E4D4D; font-weight: 700; }");
    expect(html).toContain("tfoot td { background: #edf5f5; color: #1E4D4D; font-weight: 700; border-top: 2px solid #1E4D4D; }");
    expect(html).toContain("عدد السجلات: 1");
    expect(html).toContain("الفترة: 2026/01/01 إلى 2026/12/17");
    expect(html).toContain("تاريخ الطباعة: 2026/12/17 10:00");
    expect(html).toContain('<tfoot><tr class="summary-row">');
  });

  it("resolves pharmacy identity by priority and uses it in rasterized PDFs", async () => {
    expect(await resolveReportPharmacyName(
      { pharmacyName: "  اسم من البيانات  " },
      { pharmacyName: "اسم الإعدادات" }
    )).toBe("اسم من البيانات");
    expect(await resolveReportPharmacyName({}, { pharmacyName: "  اسم الإعدادات  " })).toBe("اسم الإعدادات");
    expect(await resolveReportPharmacyName({}, null)).toBe("PharmaFlow Pro");

    vi.mocked(db.getSetting).mockResolvedValueOnce({ pharmacyName: "اسم من قاعدة الإعدادات" } as any);
    expect(await resolveReportPharmacyName()).toBe("اسم من قاعدة الإعدادات");
    expect(db.getSetting).toHaveBeenCalledWith("invoice_config");

    stubPdfDomEnvironment();
    vi.mocked(html2canvas).mockClear();
    vi.mocked(db.getSetting).mockResolvedValueOnce({ pharmacyName: "صيدلية PDF" } as any);
    await ExportService.createPDFFile("تقرير", ["البيان"], [["قيمة"]], "pharmacy-name");
    const renderedHtml = (vi.mocked(html2canvas).mock.calls[0]?.[0] as any)?.innerHTML || "";
    expect(renderedHtml).toContain("صيدلية PDF");
    const renderedRoot = vi.mocked(html2canvas).mock.calls[0]?.[0] as any;
    const styleText = renderedRoot?.children?.find((child: any) => typeof child.textContent === "string")?.textContent || "";
    expect(styleText).toContain("background: #edf5f5");
    expect(styleText).toContain("color: #1E4D4D");
  });

  it("renders an explicit empty-state row when the report has no data", async () => {
    vi.mocked(db.getSetting).mockResolvedValue({ pharmacyName: "PharmaFlow" } as any);
    const html = await buildReportPrintHtml("تقرير فارغ", ["الاسم", "المبلغ"], [], "empty-report");
    expect(html).toContain("لا توجد بيانات مسجلة");
    expect(html).toContain('colspan="2"');
    expect(html).toContain("<thead>");
  });
  it('escapes optional pharmacy metadata and prints a footer row in the HTML report', async () => {
    vi.mocked(db.getSetting).mockResolvedValue({ pharmacyName: 'Default Pharmacy' } as any);
    const html = await buildReportPrintHtml('Report', ['Name', 'Amount'], [['Item', 10]], 'report', {
      pharmacyName: '<Trusted Pharmacy>', printedAt: '2026/12/17 10:15', footerRow: ['Total', '10']
    });
    expect(html).toContain('&lt;Trusted Pharmacy&gt;');
    expect(html).toContain('2026/12/17 10:15');
    expect(html).toContain('<tfoot><tr class="summary-row">');
    expect(html).toContain('<td colspan="1">Total</td><td class="amount-column"><bdi dir="ltr">10</bdi></td>');
  });

});

function stubDownloadEnvironment() {
  const downloads: Array<{ blob: Blob; filename: string }> = [];
  const timers: Array<{ callback: () => void; delay: number }> = [];
  const createdBlobs: Blob[] = [];
  const anchor: any = {
    style: {},
    setAttribute: vi.fn(function(this: any, name: string, value: string) {
      if (name === "download") this.download = value;
    }),
    click: vi.fn(function(this: any) {
      downloads.push({ blob: createdBlobs[createdBlobs.length - 1]!, filename: this.download });
    }),
    download: ""
  };
  vi.stubGlobal("document", {
    createElement: vi.fn(() => anchor),
    body: { appendChild: vi.fn(), removeChild: vi.fn() }
  });
  vi.stubGlobal("window", {
    alert: vi.fn(),
    setTimeout: vi.fn((callback: () => void, delay: number) => {
      timers.push({ callback, delay });
      return 1;
    })
  });
  vi.stubGlobal("URL", {
    createObjectURL: vi.fn(() => "blob:unit-test"),
    revokeObjectURL: vi.fn()
  });
  const NativeBlob = globalThis.Blob;
  vi.stubGlobal("Blob", class extends NativeBlob {
    constructor(parts: BlobPart[], options?: BlobPropertyBag) {
      super(parts, options);
      createdBlobs.push(this);
    }
  });
  return { downloads, timers, anchor };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("CSV and Excel empty-data exports", () => {
  it("exports CSV data and preserves Arabic headers and UTF-8 BOM", async () => {
    const env = stubDownloadEnvironment();
    await ExportService.exportToCSV([{ الاسم: "دواء", الكمية: 3 }], "items", ["الاسم", "الكمية"]);
    expect(env.downloads[0]!.filename).toBe("items.csv");
    const content = await env.downloads[0]!.blob.text();
    const bytes = new Uint8Array(await env.downloads[0]!.blob.arrayBuffer());
    expect(content).toContain("الاسم");
    expect(content).toContain("دواء");
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xEF, 0xBB, 0xBF]);
    expect(env.timers[0]!.delay).toBe(1000);
  });

  it("exports header-only CSV when data is empty and alerts when both data and headers are empty", async () => {
    const env = stubDownloadEnvironment();
    await ExportService.exportToCSV([], "empty", ["الاسم", "الإجمالي"]);
    expect(env.downloads[0]!.filename).toBe("empty.csv");
    expect(await env.downloads[0]!.blob.text()).toContain("الإجمالي");
    await ExportService.exportToCSV([], "no-columns");
    expect(window.alert).toHaveBeenCalledWith("لا توجد بيانات متاحة للتصدير حالياً");
  });

  it("exports Excel data and header-only Excel when rows are empty", async () => {
    const env = stubDownloadEnvironment();
    await ExportService.exportToExcel([{ الاسم: "مورد" }], "aging", ["الاسم"]);
    expect(env.downloads[0]!.filename).toBe("aging.xls");
    expect(await env.downloads[0]!.blob.text()).toContain("مورد");
    await ExportService.exportToExcel([], "empty-aging", ["الاسم", "الإجمالي"]);
    expect(env.downloads[1]!.filename).toBe("empty-aging.xls");
    expect(await env.downloads[1]!.blob.text()).toContain("الإجمالي");
    expect(env.timers.every(timer => timer.delay === 1000)).toBe(true);
  });

  it("alerts instead of silently returning when Excel has no rows or headers", async () => {
    stubDownloadEnvironment();
    await ExportService.exportToExcel([], "no-columns");
    expect(window.alert).toHaveBeenCalledWith("لا توجد بيانات متاحة للتصدير حالياً");
  });
});


describe("real PDF file generation and sharing", () => {
  it("creates a genuine multi-page Arabic RTL PDF with a valid binary signature", async () => {
    stubPdfDomEnvironment();
    vi.mocked(html2canvas).mockClear();
    const rows = Array.from({ length: 29 }, (_, index) => [`صنف عربي ${index + 1}`, index + 1]);
    const file = await ExportService.createPDFFile(
      "تقرير المخزون",
      ["اسم الصنف", "الكمية"],
      rows,
      "inventory-report",
      { startDate: "2026-01-01", endDate: "2026-01-31", branchName: "الفرع الرئيسي", currency: "YER" }
    );
    expect(file.name).toBe("inventory-report.pdf");
    expect(file.type).toBe("application/pdf");
    expect(new TextDecoder().decode(await file.slice(0, 5).arrayBuffer())).toBe("%PDF-");
    const pdfBytes = new Uint8Array(await file.arrayBuffer());
    expect(countPdfPagesFromBytes(pdfBytes)).toBe(3);
    expect(html2canvas).toHaveBeenCalledTimes(3);
  });

  it("splits a single oversized row across real PDF pages without exceeding the canvas height cap", async () => {
    stubPdfDomEnvironment();
    const defaultCanvasRenderer = vi.mocked(html2canvas).getMockImplementation();
    vi.mocked(html2canvas).mockImplementation(async (element: any) => {
      const canvas = await defaultCanvasRenderer?.(element);
      return { ...canvas, height: Math.max(1, element.scrollHeight) } as any;
    });
    const longValue = "سجل طويل ".repeat(2400);
    const file = await ExportService.createPDFFile("تقرير الصف الطويل", ["البيان"], [[longValue]], "long-row");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const pages = countPdfPagesFromBytes(bytes);
    expect(pages).toBeGreaterThan(1);
    expect(pages).toBe(vi.mocked(html2canvas).mock.calls.length);
    for (const [element] of vi.mocked(html2canvas).mock.calls) {
      expect((element as any).scrollHeight).toBeLessThanOrEqual(1750);
    }
  });

  it("creates a valid PDF for an empty report", async () => {
    stubPdfDomEnvironment();
    const file = await ExportService.createPDFFile("تقرير فارغ", ["البيان"], [], "empty");
    expect(file.type).toBe("application/pdf");
    expect(new TextDecoder().decode(await file.slice(0, 5).arrayBuffer())).toBe("%PDF-");
    expect(html2canvas).toHaveBeenCalled();
  });

  it("shares a prebuilt PDF file and treats AbortError as cancellation without downloading", async () => {
    const dom = stubPdfDomEnvironment();
    const file = await ExportService.createPDFFile("تقرير", ["البيان"], [["قيمة"]], "share-ready");
    const share = vi.fn().mockRejectedValue(Object.assign(new Error("cancelled"), { name: "AbortError" }));
    vi.stubGlobal("navigator", { share, canShare: vi.fn(() => true) });
    const result = await ExportService.sharePDFFile(file, "تقرير");
    expect(result).toEqual({ status: "cancelled" });
    expect(share).toHaveBeenCalledWith({ files: [file], title: "تقرير" });
    expect(dom.click).not.toHaveBeenCalled();
  });

  it("downloads the genuine PDF when file sharing is unsupported or user activation expires", async () => {
    const dom = stubPdfDomEnvironment();
    const file = await ExportService.createPDFFile("تقرير", ["البيان"], [["قيمة"]], "fallback");
    const click = dom.click;
    vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:pdf"), revokeObjectURL: vi.fn() });
    vi.stubGlobal("navigator", {});
    const unsupported = await ExportService.sharePDFFile(file, "تقرير");
    expect(unsupported).toEqual({ status: "downloaded", reason: "FILE_SHARING_UNAVAILABLE" });
    expect(click).toHaveBeenCalledTimes(1);

    click.mockClear();
    vi.stubGlobal("navigator", {
      share: vi.fn().mockRejectedValue(Object.assign(new Error("activation expired"), { name: "NotAllowedError" })),
      canShare: vi.fn(() => true)
    });
    const expired = await ExportService.sharePDFFile(file, "تقرير");
    expect(expired).toEqual({ status: "downloaded", reason: "USER_ACTIVATION_EXPIRED" });
    expect(click).toHaveBeenCalledTimes(1);
  });
  it('formats dates in English using strict calendar validation', () => {
    expect(formatDateEN('2024-02-29')).toBe('2024/02/29');
    expect(formatDateEN('2025-02-29')).toBe('—');
    expect(formatDateTimeEN(new Date(2026, 11, 17, 9, 5))).toBe('2026/12/17 09:05');
  });

  it('renders the archive footer row on the final actual PDF page only', async () => {
    stubPdfDomEnvironment();
    vi.mocked(html2canvas).mockClear();
    const rows = Array.from({ length: 29 }, (_, index) => [`row-${index + 1}`]);
    await ExportService.createPDFFile('Archive', ['Name'], rows, 'archive-footer', { footerRow: ['TOTAL'] });
    const renderedPages = vi.mocked(html2canvas).mock.calls.map(([element]) => (element as any).innerHTML as string);
    expect(renderedPages.length).toBe(3);
    expect(renderedPages.filter(html => html.includes('<tfoot>'))).toHaveLength(1);
    expect(renderedPages[renderedPages.length - 1]).toContain('<tfoot>');
    expect(renderedPages[0]).not.toContain('<tfoot>');
    expect(renderedPages[1]).not.toContain('<tfoot>');
  });

});


describe("cash report PDF export and print safety", () => {
  it("uses high-contrast inline and important header styles in rasterized PDF output", async () => {
    stubPdfDomEnvironment();
    vi.mocked(db.getSetting).mockResolvedValueOnce({ pharmacyName: "صيدلية الاختبار" } as any);
    vi.mocked(html2canvas).mockClear();
    const file = await ExportService.createPDFFile(
      "أرشيف المبيعات",
      ["العميل", "رقم الفاتورة", "المبلغ"],
      [["عميل الاختبار", "SAL-1", "100 YER"]],
      "sales-archive",
      { branchName: "فرع PDF", footerRow: ["الإجمالي حسب العملة", "", "100 YER"] }
    );
    const root = vi.mocked(html2canvas).mock.calls[0]?.[0] as any;
    expect(root?.innerHTML).toContain('style="background:#E6F2F1 !important;background-color:#E6F2F1 !important;color:#0F3D3E !important;font-weight:700 !important;border:1px solid #B8D4D2;border-bottom:2.5px solid #1E4D4D !important;padding:5px 6px;line-height:1.25;white-space:nowrap;text-align:center;opacity:1 !important;"');
    expect(root?.innerHTML).toContain('class="name-column"');
    expect(root?.innerHTML).toContain('class="compact-column"');
    expect(root?.innerHTML).toContain('<td colspan="2">الإجمالي حسب العملة</td>');
    expect(root?.innerHTML).toContain('<bdi dir="ltr">100 YER</bdi>');
    expect(root?.innerHTML).toContain("صيدلية الاختبار");
    expect(root?.innerHTML).toContain("فرع PDF");
    expect(root?.style?.cssText).toContain("min-height:1273px");
    expect(root?.style?.cssText).toContain("display:flex");
    const styleText = root?.children?.find((child: any) => typeof child.textContent === "string")?.textContent || "";
    expect(styleText).toContain("color: #0F3D3E !important");
    expect(styleText).toContain("background-color: #E6F2F1 !important");
    expect(styleText).toContain("border-bottom: 2.5px solid #1E4D4D !important");
    expect(styleText).toContain("vertical-align: middle");
    expect(styleText).toContain("margin-top: auto");
    expect(file.type).toBe("application/pdf");
    const exportSource = await readFile(new URL("./exportService.ts", import.meta.url), "utf8");
    expect(exportSource).toContain('pdf.text(`Page ${page} of ${pageCount}`');
  });

  it("downloads a valid Arabic-named PDF through an anchor without invoking print", async () => {
    const file = new File(["%PDF-1.4 test"], "تقرير_حركة_الصندوق_مدير.pdf", { type: "application/pdf" });
    const click = vi.fn();
    const anchor: any = { style: {}, href: "", download: "", click, remove: vi.fn(), setAttribute: vi.fn() };
    vi.stubGlobal("document", { createElement: vi.fn(() => anchor), body: { appendChild: vi.fn() } });
    const print = vi.fn();
    vi.stubGlobal("window", { print, setTimeout: vi.fn() });
    vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:cash-report"), revokeObjectURL: vi.fn() });
    const create = vi.spyOn(ExportService, "createPDFFile").mockResolvedValue(file);
    const result = await ExportService.downloadPDFFile("تقرير", ["البيان"], [["قيمة"]], "تقرير_حركة_الصندوق");
    expect(result).toBe(file);
    expect(create).toHaveBeenCalledWith("تقرير", ["البيان"], [["قيمة"]], "تقرير_حركة_الصندوق", {});
    expect(anchor.download).toBe("تقرير_حركة_الصندوق_مدير.pdf");
    expect(click).toHaveBeenCalledOnce();
    expect(print).not.toHaveBeenCalled();
    create.mockRestore();
  });

  it("keeps the print iframe isolated and preserves legacy export error swallowing by default", async () => {
    const source = await readFile(new URL("./exportService.ts", import.meta.url), "utf8");
    const printStart = source.indexOf("printReportDocument: async");
    const legacyStart = source.indexOf("exportToPDFFile: async");
    const legacyEnd = source.indexOf("محرك الطباعة الموحد عبر نافذة منبثقة", legacyStart);
    const printMethod = source.slice(printStart, legacyStart);
    const legacyMethod = source.slice(legacyStart, legacyEnd);
    expect(printMethod).toContain("buildReportPrintHtml(title, columns, rows, filename, meta)");
    expect(printMethod).toContain("printDocument.write(html)");
    expect(printMethod).toContain("reject(error)");
    expect(printMethod).toContain("printWindow.print()");
    expect(legacyMethod).toContain("catch (error)");
    expect(legacyMethod).toContain("alert(");
  });

  it("keeps direct download separate from print and validates the created PDF", async () => {
    const source = await readFile(new URL("./exportService.ts", import.meta.url), "utf8");
    const start = source.indexOf("downloadPDFFile: async");
    const end = source.indexOf("/** Print the complete", start);
    const method = source.slice(start, end);
    expect(method).toContain("ExportService.createPDFFile");
    expect(method).toContain("validatePdfFile(file)");
    expect(method).toContain("downloadPdfFile(file)");
    expect(method).not.toContain("window.print()");
    expect(method).not.toContain("iframe");
  });

  it("writes the full RTL report into the print iframe and propagates iframe print failures", async () => {
    vi.mocked(db.getSetting).mockResolvedValueOnce({ pharmacyName: "صيدلية الاختبار", address: "العنوان" } as any);
    const write = vi.fn();
    const frameDocument: any = {
      readyState: "complete",
      fonts: { ready: Promise.resolve() },
      open: vi.fn(),
      write,
      close: vi.fn()
    };
    const print = vi.fn(() => { throw new Error("PRINT_TEST_FAILURE"); });
    const frameWindow: any = { addEventListener: vi.fn(), focus: vi.fn(), print };
    const frame: any = {
      style: {},
      contentDocument: frameDocument,
      contentWindow: frameWindow,
      setAttribute: vi.fn(),
      remove: vi.fn(),
      addEventListener: vi.fn()
    };
    vi.stubGlobal("document", { createElement: vi.fn(() => frame), body: { appendChild: vi.fn() } });
    vi.stubGlobal("window", { setTimeout: vi.fn() });

    await expect(ExportService.printReportDocument("تقرير حركة الصندوق", ["البيان"], [["حركة"]], "تقرير_حركة_الصندوق"))
      .rejects.toThrow("PRINT_TEST_FAILURE");
    expect(write).toHaveBeenCalledWith(expect.stringContaining('<html lang="ar" dir="rtl">'));
    expect(write).toHaveBeenCalledWith(expect.stringContaining("صيدلية الاختبار"));
    expect(write).toHaveBeenCalledWith(expect.stringContaining("حركة"));
    expect(print).toHaveBeenCalledOnce();
    expect(frame.remove).toHaveBeenCalledOnce();
  });

  it('renders matching branch and user metadata with address/phone fallback and path-specific timestamp labels', async () => {
    vi.mocked(db.getSetting).mockResolvedValueOnce({
      pharmacyName: 'صيدلية الاختبار', address: 'العنوان من الإعدادات', phone: '70000000',
      taxNumber: '', footerNote: ''
    } as any);
    const printHtml = await buildReportPrintHtml('تقرير الصندوق', ['التاريخ'], [['2026/12/20']], 'cash-report', {
      branchName: 'فرع صنعاء', branchAddress: 'عنوان الفرع', branchPhone: '71111111',
      userName: 'مدير الفرع', userRole: 'مدير', cashboxName: 'الصندوق الرئيسي', recordCount: 1,
      printedAt: '2026/12/20 10:00'
    });
    for (const value of ['صيدلية الاختبار', 'فرع صنعاء', 'عنوان الفرع', '71111111', 'مدير الفرع', 'مدير', 'الصندوق الرئيسي', 'تاريخ الطباعة: 2026/12/20 10:00']) {
      expect(printHtml).toContain(value);
    }
    expect(printHtml).not.toContain('العنوان من الإعدادات');
    expect(printHtml).not.toContain('70000000');

    stubPdfDomEnvironment();
    vi.mocked(html2canvas).mockClear();
    vi.mocked(db.getSetting).mockClear();
    vi.mocked(db.getSetting).mockResolvedValueOnce({
      pharmacyName: 'صيدلية PDF', address: 'عنوان الإعدادات', phone: '72222222',
      taxNumber: '', footerNote: ''
    } as any);
    await ExportService.createPDFFile('تقرير الصندوق', ['التاريخ'], [['2026/12/20']], 'cash-report', {
      branchName: 'فرع عدن', userName: 'محاسب', userRole: 'محاسب', cashboxName: 'صندوق المبيعات', recordCount: 1
    });
    const root = vi.mocked(html2canvas).mock.calls[0]?.[0] as any;
    const html = root?.innerHTML || '';
    for (const value of ['فرع عدن', 'عنوان الإعدادات', '72222222', 'محاسب', 'صندوق المبيعات', 'تاريخ التصدير']) expect(html).toContain(value);
    expect(html.match(/عنوان الإعدادات/g)).toHaveLength(1);
    expect(html.match(/72222222/g)).toHaveLength(1);
    expect(db.getSetting).toHaveBeenCalledTimes(1);
  });

});
describe("scoped PDF rasterization styles", () => {
  it("keeps every render selector inside the off-screen PDF root", () => {
    const styles = buildScopedPdfRenderStyles();
    const selectors = styles.split("}").map(rule => rule.split("{")[0]?.trim()).filter((selector): selector is string => Boolean(selector));
    expect(selectors.every(selector =>
      selector.split(",").every(part => part.trim().startsWith(".pf-pdf-render-root"))
    )).toBe(true);
    expect(styles).toContain(".pf-pdf-render-root .report-table thead th {");
    expect(styles).toContain(".pf-pdf-render-root .report-table tfoot tr.summary-row td {");
    expect(styles).not.toMatch(/(^|,)\s*(?:html|body|table|thead|tr|th|td)\b/m);
    expect(styles).not.toContain("@media screen");
    expect(styles).not.toContain("html, body");
  });
});
