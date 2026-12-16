import { describe, expect, it } from 'vitest';
import { formatDateEN, formatDateTimeEN } from './dateFormat';
describe('English date formatting', () => {
  it('formats date-only strings without timezone day shifts', () => {
    expect(formatDateEN('2026-12-17')).toBe('2026/12/17');
    expect(formatDateEN('2026/3/7')).toBe('2026/03/07');
  });
  it('formats Date instances and millisecond timestamps using local calendar fields', () => {
    const date = new Date(2026, 0, 9, 23, 45);
    expect(formatDateEN(date)).toBe('2026/01/09');
    expect(formatDateEN(date.getTime())).toBe('2026/01/09');
  });
  it('validates real calendar dates and leap years', () => {
    expect(formatDateEN('2024-02-29')).toBe('2024/02/29');
    expect(formatDateEN('2025-02-29')).toBe('—');
    expect(formatDateEN('2026-04-31')).toBe('—');
  });
  it('rejects ambiguous locale dates and invalid values', () => {
    expect(formatDateEN('03/04/2026')).toBe('—');
    expect(formatDateEN('not-a-date')).toBe('—');
    expect(formatDateEN(null)).toBe('—');
  });
  it('uses ASCII digits and a 24-hour local date-time format', () => {
    expect(formatDateTimeEN(new Date(2026, 10, 5, 7, 4))).toBe('2026/11/05 07:04');
    expect(formatDateTimeEN('2026-11-05')).toBe('2026/11/05');
    expect(formatDateTimeEN('2026-02-30T12:00:00Z')).toBe('—');
  });
});
