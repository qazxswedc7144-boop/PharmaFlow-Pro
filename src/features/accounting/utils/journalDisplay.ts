export interface JournalDisplayAccount { id?: string; code?: string; name?: string; accountName?: string; tenantId?: string; account_name?: string; }
export interface JournalDisplayLine { accountId: string; accountName?: string; debit: number; credit: number; }
export interface JournalPrintInput {
  date:string; sourceType?:string; sourceId?:string; description?:string;
  lines:JournalDisplayLine[]; accounts?:JournalDisplayAccount[];
}
export function extractCanonicalAccountCode(accountId: unknown): string {
  const raw=String(accountId ?? '').trim(); const separator=raw.lastIndexOf('::');
  return separator>=0 ? raw.slice(separator+2).trim() : raw;
}
export function resolveJournalAccountName(accountId: unknown, accounts: JournalDisplayAccount[] = [], fallbackName?: string): string {
  const rawId = String(accountId ?? '').trim(), separator = rawId.lastIndexOf('::');
  const tenantPrefix = separator >= 0 ? rawId.slice(0, separator).trim() : '';
  const canonical = extractCanonicalAccountCode(rawId);
  const hasTenantMetadata = accounts.some(account => typeof account.tenantId === 'string' && account.tenantId.trim());
  const match=accounts.find(account=>{
    if (tenantPrefix && hasTenantMetadata && account.tenantId !== tenantPrefix) return false;
    const id=extractCanonicalAccountCode(account.id), code=extractCanonicalAccountCode(account.code);
    const canonicalAccountCode = code && !code.startsWith('ACC-') ? 'ACC-' + code : code;
    return id===canonical || code===canonical || canonicalAccountCode===canonical;
  });
  if (tenantPrefix && hasTenantMetadata && !match) return 'حساب غير معروف';
  const name=match?.name || match?.account_name || match?.accountName || fallbackName;
  return name && name.trim() && name.trim()!=='حساب محلي' ? name.trim() : 'حساب غير معروف';
}
export function normalizeJournalSourceType(sourceType?: unknown): string {
  const type = String(sourceType ?? '').trim().toUpperCase();
  if (!type) return '';
  const aliases: Record<string, string> = {
    RETURN: 'SALES_RETURN',
    RETURN_SALE: 'SALES_RETURN',
    SALES_RETURN: 'SALES_RETURN',
    RETURN_PURCHASE: 'PURCHASE_RETURN',
    PURCHASE_RETURN: 'PURCHASE_RETURN',
    PAYMENT: 'VOUCHER_PAYMENT',
    VOUCHER_PAYMENT: 'VOUCHER_PAYMENT',
    RECEIPT: 'VOUCHER_RECEIPT',
    VOUCHER_RECEIPT: 'VOUCHER_RECEIPT',
    VOUCHER: 'VOUCHER',
    MANUAL: 'MANUAL',
    MANUAL_JOURNAL: 'MANUAL',
    JOURNAL_WORKFLOW: 'MANUAL',
    ADJUSTMENT: 'ADJUSTMENT',
    INVENTORY_ADJUSTMENT: 'ADJUSTMENT',
    REVERSAL: 'REVERSAL',
    CANCELLATION: 'REVERSAL',
    AUTO_REVERSAL: 'REVERSAL'
  };
  return aliases[type] || type;
}

