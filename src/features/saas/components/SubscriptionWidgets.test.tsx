import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('SubscriptionBlockadeBackdrop navigation availability', () => {
  it('uses a normal-flow alert banner and does not install a full-screen click-blocking overlay', () => {
    const source = readFileSync(new URL('./SubscriptionWidgets.tsx', import.meta.url), 'utf8');
    const start = source.indexOf('export function SubscriptionBlockadeBackdrop');
    const end = source.indexOf('export function ReviewerSaaSTester', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    const component = source.slice(start, end);
    expect(component).toContain('role="alert"');
    expect(component).toContain('aria-live="polite"');
    expect(component).toContain('className="w-full border-y');
    expect(component).not.toContain('fixed inset-0');
    expect(component).not.toContain('pointer-events-none');
    expect(component).toContain('التقارير والتنقل والإعدادات متاحة');
  });
});
