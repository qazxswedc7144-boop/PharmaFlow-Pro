import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExportService } from '@/services/data/exportService';
import {
  createReportPdfShareController,
  scheduleDebouncedReportPdfPreparation
} from './reportPdfShare';

vi.mock('@/services/data/exportService', () => ({
  ExportService: {
    createPDFFile: vi.fn(),
    sharePDFFile: vi.fn()
  }
}));

const makeInput = (overrides: Record<string, any> = {}) => ({
  title: 'تقرير تجريبي',
  columns: ['الصنف', 'الكمية'],
  rows: [['دواء', 4]],
  filename: 'sample-report',
  meta: { startDate: '2026-01-01', endDate: '2026-01-31', currency: 'YER' },
  scopeKey: JSON.stringify({ tenantId: 'tenant-A', branchId: 'branch-A', search: 'دواء' }),
  addToast: vi.fn(),
  ...overrides
});

describe('report PDF share controller', () => {
  beforeEach(() => vi.clearAllMocks());

  it('prepares a real PDF through ExportService and shares the prepared file', async () => {
    const file = new File(['%PDF-1.7'], 'sample-report.pdf', { type: 'application/pdf' });
    vi.mocked(ExportService.createPDFFile).mockResolvedValue(file);
    vi.mocked(ExportService.sharePDFFile).mockResolvedValue({ status: 'shared' });
    const input = makeInput();
    const controller = createReportPdfShareController(input);
    await controller.prepare();
    await expect(controller.share()).resolves.toEqual({ status: 'shared' });
    expect(ExportService.createPDFFile).toHaveBeenCalledWith(
      input.title, input.columns, input.rows, input.filename, input.meta
    );
    expect(ExportService.sharePDFFile).toHaveBeenCalledWith(file, input.title);
    expect(input.addToast).toHaveBeenCalledWith('تمت مشاركة التقرير بصيغة PDF بنجاح', 'success');
  });

  it('shows an informational toast when sharing falls back to a real PDF download', async () => {
    const file = new File(['%PDF-1.7'], 'sample-report.pdf', { type: 'application/pdf' });
    vi.mocked(ExportService.createPDFFile).mockResolvedValue(file);
    vi.mocked(ExportService.sharePDFFile).mockResolvedValue({ status: 'downloaded', reason: 'FILE_SHARING_UNAVAILABLE' });
    const input = makeInput();
    const controller = createReportPdfShareController(input);
    await controller.prepare();
    await expect(controller.share()).resolves.toMatchObject({ status: 'downloaded' });
    expect(input.addToast).toHaveBeenCalledWith('تم تنزيل ملف PDF للمشاركة', 'info');
  });

  it('does not show an error toast or trigger a download when the user cancels', async () => {
    const file = new File(['%PDF-1.7'], 'sample-report.pdf', { type: 'application/pdf' });
    vi.mocked(ExportService.createPDFFile).mockResolvedValue(file);
    vi.mocked(ExportService.sharePDFFile).mockResolvedValue({ status: 'cancelled' });
    const input = makeInput();
    const controller = createReportPdfShareController(input);
    await controller.prepare();
    await expect(controller.share()).resolves.toEqual({ status: 'cancelled' });
    expect(input.addToast).not.toHaveBeenCalled();
  });

  it.each([
    ['search', { scopeKey: JSON.stringify({ tenantId: 'tenant-A', branchId: 'branch-A', search: 'مورد' }) }],
    ['branch', { scopeKey: JSON.stringify({ tenantId: 'tenant-A', branchId: 'branch-B', search: 'دواء' }) }],
    ['tenant', { scopeKey: JSON.stringify({ tenantId: 'tenant-B', branchId: 'branch-A', search: 'دواء' }) }],
    ['rows', { rows: [['دواء', 5]] }],
    ['date filter', { meta: { startDate: '2026-02-01', endDate: '2026-02-28', currency: 'YER' } }]
  ])('does not reuse a prepared file after %s changes', async (_dimension, change) => {
    const file = new File(['%PDF-1.7'], 'sample-report.pdf', { type: 'application/pdf' });
    vi.mocked(ExportService.createPDFFile).mockResolvedValue(file);
    vi.mocked(ExportService.sharePDFFile).mockResolvedValue({ status: 'shared' });
    const original = createReportPdfShareController(makeInput());
    await original.prepare();
    const changed = createReportPdfShareController(makeInput(change));
    await expect(changed.share()).resolves.toBeNull();
    expect(ExportService.sharePDFFile).not.toHaveBeenCalled();
  });

  it('invalidates a prepared file when the controller is disposed', async () => {
    const file = new File(['%PDF-1.7'], 'sample-report.pdf', { type: 'application/pdf' });
    vi.mocked(ExportService.createPDFFile).mockResolvedValue(file);
    const input = makeInput();
    const controller = createReportPdfShareController(input);
    await controller.prepare();
    controller.invalidate();
    await expect(controller.share()).resolves.toBeNull();
    expect(ExportService.sharePDFFile).not.toHaveBeenCalled();
  });

  it('debounces rapid report input changes and prepares only the latest PDF once', async () => {
    vi.useFakeTimers();
    try {
      const file = new File(['%PDF-1.7'], 'sample-report.pdf', { type: 'application/pdf' });
      vi.mocked(ExportService.createPDFFile).mockResolvedValue(file);

      const first = createReportPdfShareController(makeInput());
      const cancelFirst = scheduleDebouncedReportPdfPreparation(() => first.prepare());
      cancelFirst();

      const second = createReportPdfShareController(makeInput({
        scopeKey: JSON.stringify({ tenantId: 'tenant-A', branchId: 'branch-A', search: 'مورد' })
      }));
      const cancelSecond = scheduleDebouncedReportPdfPreparation(() => second.prepare());
      cancelSecond();

      const latestInput = makeInput({
        scopeKey: JSON.stringify({ tenantId: 'tenant-A', branchId: 'branch-A', search: 'دواء جديد' }),
        rows: [['دواء جديد', 8]]
      });
      const latest = createReportPdfShareController(latestInput);
      scheduleDebouncedReportPdfPreparation(() => latest.prepare());

      await vi.advanceTimersByTimeAsync(599);
      expect(ExportService.createPDFFile).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(ExportService.createPDFFile).toHaveBeenCalledTimes(1);
      expect(ExportService.createPDFFile).toHaveBeenCalledWith(
        latestInput.title, latestInput.columns, latestInput.rows, latestInput.filename, latestInput.meta
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps automatic preparation errors silent until the user presses share', async () => {
    vi.mocked(ExportService.createPDFFile).mockRejectedValueOnce(new Error('render failed'));
    const input = makeInput();
    const controller = createReportPdfShareController(input);

    await expect(controller.prepare()).rejects.toThrow('render failed');
    expect(input.addToast).not.toHaveBeenCalled();

    await expect(controller.share()).resolves.toBeNull();
    expect(input.addToast).toHaveBeenCalledTimes(1);
    expect(input.addToast).toHaveBeenCalledWith('تعذر تجهيز ملف PDF: render failed', 'error');
  });
});


// PR-11 regression guards: parse TSX structurally so hook ordering and table
// layout are checked against JSX/TypeScript syntax rather than brittle line text.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const reportPagePaths = [
  'src/features/reports/pages/ItemMovementDetailsReport.tsx',
  'src/features/reports/pages/SalesByItemReport.tsx',
  'src/features/reports/pages/ItemProfitsReport.tsx',
  'src/features/reports/pages/CustomerProfitReport.tsx',
  'src/features/reports/pages/SupplierProfitReport.tsx',
  'src/features/reports/pages/PurchasesByItemReport.tsx',
  'src/features/reports/pages/AccountMovementReport.tsx'
] as const;

const profitReportPaths = new Set([
  'src/features/reports/pages/ItemProfitsReport.tsx',
  'src/features/reports/pages/CustomerProfitReport.tsx',
  'src/features/reports/pages/SupplierProfitReport.tsx'
]);

const readTsx = (relativePath: string) => {
  const absolutePath = path.resolve(process.cwd(), relativePath);
  const source = fs.readFileSync(absolutePath, 'utf8');
  return ts.createSourceFile(absolutePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
};

const isHookCall = (node: ts.Node): node is ts.CallExpression => {
  if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return false;
  return /^use[A-Z0-9]/.test(node.expression.text);
};

const collectDirectEvaluationHookCalls = (statement: ts.Statement): ts.CallExpression[] => {
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (node !== statement && ts.isFunctionLike(node)) return;
    if (isHookCall(node)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(statement);
  return calls;
};

const containsConditionalReturn = (statement: ts.IfStatement): boolean => {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (node !== statement && ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(statement);
  return found;
};

const getReportComponentStatements = (sourceFile: ts.SourceFile): ts.Statement[] => {
  let statements: ts.Statement[] | undefined;
  const visit = (node: ts.Node) => {
    if (statements) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
        /Report$/.test(node.name.text) && node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) &&
        ts.isBlock(node.initializer.body)) {
      statements = [...node.initializer.body.statements];
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (!statements) throw new Error('Could not locate the report component function body.');
  return statements;
};

const getHookOrderViolations = (relativePath: string) => {
  const sourceFile = readTsx(relativePath);
  const statements = getReportComponentStatements(sourceFile);
  const conditionalReturnIndexes = statements
    .map((statement, index) => ts.isIfStatement(statement) && containsConditionalReturn(statement) ? index : -1)
    .filter(index => index >= 0);
  const hookIndexes = statements
    .map((statement, index) => collectDirectEvaluationHookCalls(statement).length > 0 ? index : -1)
    .filter(index => index >= 0);
  return {
    conditionalReturnIndexes,
    hookIndexes,
    hookNames: statements.flatMap(collectDirectEvaluationHookCalls).map(call =>
      ts.isIdentifier(call.expression) ? call.expression.text : 'unknown'
    )
  };
};

const getShareHookEnabledExpression = (relativePath: string): string | undefined => {
  const sourceFile = readTsx(relativePath);
  let enabled: string | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        node.expression.text === 'useReportPdfShare') {
      const argument = node.arguments[0];
      if (argument && ts.isObjectLiteralExpression(argument)) {
        const property = argument.properties.find(item =>
          ts.isPropertyAssignment(item) && item.name &&
          ((ts.isIdentifier(item.name) && item.name.text === 'enabled') ||
           (ts.isStringLiteral(item.name) && item.name.text === 'enabled'))
        );
        if (property && ts.isPropertyAssignment(property)) enabled = property.initializer.getText(sourceFile);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return enabled;
};

describe('PR-11 report React Hooks ordering regression', () => {
  it.each(reportPagePaths)('%s invokes every top-level Hook before conditional early returns', relativePath => {
    const { conditionalReturnIndexes, hookIndexes, hookNames } = getHookOrderViolations(relativePath);
    expect(hookNames).toContain('useReportPdfShare');
    expect(conditionalReturnIndexes.length).toBeGreaterThan(0);
    expect(hookIndexes.length).toBeGreaterThan(0);
    const firstConditionalReturn = Math.min(...conditionalReturnIndexes);
    expect(hookIndexes.every(index => index < firstConditionalReturn)).toBe(true);
  });

  it.each([...profitReportPaths])('%s enables PDF sharing only after FIFO is ready', relativePath => {
    expect(getShareHookEnabledExpression(relativePath)).toBe("!loading && fifoStatus === 'ready'");
  });
});

const getJsxTagName = (element: ts.JsxOpeningElement | ts.JsxSelfClosingElement): string =>
  ts.isIdentifier(element.tagName) ? element.tagName.text : '';

const getJsxClassName = (
  element: ts.JsxOpeningElement | ts.JsxSelfClosingElement
): string => {
  const attribute = element.attributes.properties.find(property =>
    ts.isJsxAttribute(property) && ts.isIdentifier(property.name) && property.name.text === 'className'
  );
  if (!attribute || !ts.isJsxAttribute(attribute) || !attribute.initializer ||
      !ts.isStringLiteral(attribute.initializer)) return '';
  return attribute.initializer.text;
};

const hasClass = (className: string, token: string) => className.split(/\\s+/).includes(token);

const getJsxElements = (sourceFile: ts.SourceFile, tagName: string) => {
  const elements: ts.JsxElement[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) && getJsxTagName(node.openingElement) === tagName) elements.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return elements;
};

describe('PR-11 remaining stock mobile table layout regression', () => {
  const relativePath = 'src/features/reports/pages/RemainingStockReport.tsx';

  it('keeps the flex parent and horizontal scroll container shrink-safe', () => {
    const sourceFile = readTsx(relativePath);
    const divs = getJsxElements(sourceFile, 'div');
    expect(divs.some(element => {
      const classes = getJsxClassName(element.openingElement);
      return ['flex-1', 'flex', 'flex-col', 'min-w-0'].every(token => hasClass(classes, token));
    })).toBe(true);
    expect(divs.some(element => {
      const classes = getJsxClassName(element.openingElement);
      return hasClass(classes, 'w-full') && hasClass(classes, 'overflow-x-auto');
    })).toBe(true);
  });

  it('sets a minimum table width, nowrap headers and numeric/status cells, but not item names', () => {
    const sourceFile = readTsx(relativePath);
    const tables = getJsxElements(sourceFile, 'table');
    expect(tables.some(table =>
      hasClass(getJsxClassName(table.openingElement), 'min-w-[640px]')
    )).toBe(true);

    const headers = getJsxElements(sourceFile, 'th');
    expect(headers.length).toBeGreaterThan(0);
    for (const header of headers) {
      expect(hasClass(getJsxClassName(header.openingElement), 'whitespace-nowrap')).toBe(true);
    }

    const cells = getJsxElements(sourceFile, 'td');
    expect(cells.length).toBeGreaterThan(0);
    const cellsByRow = new Map<ts.JsxElement, ts.JsxElement[]>();
    for (const cell of cells) {
      let ancestor: ts.Node | undefined = cell.parent;
      while (ancestor && !(ts.isJsxElement(ancestor) && getJsxTagName(ancestor.openingElement) === 'tr')) {
        ancestor = ancestor.parent;
      }
      if (ancestor && ts.isJsxElement(ancestor)) {
        const row = cellsByRow.get(ancestor) ?? [];
        row.push(cell);
        cellsByRow.set(ancestor, row);
      }
    }
    expect(cellsByRow.size).toBeGreaterThan(0);
    for (const rowCells of cellsByRow.values()) {
      const itemNameCell = rowCells[0];
      expect(itemNameCell).toBeDefined();
      if (!itemNameCell) throw new Error('Each remaining-stock row must have an item-name cell.');
      const itemNameClasses = getJsxClassName(itemNameCell.openingElement);
      expect(hasClass(itemNameClasses, 'min-w-[160px]')).toBe(true);
      expect(hasClass(itemNameClasses, 'whitespace-nowrap')).toBe(false);
      for (const numericOrStatusCell of rowCells.slice(1)) {
        expect(hasClass(getJsxClassName(numericOrStatusCell.openingElement), 'whitespace-nowrap')).toBe(true);
      }
    }
  });
});
