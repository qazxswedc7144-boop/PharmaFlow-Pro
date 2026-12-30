import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SubscriptionHistoryModal } from './SubscriptionHistoryModal';

describe('SubscriptionHistoryModal', () => {
  it('opens as a centered responsive modal titled with the selected tenant name', () => {
    const html = renderToStaticMarkup(
      <SubscriptionHistoryModal
        open
        tenantName="صيدلية ارض الجنتين"
        loading={false}
        error=""
        entries={[]}
        onClose={vi.fn()}
      />,
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('fixed inset-0');
    expect(html).toContain('overflow-y-auto');
    expect(html).toContain('max-h-[calc(100dvh-2rem)]');
    expect(html).toContain('السجل التاريخي لاشتراكات صيدلية ارض الجنتين');
    expect(html).toContain('إغلاق');
  });

  it('does not render the modal while closed', () => {
    const html = renderToStaticMarkup(
      <SubscriptionHistoryModal
        open={false}
        tenantName="صيدلية ارض الجنتين"
        loading={false}
        error=""
        entries={[]}
        onClose={vi.fn()}
      />,
    );
    expect(html).toBe('');
  });
});
