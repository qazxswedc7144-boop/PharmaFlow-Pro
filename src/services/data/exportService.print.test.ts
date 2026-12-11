import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/core/db", () => ({
  db: {
    getSetting: vi.fn(),
    addAuditLog: vi.fn().mockResolvedValue(undefined)
  }
}));

import { db } from "@/core/db";
import { ExportService, buildReportPrintHtml } from "./exportService";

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

  it("renders an explicit empty-state row when the report has no data", async () => {
    vi.mocked(db.getSetting).mockResolvedValue({ pharmacyName: "PharmaFlow" } as any);
    const html = await buildReportPrintHtml("تقرير فارغ", ["الاسم", "المبلغ"], [], "empty-report");
    expect(html).toContain("لا توجد بيانات مسجلة");
    expect(html).toContain('colspan="2"');
    expect(html).toContain("<thead>");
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