export function formatJournalSourceTypeLabel(sourceType?: unknown): string {
  const rawType = String(sourceType ?? '').trim().toUpperCase();
  const type = normalizeJournalSourceType(rawType);
  const labels: Record<string, string> = {
    SALE:'مبيعات', PURCHASE:'مشتريات', SALES_RETURN:'مرتجع مبيعات',
    PURCHASE_RETURN:'مرتجع مشتريات', PAYMENT:'سند صرف', VOUCHER_PAYMENT:'سند صرف',
    RECEIPT:'سند قبض', VOUCHER_RECEIPT:'سند قبض', VOUCHER:'سند مالي',
    MANUAL:'قيد يدوي', MANUAL_JOURNAL:'قيد يدوي', JOURNAL_WORKFLOW:'قيد يدوي',
    ADJUSTMENT:'تسوية مخزون', INVENTORY_ADJUSTMENT:'تسوية مخزون',
    REVERSAL:'قيد عكسي', CANCELLATION:'قيد عكسي', AUTO_REVERSAL:'قيد عكسي'
  };
  return labels[type] || labels[rawType] || (rawType ? String(sourceType) : 'قيد يدوي');
}
export function formatJournalReference(sourceType?:string,sourceId?:string):string {
  const type=String(sourceType||'').trim().toUpperCase();
  let reference=String(sourceId||'').trim().replace(/^#+/,'');
  const aliases=type==='PURCHASE'?['PURCHASE','PUR']:type==='SALE'?['SALE','SAL']:type?[type]:[];
  let changed=true;
  while(changed && reference){ changed=false; for(const alias of aliases){
    const prefix=new RegExp('^'+alias+'-','i');
    if(prefix.test(reference)){reference=reference.replace(prefix,'');changed=true;}
  }}
  return [type,reference?'#'+reference:''].filter(Boolean).join(' ');
}
const escapeHtml=(value:unknown):string=>String(value??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
export function buildJournalEntryPrintHtml(input:JournalPrintInput):string {
  const debit=input.lines.reduce((sum,line)=>sum+Number(line.debit||0),0);
  const credit=input.lines.reduce((sum,line)=>sum+Number(line.credit||0),0);
  const rows=input.lines.map(line=>{
    const code=extractCanonicalAccountCode(line.accountId);
    const name=resolveJournalAccountName(line.accountId,input.accounts,line.accountName);
    return '<tr><td><strong>'+escapeHtml(name)+'</strong><small>كود: '+escapeHtml(code)+'</small></td><td class="amount debit">'+(Number(line.debit)>0?Number(line.debit).toLocaleString('en-US'):'—')+'</td><td class="amount credit">'+(Number(line.credit)>0?Number(line.credit).toLocaleString('en-US'):'—')+'</td></tr>';
  }).join('');
  const isBalanced = Math.abs(debit - credit) < 0.01;
  const totalLabel = isBalanced ? 'الإجمالي المتوازن' : 'الإجمالي (غير متوازن)';
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>سند قيد محاسبي</title>
<style>@page{size:A4 portrait;margin:14mm}*{box-sizing:border-box}body{font-family:Arial,Tahoma,sans-serif;color:#172b2b;margin:0;direction:rtl}.voucher{width:100%;max-width:100%;margin:0 auto}.heading{text-align:center;border-bottom:2px solid #1e4d4d;padding:0 0 12px;margin-bottom:18px}h1{font-size:22px;margin:0 0 5px;color:#1e4d4d}.meta{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px}.meta div,.description{border:1px solid #dce5e5;border-radius:6px;padding:10px;font-size:12px}.label{display:block;color:#667777;font-size:10px;margin-bottom:5px}.description{margin-bottom:16px;line-height:1.7}table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:12px}th,td{border:1px solid #cbd5d5;padding:9px 8px;text-align:right;overflow-wrap:anywhere}th{background:#edf3f2;color:#1e4d4d}th:first-child,td:first-child{width:60%}th:nth-child(2),td:nth-child(2),th:nth-child(3),td:nth-child(3){width:20%;text-align:center}td small{display:block;color:#667777;font-size:9px;margin-top:4px}.amount{direction:ltr;font-variant-numeric:tabular-nums}tfoot td{font-weight:700;background:#f4f7f7}.debit{color:#b42318}.credit{color:#067647}@media print{html,body{width:100%;height:auto}.voucher{width:100%}}</style></head><body><main class="voucher">
<header class="heading"><h1>سند قيد محاسبي</h1><div>دفتر الأستاذ العام</div></header>
<section class="meta"><div><span class="label">تاريخ القيد</span>${escapeHtml(input.date)}</div><div><span class="label">المرجع / المصدر</span>${escapeHtml(formatJournalReference(input.sourceType,input.sourceId))}</div></section>
<section class="description"><span class="label">البيان المحاسبي</span>${escapeHtml(input.description||'—')}</section>
<table><thead><tr><th>الحساب</th><th>مدين (Debit)</th><th>دائن (Credit)</th></tr></thead><tbody>${rows}</tbody>
<tfoot><tr><td>${totalLabel}</td><td class="amount debit">${debit.toLocaleString('en-US')}</td><td class="amount credit">${credit.toLocaleString('en-US')}</td></tr>
</tfoot></table></main></body></html>`;
}
