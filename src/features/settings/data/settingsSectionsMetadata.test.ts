import { describe, expect, it } from 'vitest';
import { SETTINGS_SECTIONS, GeneralTab, RegionalSettingsTab, PerformanceTab, DeveloperTab, SubscriptionTab, normalizeSettingsSectionId } from './settingsSectionsMetadata';

const section = (id: string) => SETTINGS_SECTIONS.find((item) => item.id === id);

describe('Settings sections separation', () => {
  it('keeps GeneralTab dedicated to general system settings', () => {
    expect(section('general')?.component).toBe(GeneralTab);
    expect(section('general')?.title).toBe('إعدادات النظام العامة');
  });

  it('merges currency, timezone, date and time into one regional section', () => {
    expect(section('regional')?.component).toBe(RegionalSettingsTab);
    expect(section('regional')?.title).toBe('المنطقة والعملة والتاريخ والوقت');
    expect(section('regional')?.keywords).toEqual(expect.arrayContaining(['عملة', 'منطقة زمنية', 'تاريخ', 'وقت']));
  });

  it('routes Eco Mode and device diagnostics to the dedicated performance component', () => {
    expect(section('performance')?.component).toBe(PerformanceTab);
  });

  it('keeps developer diagnostics separate from performance settings', () => {
    expect(section('developer')?.component).toBe(DeveloperTab);
    expect(section('developer')?.component).not.toBe(PerformanceTab);
  });

  it('keeps subscription and licensing in SubscriptionTab', () => {
    expect(section('subscription')?.component).toBe(SubscriptionTab);
  });

  it('removes the two superseded currency and datetime navigation entries', () => {
    expect(section('currency')).toBeUndefined();
    expect(section('datetime')).toBeUndefined();
  });

  it('does not reuse one component for the general, regional, performance and developer sections', () => {
    const components = ['general', 'regional', 'performance', 'developer'].map((id) => section(id)?.component);
    expect(new Set(components).size).toBe(4);
  });
  it('normalizes legacy currency and datetime route identifiers to the regional section', () => {
    expect(normalizeSettingsSectionId('currency')).toBe('regional');
    expect(normalizeSettingsSectionId('datetime')).toBe('regional');
    expect(normalizeSettingsSectionId('regional')).toBe('regional');
  });

  it('falls back to general for an unknown or empty section identifier', () => {
    expect(normalizeSettingsSectionId('unknown-section')).toBe('general');
    expect(normalizeSettingsSectionId(undefined)).toBe('general');
  });

});
