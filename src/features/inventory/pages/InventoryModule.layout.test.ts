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
  it('keeps the inventory app shell fixed-height without changing the sales and purchases shell', () => {
    const appSource = readFileSync(new URL('../../../app/App.tsx', import.meta.url), 'utf8');
    const mainStart = appSource.indexOf('<main ref={mainContentRef}');
    const mainEnd = appSource.indexOf('</main>', mainStart);
    const mainSource = appSource.slice(mainStart, mainEnd);
    const inventoryBranch = mainSource.slice(mainSource.indexOf("currentView === 'inventory'"), mainSource.indexOf(": 'overflow-y-auto", mainSource.indexOf("currentView === 'inventory'")));
    const innerInventoryBranch = mainSource.slice(mainSource.indexOf("currentView === 'inventory'", mainSource.indexOf('</main>') === -1 ? 0 : 0));

    expect(inventoryBranch).toContain('h-full overflow-hidden p-0 w-full flex flex-col bg-[#F8FAFA]');
    expect(mainSource).toContain('h-full flex-1 min-h-0 flex flex-col overflow-hidden box-border');
    expect(mainSource).toContain("['sales', 'purchases'].includes(currentView)");
    expect(mainSource).toContain("'h-full overflow-hidden p-0 w-full max-w-7xl mx-auto flex flex-col bg-white'");
    expect(innerInventoryBranch).toContain("case 'inventory': return <InventoryModule");
  });

  it('keeps ProductLedgerPage scrolling inside its own bounded viewport', () => {
    const source = readFileSync(new URL('./InventoryModule.tsx', import.meta.url), 'utf8');
    const ledgerStart = source.indexOf('if (selectedLedgerProduct)');
    const ledgerEnd = source.indexOf('\n  return (', ledgerStart);
    const ledgerBranch = source.slice(ledgerStart, ledgerEnd);

    expect(ledgerBranch).toContain('className="h-full min-h-0 w-full overflow-y-auto custom-scrollbar overscroll-contain"');
    expect(ledgerBranch).toContain('<ProductLedgerPage');
    expect(source).toContain('flex flex-col h-full min-h-0 overflow-hidden bg-[#F8FAFA] font-cairo w-full relative');
    expect(source).toContain('<List direction="rtl"');
    expect(source).toContain('new ResizeObserver(scheduleUpdate)');
  });

});
