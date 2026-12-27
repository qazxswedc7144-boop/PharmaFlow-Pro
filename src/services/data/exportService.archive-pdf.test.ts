import { describe, expect, it, vi } from 'vitest';
vi.mock('@/core/db', () => ({ db: { getSetting: vi.fn(), branches: { get: vi.fn() } } }));
vi.mock('@/store/authStore', () => ({ useAuthStore: { getState: () => ({ branchId: 'BR-01', user: { branchId: 'BR-01' } }) } }));
vi.mock('@features/auth/services/authService', () => ({ authService: { getCurrentUser: () => ({ branchId: 'BR-01' }) } }));
import { db } from '@/core/db';
import { buildReportPrintHtml } from './exportService';

describe('archive PDF HTML layout', () => {
  it('centers archive columns, vertically aligns Arabic text, resolves active pharmacy/branch identity, and merges totals', async () => {
    vi.mocked(db.getSetting).mockResolvedValue({ pharmacyName: 'صيدلية الاختبار', footerNote: 'شكراً لكم' } as any);
    vi.mocked(db.branches.get).mockResolvedValue({ id: 'BR-01', name: 'فرع صنعاء' } as any);
    const html = await buildReportPrintHtml(
      'أرشيف المبيعات',
      ['العميل', 'رقم الفاتورة', 'نوع المستند', 'المبلغ', 'التاريخ', 'حالة الدفع', 'طريقة الدفع'],
      [['عميل الاختبار', 'SAL-1', 'مبيعات', '1,000 YER', '2026/12/27', 'مسدد', 'نقدي']],
      'sales-archive',
      { footerRow: ['الإجمالي حسب العملة', '', '', '1,000 YER', '', '', ''], recordCount: 1 }
    );
    expect(html).toContain('vertical-align: middle');
    expect(html).toContain('line-height: 1.45');
    expect(html).toContain('text-align: center');
    expect(html).toContain('class="name-column"');
    expect(html).toContain('class="compact-column"');
    expect(html).toContain('صيدلية الاختبار');
    expect(html).toContain('فرع صنعاء');
    expect(html).toContain('<bdi dir="ltr">1,000 YER</bdi>');
    expect(html).toContain('<td colspan="3">الإجمالي حسب العملة</td>');
    expect(html).toContain('<td class="amount-column"><bdi dir="ltr">1,000 YER</bdi></td>');
    expect(html).toContain('<td colspan="3"></td>');
    expect(html).toContain('صيدلية الاختبار — فرع صنعاء');
  });
});
