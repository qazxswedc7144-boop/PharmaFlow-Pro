export const DEFAULT_PHARMACY_CATEGORIES = [
  'أدوية',
  'مستلزمات طبية',
  'مستحضر تجميلي',
  'مكملات غذائية',
  'أجهزة طبية',
  'مواد استهلاكية',
  'أصناف أخرى'
] as const;

export interface ProductCategoryOption {
  value: string;
  label: string;
  categoryId?: string;
  categoryName: string;
}

type ProductCategoryRecord = {
  id?: unknown;
  categoryId?: unknown;
  categoryName?: unknown;
  category?: unknown;
  Category?: unknown;
};

type ProductCategoryProduct = ProductCategoryRecord & {
  id?: unknown;
};

const normalizeCategoryName = (value: unknown): string =>
  typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';

const categoryKey = (value: unknown): string =>
  normalizeCategoryName(value).toLocaleLowerCase();

const readCategoryId = (category: ProductCategoryRecord): string | undefined =>
  [category.id, category.categoryId].find(
    id => typeof id === 'string' && id.trim()
  ) as string | undefined;

const readProductCategoryId = (product: ProductCategoryProduct): string | undefined =>
  typeof product.categoryId === 'string' && product.categoryId.trim() ? product.categoryId.trim() : undefined;

const readCategoryNames = (record: ProductCategoryRecord): string[] =>
  [record.categoryName, record.category, record.Category]
    .map(normalizeCategoryName)
    .filter(Boolean);

/**
 * Builds a stable, deduplicated category list from defaults, local category
 * records, and existing products. Database identifiers are never fabricated.
 */
export function buildInventoryCategoryOptions(
  dbCategories: ProductCategoryRecord[] = [],
  products: ProductCategoryProduct[] = []
): ProductCategoryOption[] {
  const options = new Map<string, ProductCategoryOption>();

  const add = (rawName: unknown, categoryId?: string) => {
    const categoryName = normalizeCategoryName(rawName);
    const key = categoryKey(categoryName);
    if (!key) return;

    const existing = options.get(key);
    if (existing) {
      if (!existing.categoryId && categoryId) {
        existing.categoryId = categoryId;
        existing.value = categoryId;
      }
      return;
    }

    options.set(key, {
      value: categoryId || `name:${categoryName}`,
      label: categoryName,
      ...(categoryId ? { categoryId } : {}),
      categoryName
    });
  };

  DEFAULT_PHARMACY_CATEGORIES.forEach(name => add(name));

  dbCategories.forEach(category => {
    const categoryId = readCategoryId(category);
    readCategoryNames(category).forEach(name => add(name, categoryId));
  });

  products.forEach(product => {
    readCategoryNames(product).forEach(name => add(name));
  });

  return Array.from(options.values());
}

export function resolveProductCategorySelection(
  selectedValue: string,
  options: ProductCategoryOption[]
): { categoryId?: string; categoryName: string } {
  const selected = String(selectedValue ?? '').trim();
  const option = options.find(item =>
    item.value === selected ||
    item.categoryId === selected ||
    categoryKey(item.categoryName) === categoryKey(selected.startsWith('name:') ? selected.slice(5) : selected)
  );

  if (option) {
    return {
      ...(option.categoryId ? { categoryId: option.categoryId } : {}),
      categoryName: option.categoryName
    };
  }

  const categoryName = normalizeCategoryName(selected.startsWith('name:') ? selected.slice(5) : selected);
  return { categoryName };
}

export function resolveProductSelectedCategoryValue(
  product: ProductCategoryProduct,
  options: ProductCategoryOption[]
): string {
  const categoryId = readProductCategoryId(product);
  if (categoryId) {
    const byId = options.find(option => option.categoryId === categoryId);
    if (byId) return byId.value;
  }

  const categoryName = readCategoryNames(product)[0];
  if (!categoryName) return '';

  return options.find(option => categoryKey(option.categoryName) === categoryKey(categoryName))?.value
    || `name:${categoryName}`;
}

/**
 * Matches a selected category by its exact database ID or normalized name.
 * Unknown IDs are never translated into guessed category names.
 */
export function matchesProductCategoryFilter(
  product: ProductCategoryProduct,
  selectedValue: string,
  dbCategories: ProductCategoryRecord[] = []
): boolean {
  const selected = String(selectedValue ?? '').trim();
  if (!selected || selected.toLocaleUpperCase() === 'ALL') return true;

  const selectedRecord = dbCategories.find(category =>
    readCategoryId(category) === selected
  );
  const selectedName = normalizeCategoryName(
    selectedRecord ? readCategoryNames(selectedRecord)[0] : selected.startsWith('name:') ? selected.slice(5) : selected
  );
  const selectedKey = categoryKey(selectedName);
  const selectedCategoryId = selectedRecord ? readCategoryId(selectedRecord) : undefined;

  const productCategoryId = readProductCategoryId(product);
  if (productCategoryId && !selected.startsWith('name:') && (productCategoryId === selected || (selectedCategoryId && productCategoryId === selectedCategoryId))) {
    return true;
  }

  if (selectedKey && readCategoryNames(product).some(name => categoryKey(name) === selectedKey)) {
    return true;
  }

  if (productCategoryId) {
    const productRecord = dbCategories.find(category => readCategoryId(category) === productCategoryId);
    if (productRecord && selectedKey) {
      return readCategoryNames(productRecord).some(name => categoryKey(name) === selectedKey);
    }
  }

  return false;
}
