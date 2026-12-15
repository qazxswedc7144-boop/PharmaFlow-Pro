import React from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Settings } from 'lucide-react';
import { SettingsGroupCard } from './SettingsGroupCard';

describe('SettingsGroupCard mobile presentation', () => {
  it('renders compact settings groups as flat full-width rows', () => {
    const group = { id: 'system', title: 'النظام', description: 'إعدادات النظام', icon: Settings, colorClass: 'text-emerald-700 bg-emerald-50' } as any;
    const items = [{
      id: 'general', title: 'عام', description: 'إعدادات عامة', keywords: [],
      icon: Settings, groupId: 'system', component: (() => null) as any
    }] as any;
    const markup = renderToStaticMarkup(
      <SettingsGroupCard group={group} items={items} onSelectSection={() => undefined} isCompact />
    );
    expect(markup).toContain('data-layout="flat"');
    expect(markup).toContain('rounded-none');
    expect(markup).toContain('shadow-none');
    expect(markup).toContain('bg-transparent');
  });
});
