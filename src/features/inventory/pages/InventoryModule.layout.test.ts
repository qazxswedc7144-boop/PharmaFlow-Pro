import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  computeInventoryListHeight,
  INVENTORY_LIST_MIN_HEIGHT
} from './InventoryModule';

describe('computeInventoryListHeight', () => {
  it('extends the virtualized list to the available viewport bottom', () => {
    expect(computeInventoryListHeight({
      listTop: 180,
      viewportBottom: 780,
      containerHeight: 500,
      fallbackHeight: 560
    })).toBe(600);
  });

  it('never collapses to a single 80px row during initial layout measurement', () => {
    expect(computeInventoryListHeight({
      listTop: 700,
      viewportBottom: 780,
      containerHeight: 80,
      fallbackHeight: 560
    })).toBe(INVENTORY_LIST_MIN_HEIGHT);
  });

  it('uses the fallback height when viewport coordinates are unavailable', () => {
    expect(computeInventoryListHeight({
      listTop: Number.NaN,
      viewportBottom: Number.NaN,
      containerHeight: 0,
      fallbackHeight: 560
    })).toBe(560);
  });

  it('does not derive the List height from the stale container offsetHeight', () => {
    const source = readFileSync(new URL('./InventoryModule.tsx', import.meta.url), 'utf8');

    expect(source).toContain('<List direction="rtl"');
    expect(source).not.toContain('containerRef.current?.offsetHeight');
  });
});
