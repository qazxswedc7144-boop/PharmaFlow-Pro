import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('dexie-react-hooks', () => ({ useLiveQuery: vi.fn() }));

import { useLiveQuery } from 'dexie-react-hooks';
import {
  getPasswordInputType,
  shouldShowCashboxField,
  shouldShowFirstUserAddButton,
  shouldShowFloatingAddButton,
  UsersTab
} from './UsersTab';

const mockedUseLiveQuery = useLiveQuery as unknown as ReturnType<typeof vi.fn>;

function renderUsers(users: any[]) {
  mockedUseLiveQuery.mockReturnValueOnce(users).mockReturnValueOnce([]).mockReturnValueOnce([]);
  return renderToStaticMarkup(<UsersTab />);
}

describe('UsersTab mobile UX', () => {
  beforeEach(() => mockedUseLiveQuery.mockReset());

  it('renders the centered first-user action and hides the floating action for an empty list', () => {
    const markup = renderUsers([]);
    expect(markup).toContain('إضافة أول مستخدم');
    expect(markup).not.toContain('aria-label="إضافة مستخدم"');
    expect(shouldShowFirstUserAddButton(0)).toBe(true);
    expect(shouldShowFloatingAddButton(0)).toBe(false);
  });

  it('renders the floating action and hides the centered action when users exist', () => {
    const markup = renderUsers([{ id: 'user-1', name: 'موظف تجريبي', username: 'staff', status: 'active', branch: 'الفرع الرئيسي', role: 'كاشير مبيعات' }]);
    expect(markup).toContain('aria-label="إضافة مستخدم"');
    expect(markup).not.toContain('إضافة أول مستخدم');
    expect(shouldShowFirstUserAddButton(1)).toBe(false);
    expect(shouldShowFloatingAddButton(1)).toBe(true);
  });

  it('switches password input between masked and visible modes', () => {
    expect(getPasswordInputType(false)).toBe('password');
    expect(getPasswordInputType(true)).toBe('text');
  });

  it('shows the cashbox selector only for cashbox-related roles', () => {
    expect(shouldShowCashboxField('كاشير مبيعات')).toBe(true);
    expect(shouldShowCashboxField('صيدلي مسؤول')).toBe(true);
    expect(shouldShowCashboxField('مدير نظام')).toBe(false);
  });
});
