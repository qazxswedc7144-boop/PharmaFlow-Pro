import { describe, expect, it } from 'vitest';
import { hasNavigationPermission } from './navigationPermissions';

describe('navigation permission feedback', () => {
  const deny = () => false;
  const allow = () => true;

  it('denies a NO_ACCESS user while preserving public navigation entries', () => {
    expect(hasNavigationPermission('sales', deny, deny)).toBe(false);
    expect(hasNavigationPermission('inventory', deny, deny)).toBe(false);
    expect(hasNavigationPermission('dashboard', deny, deny)).toBe(false);
    expect(hasNavigationPermission('login', deny, deny)).toBe(true);
    expect(hasNavigationPermission('403', deny, deny)).toBe(true);
  });

  it('allows only a section with an explicit read permission', () => {
    expect(hasNavigationPermission('sales', (key) => key === 'sales.pos.access', deny)).toBe(true);
    expect(hasNavigationPermission('sales', (key) => key === 'sales.invoice.create', deny)).toBe(false);
  });

  it('defaults unknown routes to deny', () => {
    expect(hasNavigationPermission('unmapped-section', allow, allow)).toBe(false);
  });
});
