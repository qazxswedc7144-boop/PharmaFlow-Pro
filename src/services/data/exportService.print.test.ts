import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/core/db", () => ({
  db: {
    getSetting: vi.fn()
  }
}));

import { db } from "@/core/db";
import { buildReportPrintHtml } from "./exportService";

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
  });
});
