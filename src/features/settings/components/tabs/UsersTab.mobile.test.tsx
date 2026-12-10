import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('dexie-react-hooks', () => ({ useLiveQuery: vi.fn() }));

import { useLiveQuery } from 'dexie-react-hooks';
import {
  getPasswordInputType,
  shouldShowCashboxField,
  shouldShowFirstUserAddButton,
  shouldShowFloatingAddButton,
  UsersTab,
  PERMISSION_MATRIX_TITLE_CLASS,
  PERMISSION_MATRIX_GRID_CLASS,
  PERMISSION_MATRIX_OPTION_CLASS,
  PERMISSION_MATRIX_CHECKBOX_CLASS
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

  it('applies a centered permission matrix heading and four compact horizontal options', () => {
    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(componentSource).toContain('<h4 className={PERMISSION_MATRIX_TITLE_CLASS}>');
    expect(componentSource).toContain('<div className={PERMISSION_MATRIX_GRID_CLASS}>');
    expect(PERMISSION_MATRIX_TITLE_CLASS).toContain('text-center');
    expect(PERMISSION_MATRIX_TITLE_CLASS).toContain('border-b');
    expect(PERMISSION_MATRIX_GRID_CLASS).toContain('grid-cols-4');
    expect(PERMISSION_MATRIX_OPTION_CLASS).toContain('justify-center');
    expect(PERMISSION_MATRIX_OPTION_CLASS).toContain('whitespace-nowrap');
    expect(PERMISSION_MATRIX_CHECKBOX_CLASS).toContain('h-3.5 w-3.5');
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
