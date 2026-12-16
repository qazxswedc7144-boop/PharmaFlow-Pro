
import React, { useState, useEffect, useMemo } from 'react';
import { db } from '@/core/db';
import { useUI, useAccounting } from '@/contexts/AppContext';
import ReportPageLayout from '../components/ReportPageLayout';
import { useReportPdfShare } from '../utils/reportPdfShare';
import { Badge } from '@/components/shared/SharedUI';
import { Hash, ArrowUpRight, ArrowDownLeft, Wallet, CreditCard } from 'lucide-react';
import { ExportService } from '@/services/data/exportService';
import { FixedSizeList as List } from 'react-window';
import { getReportBranchScope, matchesReportBranch } from '../utils/reportBranchScope';
import { extractCanonicalAccountCode, formatJournalSourceTypeLabel, resolveJournalAccountName } from '@/features/accounting/utils/journalDisplay';


const AccountMovementReport: React.FC<{ onNavigate?: (view: any) => void }> = ({ onNavigate }) => {
  const [data, setData] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState("");
  const [dateFilter, setDateFilter] = useState({ from: "", to: "", accountId: "" });
  const { currency, addToast } = useUI();
  const { accounts } = useAccounting();
  const branchScope = getReportBranchScope();

  useEffect(() => {
    const fetchData = async () => {
      try {
        const entries = (await db.getJournalEntries()).filter((entry: any) => matchesReportBranch(entry.branchId || entry.BranchID, branchScope));
        const movements: any[] = [];
        
        // Sort entries by date first
        entries.sort((a: any, b: any) => new Date(a.date).getTime() - new Date(b.date).getTime());

        const accountBalances: Record<string, number> = {};

        entries.forEach((entry: any) => {
          if (!entry.lines) return;
          entry.lines.forEach((line: any) => {
            const accId = line.accountId || line.account_id;
            if (accountBalances[accId] === undefined) accountBalances[accId] = 0;
            
            accountBalances[accId] += (line.debit - line.credit);
            
            movements.push({
              id: line.id || line.lineId || Math.random().toString(),
              accountId: accId,
              date: entry.date,
              ref: entry.reference_id || entry.id,
              sourceType: entry.sourceType || 'MANUAL',
              description: entry.description || 'لا يوجد وصف',
              accountName: line.accountName,
              amount: line.debit > 0 ? line.debit : -line.credit,
              balanceAfter: accountBalances[accId]
            });
          });
        });

        setData(movements.reverse());
      } catch (error) {
        console.error("Failed to fetch account movements:", error);
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, [branchScope.tenantId, branchScope.branchId, branchScope.canViewCrossBranch]);

  const resolvedData = useMemo(() => data.map(m => ({
    ...m,
    accountName: resolveJournalAccountName(m.accountId, accounts as any[], m.accountName),
    type: formatJournalSourceTypeLabel(m.sourceType)
  })), [data, accounts]);

  const filteredData = useMemo(() => {
    return resolvedData.filter(m => {
      const matchesSearch = (m.accountName?.toLowerCase() || "").includes(searchTerm.toLowerCase()) || 
                            (m.description?.toLowerCase() || "").includes(searchTerm.toLowerCase()) ||
                            (m.ref?.toLowerCase() || "").includes(searchTerm.toLowerCase());
      const matchesFrom = !dateFilter.from || m.date >= dateFilter.from;
      const matchesTo = !dateFilter.to || m.date <= dateFilter.to;
      const selectedAccount = accounts.find((account: any) =>
        String(account.id || account.account_id || '') === dateFilter.accountId
      ) as any;
      const matchesCanonicalAccount = Boolean(selectedAccount &&
        selectedAccount.tenantId === branchScope.tenantId &&
        extractCanonicalAccountCode(m.accountId) === extractCanonicalAccountCode(dateFilter.accountId));
      const matchesAccount = !dateFilter.accountId || m.accountId === dateFilter.accountId || matchesCanonicalAccount;
      return matchesSearch && matchesFrom && matchesTo && matchesAccount;
    });
  }, [resolvedData, searchTerm, dateFilter, accounts, branchScope.tenantId]);

  const totals = useMemo(() => {
    return filteredData.reduce((acc, curr) => {
      if (curr.amount > 0) acc.debit += curr.amount;
      else acc.credit += Math.abs(curr.amount);
      return acc;
    }, { debit: 0, credit: 0 });
  }, [filteredData]);

  const shareReportPDF = useReportPdfShare({
    title: "تقرير حركة الحسابات",
    columns: ["التاريخ", "المرجع", "النوع", "الحساب", "المبلغ", "الرصيد"],
    rows: filteredData.map(d => [d.date, d.ref, d.type, d.accountName, d.amount, d.balanceAfter]),
    filename: "AccountMovementReport",
    meta: { currency },
    scopeKey: JSON.stringify({ tenantId: branchScope.tenantId, branchId: branchScope.branchId }),
    enabled: !loading,
    addToast
  });

  if (loading) {
    return <div className="flex items-center justify-center h-64"><div className="w-8 h-8 border-4 border-[#1E4D4D] border-t-transparent rounded-full animate-spin"></div></div>;
  }

  return (
    <ReportPageLayout
      title="حركة الحسابات"
      onBack={() => onNavigate?.('reports')}
      searchTerm={searchTerm}
      onSearchChange={setSearchTerm}
      onFilterChange={(from, to, accountId) => setDateFilter({ from, to, accountId: accountId || "" })}
      filterOptions={accounts.map(acc => ({ label: acc.name || acc.account_name || "", value: acc.id || acc.account_id || "" }))}
      filterLabel="تصفية حسب الحساب"
      summaryCards={[
        { label: "إجمالي المدين", value: `${totals.debit.toLocaleString()} ${currency}`, icon: <ArrowDownLeft size={16} />, color: "bg-emerald-50 text-emerald-600" },
        { label: "إجمالي الدائن", value: `${totals.credit.toLocaleString()} ${currency}`, icon: <ArrowUpRight size={16} />, color: "bg-red-50 text-red-600" },
        { label: "صافي التغير", value: `${(totals.debit - totals.credit).toLocaleString()} ${currency}`, icon: <Wallet size={16} />, color: "bg-blue-50 text-blue-600" },
        { label: "عدد العمليات", value: filteredData.length, icon: <CreditCard size={16} />, color: "bg-purple-50 text-purple-600" }
      ]}
      onExportExcel={() => ExportService.exportToCSV(
        filteredData.map(m => ({
          date: m.date,
          ref: m.ref,
          type: m.type,
          description: m.description,
          accountName: m.accountName,
          amount: m.amount,
          balanceAfter: m.balanceAfter
        })),
        "AccountMovementReport"
      )}
      onExportPDF={() => ExportService.exportToPDFFile(
        "تقرير حركة الحسابات",
        ["التاريخ", "المرجع", "النوع", "الحساب", "المبلغ", "الرصيد"],
        filteredData.map(d => [d.date, d.ref, d.type, d.accountName, d.amount, d.balanceAfter]),
        "AccountMovementReport"
      )}
      onSharePDF={shareReportPDF}
      onPrint={() => window.print()}
    >
      <div className="flex-1 flex flex-col min-w-0 bg-white overflow-hidden">
              <table className="hidden print:table w-full border-collapse text-[9px]" dir="rtl">
        <thead><tr>
          {["التاريخ", "رقم العملية", "نوع العملية", "الحساب", "المبلغ", "الرصيد بعد العملية"].map(header => <th key={header} className="border border-slate-400 bg-slate-100 p-1 text-right">{header}</th>)}
        </tr></thead>
        <tbody>{filteredData.map((m, index) => (
          <tr key={m.id || `${m.ref}-${index}`} className="break-inside-avoid">
            <td className="border border-slate-300 p-1">{new Date(m.date).toLocaleDateString("ar-EG")}</td>
            <td className="border border-slate-300 p-1">{m.ref}</td>
            <td className="border border-slate-300 p-1">{m.type}</td>
            <td className="border border-slate-300 p-1">{m.accountName}</td>
            <td className="border border-slate-300 p-1">{m.amount}</td>
            <td className="border border-slate-300 p-1">{m.balanceAfter}</td>
          </tr>
        ))}</tbody>
      </table>
        <div className="w-full overflow-x-auto print:hidden">
          <div className="min-w-[680px]">
        <div className="bg-[#F8FAFA] text-slate-400 font-black text-[10px] uppercase tracking-widest border-b border-slate-100 flex px-2 sm:px-4 md:px-6 py-3 sm:py-4 text-[11px] sm:text-xs print:hidden whitespace-nowrap">
          <div className="w-2/12 min-w-0 text-right whitespace-nowrap">التاريخ</div>
          <div className="w-2/12 min-w-0 text-right whitespace-nowrap">رقم العملية</div>
          <div className="w-2/12 min-w-0 text-right whitespace-nowrap">نوع العملية</div>
          <div className="w-3/12 min-w-0 text-right whitespace-nowrap">الحساب</div>
          <div className="w-1/12 min-w-0 text-center whitespace-nowrap">المبلغ</div>
          <div className="w-2/12 min-w-0 text-center whitespace-nowrap">الرصيد بعد العملية</div>
        </div>


                {filteredData.length === 0 ? (
          <div className="flex-1 flex items-center justify-center px-4 py-12 text-[11px] sm:text-xs text-center text-slate-300 font-black italic">
            لا توجد نتائج تطابق البحث أو الفلترة المختارة
          </div>
        ) : (
          <List direction="rtl"
            height={Math.min(500, Math.max(200, filteredData.length * 60))}
            itemCount={filteredData.length}
            itemSize={60}
            width="100%"
            className="custom-scrollbar divide-y divide-slate-50 print:hidden"
          >
            {({ index, style }) => {
              const m = filteredData[index];
              if (!m) return null;

              return (
                <div
                  style={style}
                  key={index}
                  className="flex items-center text-right text-[11px] sm:text-xs px-2 sm:px-4 md:px-6 py-3 hover:bg-slate-50/80 transition-colors border-b border-slate-50"
                >
                  <div className="w-2/12 min-w-0 font-bold text-slate-500 whitespace-nowrap">
                    {new Date(m.date).toLocaleDateString('ar-EG', { year: 'numeric', month: 'short', day: 'numeric' })}
                  </div>
                  <div className="w-2/12 min-w-0 text-slate-700 font-bold truncate">
                    <div className="flex items-center gap-2">
                      <Hash size={12} className="text-slate-300 shrink-0" />
                      <span className="truncate">{m.ref}</span>
                    </div>
                  </div>
                  <div className="w-2/12 min-w-0">
                    <Badge variant="info">{m.type}</Badge>
                  </div>
                  <div className="w-3/12 min-w-0 font-bold text-slate-700 truncate">
                    {m.accountName}
                  </div>
                  <div className={`w-1/12 min-w-0 text-center font-black whitespace-nowrap ${m.amount >= 0 ? 'text-emerald-600' : 'text-red-500'}`}>
                    {m.amount.toLocaleString()} {currency}
                  </div>
                  <div className="w-2/12 min-w-0 text-center font-black text-[#1E4D4D] whitespace-nowrap">
                    {m.balanceAfter.toLocaleString()} {currency}
                  </div>
                </div>
              );
            }}
          </List>
        )}
          </div>
        </div>
      </div>
    </ReportPageLayout>
  );
};

export default AccountMovementReport;
