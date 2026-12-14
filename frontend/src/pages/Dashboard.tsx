import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { DashboardStats, DashboardCharts } from '../types';
import { formatCurrency, formatDate, formatImplementationStatus, getImplementationBadgeVariant } from '../utils/formatters';
import { buildCacheKey, getCachedEntry, setCachedEntry } from '../utils/aipCache';
import { DEFAULT_FISCAL_YEAR, FALLBACK_FISCAL_YEARS, normalizeFiscalYears } from '../utils/fiscalYears';
import { hasPermission } from '../utils/permissions';
import { 
  BarChart, Bar, LineChart, Line, PieChart, Pie, Cell, 
  XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer 
} from 'recharts';
import { 
  Wallet, TrendingUp, TrendingDown, DollarSign, 
  Clock, FolderKanban, Plus, FileSpreadsheet, UserCog, ArrowUpRight, Target, MailPlus, ShieldAlert
} from 'lucide-react';
import Modal from '../components/Modal';
import Badge from '../components/Badge';
import { UN_SDGS, getSdgMeta, SDGDashboardSummary, SDGSummaryRow, BudgetItemWithSDGs } from '../utils/sdgs';

const COLORS = ['#10802E', '#274C0A', '#1E40AF', '#854D0E', '#9D174D', '#15803D', '#4338CA'];

export const Dashboard: React.FC = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [charts, setCharts] = useState<DashboardCharts | null>(null);
  const [sdgSummary, setSdgSummary] = useState<SDGDashboardSummary | null>(null);
  const [sdgYear, setSdgYear] = useState<string>(String(DEFAULT_FISCAL_YEAR));
  const [sdgLoading, setSdgLoading] = useState(false);
  const [selectedSdg, setSelectedSdg] = useState<SDGSummaryRow | null>(null);
  const [sdgProjects, setSdgProjects] = useState<BudgetItemWithSDGs[]>([]);
  const [sdgProjectsLoading, setSdgProjectsLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [selectedYear, setSelectedYear] = useState(DEFAULT_FISCAL_YEAR);
  const [selectedDepartment, setSelectedDepartment] = useState('');
  const [yearDepartments, setYearDepartments] = useState<string[]>([]);
  const [availableYears, setAvailableYears] = useState<number[]>(FALLBACK_FISCAL_YEARS);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const userSelectedYearRef = useRef(false);

  useEffect(() => {
    setSdgYear(String(selectedYear));
  }, [selectedYear]);

  useEffect(() => {
    const fetchDashboardData = async () => {
      setDashboardError(null);
      const suffix = selectedDepartment || 'all';
      const statsKey = buildCacheKey('dashboard-stats', selectedYear, suffix);
      const chartsKey = buildCacheKey('dashboard-charts', selectedYear, suffix);
      const ctxKey = buildCacheKey('dashboard-context', selectedYear, 'all');
      const yearsKey = buildCacheKey('dashboard-years', 'all', 'all');

      const cachedStats = reloadNonce === 0 ? getCachedEntry<DashboardStats & { latestAipYear?: number; totalProposedBudget?: number }>(statsKey) : null;
      const cachedCharts = reloadNonce === 0 ? getCachedEntry<DashboardCharts & { sdgBreakdown?: SDGDashboardSummary }>(chartsKey) : null;
      const cachedCtx = reloadNonce === 0 ? getCachedEntry<{ departments: string[] }>(ctxKey) : null;
      const cachedYears = reloadNonce === 0 ? getCachedEntry<number[]>(yearsKey) : null;

      if (cachedStats && cachedCharts) {
        setStats(cachedStats.data);
        setCharts(cachedCharts.data);
        setSdgSummary(cachedCharts.data.sdgBreakdown || null);
        if (cachedYears?.data?.length) setAvailableYears(cachedYears.data);
        if (cachedCtx?.data?.departments) setYearDepartments(cachedCtx.data.departments);
        setLoading(false);

        const latestAipYear = Number(cachedStats.data?.latestAipYear || 0);
        if (
          !userSelectedYearRef.current &&
          latestAipYear > 0 &&
          latestAipYear !== selectedYear &&
          Number(cachedStats.data?.totalProposedBudget || 0) === 0 &&
          Number(cachedStats.data?.totalIncome || 0) === 0
        ) {
          userSelectedYearRef.current = true;
          setSelectedYear(latestAipYear);
          return;
        }
        if (cachedStats.isFresh && cachedCharts.isFresh) {
          return; // Skip redundant DB fetch while cache is fresh
        }
      } else {
        setLoading(true);
      }

      try {
        const deptQuery = selectedDepartment ? `&department=${encodeURIComponent(selectedDepartment)}` : '';
        const [statsRes, chartsRes, yearsRes, ctxRes] = await Promise.all([
          api.get(`/dashboard/stats?year=${selectedYear}${deptQuery}`),
          api.get(`/dashboard/charts?year=${selectedYear}${deptQuery}`),
          cachedYears?.isFresh ? Promise.resolve({ data: cachedYears.data }) : api.get('/dashboard/years').catch(() => ({ data: [] })),
          cachedCtx?.isFresh ? Promise.resolve({ data: cachedCtx.data }) : api.get(`/dashboard/aip-context?year=${selectedYear}`).catch(() => ({ data: { departments: [] } }))
        ]);
        setStats(statsRes.data);
        setCharts(chartsRes.data);
        setSdgSummary(chartsRes.data.sdgBreakdown || null);
        setCachedEntry(statsKey, statsRes.data, 'dashboard', selectedYear);
        setCachedEntry(chartsKey, chartsRes.data, 'dashboard', selectedYear);

        if (Array.isArray(yearsRes.data) && yearsRes.data.length > 0) {
          const ordered = normalizeFiscalYears(yearsRes.data);
          setAvailableYears(ordered);
          setCachedEntry(yearsKey, ordered, 'dashboard', 'all');
        }
        const depts = Array.isArray(ctxRes.data?.departments) ? ctxRes.data.departments : [];
        setYearDepartments(depts);
        setCachedEntry(ctxKey, { departments: depts }, 'dashboard', selectedYear);

        // Automatically switch from default 2024 to the latest existing AIP year when 2024 has no records
        const latestAipYear = Number(statsRes.data?.latestAipYear || 0);
        if (
          !userSelectedYearRef.current &&
          latestAipYear > 0 &&
          latestAipYear !== selectedYear &&
          Number(statsRes.data?.totalProposedBudget || 0) === 0 &&
          Number(statsRes.data?.totalIncome || 0) === 0
        ) {
          userSelectedYearRef.current = true;
          setSelectedYear(latestAipYear);
          return;
        }
      } catch (err: any) {
        console.error('Failed to load dashboard data:', err);
        if (!cachedStats) {
          setDashboardError(err?.response?.data?.message || 'Unable to load latest dashboard figures. Please try again.');
        }
      } finally {
        setLoading(false);
      }
    };

    fetchDashboardData();
  }, [selectedYear, selectedDepartment, reloadNonce]);

  useEffect(() => {
    const trimmed = sdgYear.trim();
    if (trimmed !== '' && !/^\d{4}$/.test(trimmed)) return;
    // Charts endpoint already includes sdgBreakdown for the active selectedYear
    if (trimmed === String(selectedYear)) return;

    const fetchSdgCoverage = async () => {
      setSdgLoading(true);
      try {
        const query = trimmed ? `?year=${encodeURIComponent(trimmed)}` : '';
        const res = await api.get(`/dashboard/sdg-summary${query}`);
        setSdgSummary(res.data);
      } catch (err) {
        console.error('Failed to load SDG coverage summary:', err);
      } finally {
        setSdgLoading(false);
      }
    };

    fetchSdgCoverage();
  }, [sdgYear, selectedYear]);

  const activeSdgYear = /^\d{4}$/.test(sdgYear.trim()) ? sdgYear.trim() : '';

  const handleOpenSdgProjects = async (sdg: SDGSummaryRow) => {
    setSelectedSdg(sdg);
    setSdgProjects([]);
    setSdgProjectsLoading(true);
    try {
      const params = new URLSearchParams();
      params.set('sdg_id', String(sdg.id));
      params.set('approved_only', 'true');
      if (activeSdgYear) params.set('year', activeSdgYear);
      const res = await api.get(`/budget?${params.toString()}`);
      setSdgProjects(res.data || []);
    } catch (err) {
      console.error('Failed to load projects for SDG:', err);
    } finally {
      setSdgProjectsLoading(false);
    }
  };

  // Quick Action navigations based on roles
  const handleQuickAction = (route: string) => {
    navigate(route);
  };

  const safeStats: DashboardStats = stats || {
    totalBudget: 0,
    totalIncome: 0,
    totalExpenditure: 0,
    availableFunds: 0,
    pendingApprovals: 0,
    activeProjects: 0,
  };
  const safeCharts: DashboardCharts = charts || {
    monthlyComparison: [],
    budgetByDepartment: [],
    expenditureBreakdown: [],
    recentActivity: [],
  };

  return (
    <div className="space-y-6">
      {/* Year Selector / Top row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-800">Welcome back, {user?.full_name}!</h1>
          <p className="text-xs sm:text-sm text-gray-500">Here's the financial status of Barangay Pagawan.</p>
        </div>
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
          <select
            value={selectedDepartment}
            onChange={(e) => setSelectedDepartment(e.target.value)}
            className="w-full sm:w-auto px-4 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white font-medium text-gray-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
          >
            <option value="">All Departments (FY {selectedYear})</option>
            {yearDepartments.map(dept => (
              <option key={dept} value={dept}>{dept}</option>
            ))}
          </select>
          <select
            value={selectedYear}
            onChange={(e) => {
              userSelectedYearRef.current = true;
              setSelectedYear(parseInt(e.target.value, 10));
              setSelectedDepartment('');
            }}
            className="w-full sm:w-auto px-4 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white font-medium text-gray-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
          >
            {availableYears.map(yr => (
              <option key={yr} value={yr}>Fiscal Year {yr}</option>
            ))}
          </select>
        </div>
      </div>

      {dashboardError && (
        <div className="p-3.5 bg-red-50 border border-red-200 rounded-xl flex items-center justify-between gap-3 text-xs text-red-800">
          <span className="font-semibold">{dashboardError}</span>
          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            className="px-3 py-1.5 bg-red-600 text-white font-bold rounded-lg hover:bg-red-700 flex-shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* KPI Cards Grid */}
      <div className={`grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3 sm:gap-4 transition-opacity ${loading && !stats ? 'opacity-60' : 'opacity-100'}`}>
        {/* Card 1: Approved AIP Budget */}
        <div className="bg-white p-3.5 rounded-xl border border-gray-200 shadow-sm flex items-center gap-3 min-w-0">
          <div className="p-2.5 bg-emerald-50 text-brand-primary rounded-lg flex-shrink-0">
            <Wallet size={22} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] text-gray-400 font-bold uppercase tracking-normal leading-tight break-words">AIP Allocated Budget</p>
            <p className="text-sm font-bold text-gray-850 truncate">{loading && !stats ? '...' : formatCurrency(safeStats.totalBudget)}</p>
          </div>
        </div>

        {/* Card 2: Actual Income Received */}
        <div className="bg-white p-3.5 rounded-xl border border-gray-200 shadow-sm flex items-center gap-3 min-w-0">
          <div className="p-2.5 bg-blue-50 text-blue-600 rounded-lg flex-shrink-0">
            <TrendingUp size={22} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] text-gray-400 font-bold uppercase tracking-normal leading-tight break-words">NTA Received</p>
            <p className="text-sm font-bold text-gray-850 truncate">{loading && !stats ? '...' : formatCurrency(safeStats.totalIncome)}</p>
          </div>
        </div>

        {/* Card 3: Actual Expenditures */}
        <div className="bg-white p-3.5 rounded-xl border border-gray-200 shadow-sm flex items-center gap-3 min-w-0">
          <div className="p-2.5 bg-red-50 text-red-600 rounded-lg flex-shrink-0">
            <TrendingDown size={22} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] text-gray-400 font-bold uppercase tracking-normal leading-tight break-words">Actual Expenditures</p>
            <p className="text-sm font-bold text-gray-850 truncate">{loading && !stats ? '...' : formatCurrency(safeStats.totalExpenditure)}</p>
          </div>
        </div>

        {/* Card 4: Available Cash Balance */}
        <div className="bg-white p-3.5 rounded-xl border border-gray-200 shadow-sm flex items-center gap-3 min-w-0">
          <div className="p-2.5 bg-purple-50 text-purple-600 rounded-lg flex-shrink-0">
            <DollarSign size={22} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] text-gray-400 font-bold uppercase tracking-normal leading-tight break-words">Remaining Funds</p>
            <p className="text-sm font-bold text-gray-850 truncate">{loading && !stats ? '...' : formatCurrency(safeStats.availableFunds)}</p>
          </div>
        </div>

        {/* Card 5: Pending Approvals */}
        <div className="bg-white p-3.5 rounded-xl border border-gray-200 shadow-sm flex items-center gap-3 min-w-0">
          <div className="p-2.5 bg-amber-50 text-amber-600 rounded-lg flex-shrink-0">
            <Clock size={22} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] text-gray-400 font-bold uppercase tracking-normal leading-tight break-words">Pending Disbursements</p>
            <p className="text-sm font-bold text-gray-850 truncate">{loading && !stats ? '...' : safeStats.pendingApprovals}</p>
          </div>
        </div>

        {/* Card 6: Active Projects */}
        <div className="bg-white p-3.5 rounded-xl border border-gray-200 shadow-sm flex items-center gap-3 min-w-0">
          <div className="p-2.5 bg-indigo-50 text-indigo-600 rounded-lg flex-shrink-0">
            <FolderKanban size={22} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[11px] text-gray-400 font-bold uppercase tracking-normal leading-tight break-words">Ongoing Projects</p>
            <p className="text-sm font-bold text-gray-850 truncate">{loading && !stats ? '...' : safeStats.activeProjects}</p>
          </div>
        </div>
      </div>

      {/* Quick Actions Panel */}
      <div className="bg-white p-5 rounded-xl border border-gray-200 shadow-sm">
        <h3 className="text-sm font-bold text-gray-700 uppercase tracking-wider mb-4">Quick Actions</h3>
        <div className="flex flex-wrap gap-2.5 sm:gap-3">
          {hasPermission(user?.role, 'AIP_DRAFT_MANAGE') && (
            <>
              <button 
                onClick={() => handleQuickAction('/admin/budget?action=new-aip')}
                className="flex items-center gap-2 px-4 py-2.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 transition-colors"
              >
                <Plus size={16} />
                <span>Create New AIP</span>
              </button>
              <button 
                onClick={() => handleQuickAction('/admin/budget?action=new-project')}
                className="flex items-center gap-2 px-4 py-2.5 bg-emerald-800 text-white text-xs font-bold rounded-lg hover:bg-emerald-900 transition-colors"
              >
                <FolderKanban size={16} />
                <span>Create New Project</span>
              </button>
              <button 
                onClick={() => handleQuickAction('/admin/budget')}
                className="flex items-center gap-2 px-4 py-2.5 bg-green-700 text-white text-xs font-bold rounded-lg hover:bg-green-800 transition-colors"
              >
                <Wallet size={16} />
                <span>Add Budget Allocation</span>
              </button>
            </>
          )}
          {hasPermission(user?.role, 'INCOME_MANAGE') && (
            <button 
              onClick={() => handleQuickAction('/admin/income?action=new')}
              className="flex items-center gap-2 px-4 py-2.5 bg-emerald-700 text-white text-xs font-bold rounded-lg hover:bg-emerald-850 transition-colors"
            >
              <Plus size={16} />
              <span>Record Income</span>
            </button>
          )}
          {hasPermission(user?.role, 'EXPENDITURES_RECORD') && (
            <button 
              onClick={() => handleQuickAction('/admin/expenditures?action=new')}
              className="flex items-center gap-2 px-4 py-2.5 bg-amber-700 text-white text-xs font-bold rounded-lg hover:bg-amber-850 transition-colors"
            >
              <Plus size={16} />
              <span>Record Expenditure</span>
            </button>
          )}
          {hasPermission(user?.role, 'EXPENDITURES_APPROVE') && (
            <button 
              onClick={() => handleQuickAction('/admin/expenditures?status=pending')}
              className="flex items-center gap-2 px-4 py-2.5 bg-indigo-700 text-white text-xs font-bold rounded-lg hover:bg-indigo-850 transition-colors"
            >
              <Clock size={16} />
              <span>Review Disbursements</span>
            </button>
          )}
          {hasPermission(user?.role, 'RESIDENT_ACCOUNTS_MANAGE') && (
            <button 
              onClick={() => handleQuickAction('/admin/accounts')}
              className="flex items-center gap-2 px-4 py-2.5 bg-sky-700 text-white text-xs font-bold rounded-lg hover:bg-sky-850 transition-colors"
            >
              <UserCog size={16} />
              <span>Manage User Accounts</span>
            </button>
          )}
          {hasPermission(user?.role, 'AUDIT_LOG_VIEW') && (
            <button 
              onClick={() => handleQuickAction('/admin/audit')}
              className="flex items-center gap-2 px-4 py-2.5 bg-purple-700 text-white text-xs font-bold rounded-lg hover:bg-purple-800 transition-colors"
            >
              <ShieldAlert size={16} />
              <span>Audit Logs</span>
            </button>
          )}
          {hasPermission(user?.role, 'ADMIN_INVITATIONS_MANAGE') && (
            <button 
              onClick={() => handleQuickAction('/admin/accounts?tab=invitations')}
              className="flex items-center gap-2 px-4 py-2.5 bg-blue-700 text-white text-xs font-bold rounded-lg hover:bg-blue-800 transition-colors"
            >
              <MailPlus size={16} />
              <span>Invite Barangay Official</span>
            </button>
          )}
          {hasPermission(user?.role, 'DOCUMENTS_LIBRARY_UPLOAD') && (
            <button 
              onClick={() => handleQuickAction('/admin/documents?action=upload')}
              className="flex items-center gap-2 px-4 py-2.5 bg-teal-700 text-white text-xs font-bold rounded-lg hover:bg-teal-850 transition-colors"
            >
              <Plus size={16} />
              <span>Upload Document</span>
            </button>
          )}
          {hasPermission(user?.role, 'REPORTS_CREATE') && (
            <button 
              onClick={() => handleQuickAction('/admin/reports')}
              className="flex items-center gap-2 px-4 py-2.5 bg-slate-700 text-white text-xs font-bold rounded-lg hover:bg-slate-850 transition-colors"
            >
              <FileSpreadsheet size={16} />
              <span>Upload Reports</span>
            </button>
          )}
        </div>
      </div>

      {/* Charts Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Chart 1: Income vs Expenditure */}
        <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm lg:col-span-2 flex flex-col h-80 sm:h-96">
          <h3 className="text-xs sm:text-sm font-bold text-gray-700 uppercase tracking-wider mb-4">Monthly Income vs Expenditure</h3>
          <div className="flex-1 min-h-0">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={safeCharts.monthlyComparison} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="month" tick={{ fontSize: 10 }} />
                <YAxis tick={{ fontSize: 10 }} />
                <Tooltip formatter={(value) => formatCurrency(value as number)} />
                <Legend wrapperStyle={{ fontSize: 11, paddingTop: 10 }} />
                <Bar dataKey="Income" fill="#10802E" radius={[4, 4, 0, 0]} />
                <Bar dataKey="Expenditure" fill="#EF4444" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* Chart 2: Budget by Department */}
        <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col h-80 sm:h-96">
          <h3 className="text-xs sm:text-sm font-bold text-gray-700 uppercase tracking-wider mb-4">Budget by Department</h3>
          {safeCharts.budgetByDepartment.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-gray-400 text-xs">
              {loading && !charts ? 'Loading chart...' : 'No budget allocations for this year'}
            </div>
          ) : (
            <div className="flex-1 min-h-0 relative">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={safeCharts.budgetByDepartment}
                    cx="50%"
                    cy="45%"
                    innerRadius={50}
                    outerRadius={80}
                    paddingAngle={2}
                    dataKey="value"
                  >
                    {safeCharts.budgetByDepartment.map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip formatter={(value) => formatCurrency(value as number)} />
                  <Legend 
                    layout="horizontal" 
                    verticalAlign="bottom" 
                    align="center"
                    wrapperStyle={{ fontSize: 10, paddingTop: 15 }}
                  />
                </PieChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Chart 3: Top Expenditures */}
        <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col h-80 sm:h-[400px]">
          <h3 className="text-xs sm:text-sm font-bold text-gray-700 uppercase tracking-wider mb-4">Expenditure by Department</h3>
          {safeCharts.expenditureBreakdown.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-gray-400 text-xs">
              {loading && !charts ? 'Loading chart...' : 'No approved expenditures recorded for this year'}
            </div>
          ) : (
            <div className="flex-1 min-h-0">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={safeCharts.expenditureBreakdown} layout="vertical" margin={{ top: 10, right: 10, left: 10, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" horizontal={false} />
                  <XAxis type="number" tick={{ fontSize: 10 }} />
                  <YAxis type="category" dataKey="category" tick={{ fontSize: 10 }} width={80} />
                  <Tooltip formatter={(value) => formatCurrency(value as number)} />
                  <Bar dataKey="value" fill="#274C0A" radius={[0, 4, 4, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* Recent Transactions Table */}
        <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm lg:col-span-2 flex flex-col h-80 sm:h-[400px]">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-xs sm:text-sm font-bold text-gray-700 uppercase tracking-wider">Recent Activity</h3>
            <button 
              onClick={() => handleQuickAction('/admin/income')}
              className="text-brand-primary font-bold text-xs hover:underline flex items-center gap-1 focus:outline-none"
            >
              <span>View Financial Ledger</span>
              <ArrowUpRight size={14} />
            </button>
          </div>
          
          <div className="flex-1 min-h-0 overflow-y-auto overflow-x-auto scroll-touch">
            {safeCharts.recentActivity.length === 0 ? (
              <div className="h-full flex items-center justify-center text-gray-400 text-xs">
                {loading && !charts ? 'Loading recent activities...' : 'No recent activities found'}
              </div>
            ) : (
              <table className="w-full min-w-[500px] text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-gray-200 text-gray-400 font-bold uppercase">
                    <th className="py-2">Date</th>
                    <th className="py-2">Type</th>
                    <th className="py-2">Details</th>
                    <th className="py-2">Department</th>
                    <th className="py-2 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 font-medium">
                  {safeCharts.recentActivity.map((act) => (
                    <tr key={`${act.tx_type}-${act.id}`} className="hover:bg-gray-50/50">
                      <td className="py-2.5 text-gray-500">{formatDate(act.date)}</td>
                      <td className="py-2.5">
                        <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                          act.tx_type === 'income' ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'
                        }`}>
                          {act.tx_type.toUpperCase()}
                        </span>
                      </td>
                      <td className="py-2.5 text-gray-800 font-semibold max-w-[200px] truncate" title={act.description}>
                        {act.description}
                      </td>
                      <td className="py-2.5 text-gray-500">{act.department}</td>
                      <td className={`py-2.5 text-right font-bold ${
                        act.tx_type === 'income' ? 'text-green-600' : 'text-red-600'
                      }`}>
                        {act.tx_type === 'income' ? '+' : '-'}{formatCurrency(act.amount)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>

      {/* SDG Coverage Summary Section */}
      <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-gray-100 pb-3">
          <div className="flex items-start gap-2.5">
            <Target size={19} className="text-brand-primary mt-0.5 flex-shrink-0" />
            <div>
              <h3 className="text-xs sm:text-sm font-bold text-gray-800 uppercase tracking-wider">
                SDG Coverage Summary
              </h3>
              <p className="text-[11px] text-gray-500 mt-0.5">
                Approved AIP projects ({activeSdgYear ? `FY ${activeSdgYear}` : 'All AIP Years'}). Click any SDG to view its associated projects.
              </p>
            </div>
          </div>

          <datalist id="dashboard-sdg-year-options">
            {availableYears.map(yr => (
              <option key={yr} value={yr} />
            ))}
          </datalist>
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5">
              <label htmlFor="sdg-aip-year-filter" className="text-[10px] font-bold uppercase tracking-wider text-gray-500">
                AIP Year
              </label>
              <input
                id="sdg-aip-year-filter"
                type="number"
                min={1900}
                max={9999}
                list="dashboard-sdg-year-options"
                placeholder="All Years (type year)"
                value={sdgYear}
                onChange={(e) => setSdgYear(e.target.value)}
                className="w-40 px-3 py-1.5 border border-gray-300 rounded-lg text-xs font-semibold bg-white text-gray-700 focus:outline-none focus:ring-1 focus:ring-brand-primary"
              />
              {sdgYear.trim() !== '' && (
                <button
                  type="button"
                  onClick={() => setSdgYear('')}
                  className="px-2 py-1.5 text-[11px] font-bold text-gray-600 bg-gray-100 hover:bg-gray-200 rounded-lg transition-colors"
                  title="Show all AIP years"
                >
                  All Years
                </button>
              )}
            </div>

            <button
              onClick={() => navigate(`/admin/budget${activeSdgYear ? `?year=${activeSdgYear}` : ''}`)}
              className="text-brand-primary font-bold text-xs hover:underline flex items-center gap-1 focus:outline-none"
            >
              <span>Open AIP Projects</span>
              <ArrowUpRight size={14} />
            </button>
          </div>
        </div>

        {/* Approved-Project Coverage Metrics */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="p-3.5 rounded-xl bg-emerald-50/70 border border-emerald-200">
            <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-700 block">
              Total Approved Projects
            </span>
            <span className="text-lg font-extrabold text-brand-secondary mt-0.5 block">
              {sdgSummary?.approvedTotalProjects ?? 0}
            </span>
            <span className="text-[10px] text-emerald-700 font-medium block mt-0.5">
              {sdgSummary?.approvedAlignedProjectsCount ?? 0} aligned with at least 1 SDG
            </span>
          </div>

          <div className="p-3.5 rounded-xl bg-gray-50 border border-gray-200">
            <span className="text-[10px] font-bold uppercase tracking-wider text-gray-500 block">
              Total SDGs Covered
            </span>
            <span className="text-lg font-extrabold text-brand-primary mt-0.5 block">
              {sdgSummary?.approvedActiveSdgsCount ?? 0} / 17
            </span>
            <span className="text-[10px] text-gray-500 font-medium block mt-0.5">
              UN Sustainable Development Goals covered
            </span>
          </div>

          <div className="p-3.5 rounded-xl bg-gray-50 border border-gray-200">
            <span className="text-[10px] font-bold uppercase tracking-wider text-gray-500 block">
              Total Approved Budget (No Double-Counting)
            </span>
            <span className="text-lg font-extrabold text-gray-800 mt-0.5 block">
              {formatCurrency(sdgSummary?.approvedTotalBudget ?? 0)}
            </span>
            <span className="text-[10px] text-gray-500 font-medium block mt-0.5">
              SDG-aligned: {formatCurrency(sdgSummary?.approvedAlignedBudgetTotal ?? 0)}
            </span>
          </div>
        </div>

        {/* All 17 SDGs Grid */}
        {(() => {
          const byId = new Map((sdgSummary?.sdgs || []).map(s => [s.id, s]));
          const all17Rows: SDGSummaryRow[] = UN_SDGS.map(base => {
            const found = byId.get(base.id);
            return found || {
              id: base.id,
              number: base.number,
              name: base.name,
              color: base.color,
              icon: base.iconKey,
              project_count: 0,
              total_budget: 0,
              approved_project_count: 0,
              approved_budget: 0
            };
          });

          return (
            <div className={`grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 transition-opacity ${sdgLoading ? 'opacity-60' : 'opacity-100'}`}>
              {all17Rows.map(sdg => {
                const meta = getSdgMeta(sdg.id);
                const Icon = meta?.icon || Target;
                const badgeTextColor = meta?.textColor || '#FFFFFF';
                const hasProjects = sdg.approved_project_count > 0;

                return (
                  <button
                    key={sdg.id}
                    type="button"
                    onClick={() => handleOpenSdgProjects(sdg)}
                    className={`p-3 rounded-xl border text-left transition-all flex items-center gap-3 focus:outline-none ${
                      hasProjects
                        ? 'border-gray-200 hover:border-brand-primary bg-white hover:bg-emerald-50/40 shadow-xs'
                        : 'border-gray-150 bg-gray-50/70 hover:bg-gray-100/70 opacity-80'
                    }`}
                    title={`View approved projects aligned with SDG ${sdg.number} – ${sdg.name}`}
                  >
                    <span
                      style={{ backgroundColor: sdg.color, color: badgeTextColor }}
                      className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 shadow-xs"
                    >
                      <Icon size={17} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[10px] font-extrabold text-gray-500 uppercase">SDG {sdg.number}</span>
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                          hasProjects ? 'bg-emerald-100 text-emerald-800' : 'bg-gray-200/70 text-gray-500'
                        }`}>
                          {sdg.approved_project_count} {sdg.approved_project_count === 1 ? 'project' : 'projects'}
                        </span>
                      </div>
                      <p className="text-xs font-bold text-gray-800 truncate mt-0.5" title={sdg.name}>{sdg.name}</p>
                      <p className={`text-xs font-extrabold mt-0.5 ${hasProjects ? 'text-brand-primary' : 'text-gray-400'}`}>
                        {formatCurrency(sdg.approved_budget)}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          );
        })()}
      </div>

      {/* SDG Associated Approved Projects Modal */}
      <Modal
        isOpen={selectedSdg !== null}
        onClose={() => setSelectedSdg(null)}
        title={selectedSdg ? `SDG ${selectedSdg.number} – ${selectedSdg.name} (${sdgYear ? `FY ${sdgYear}` : 'All Years'})` : 'SDG Projects'}
        size="lg"
      >
        {selectedSdg && (
          <div className="space-y-4">
            <div className="bg-white p-3.5 rounded-xl border border-gray-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="text-xs text-gray-600">
                Showing <strong>approved</strong> AIP projects (`Not Yet Started`, `Ongoing`, `Completed`) aligned with{' '}
                <strong>SDG {selectedSdg.number} – {selectedSdg.name}</strong>.
              </div>
              <div className="text-xs font-extrabold text-brand-primary whitespace-nowrap">
                {selectedSdg.approved_project_count} project(s) • {formatCurrency(selectedSdg.approved_budget)}
              </div>
            </div>

            {sdgProjectsLoading ? (
              <div className="py-10 text-center text-xs text-gray-500">Loading approved projects...</div>
            ) : sdgProjects.length === 0 ? (
              <div className="py-10 text-center bg-white rounded-xl border border-dashed border-gray-200 text-xs text-gray-500">
                No approved AIP projects aligned with SDG {selectedSdg.number} for {sdgYear ? `FY ${sdgYear}` : 'any year'}.
              </div>
            ) : (
              <div className="bg-white rounded-xl border border-gray-200 overflow-x-auto">
                <table className="w-full min-w-[560px] text-left text-xs border-collapse">
                  <thead>
                    <tr className="bg-gray-50 border-b border-gray-200 text-[10px] font-bold uppercase tracking-wider text-gray-500">
                      <th className="py-2.5 px-3">Project Title</th>
                      <th className="py-2.5 px-3">Department</th>
                      <th className="py-2.5 px-3 text-right">Approved Budget</th>
                      <th className="py-2.5 px-3 text-center">Implementation Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {sdgProjects.map(proj => (
                        <tr key={proj.id} className="hover:bg-gray-50/70">
                          <td className="py-2.5 px-3 font-bold text-gray-850">
                            <div>{proj.title}</div>
                            <span className="text-[10px] text-gray-400 font-medium">FY {proj.aip_year}</span>
                          </td>
                          <td className="py-2.5 px-3 text-gray-600">{proj.department}</td>
                          <td className="py-2.5 px-3 text-right font-bold text-brand-primary">
                            {formatCurrency(proj.allocated_amount)}
                          </td>
                          <td className="py-2.5 px-3 text-center">
                            <Badge text={formatImplementationStatus(proj.status)} variant={getImplementationBadgeVariant(proj.status)} />
                          </td>
                        </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setSelectedSdg(null)}
                className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => {
                  const id = selectedSdg.id;
                  setSelectedSdg(null);
                  navigate(`/admin/budget?sdg_id=${id}${sdgYear ? `&year=${sdgYear}` : ''}`);
                }}
                className="px-4 py-2 bg-brand-primary text-white rounded-lg text-xs font-bold hover:bg-brand-primary/95 flex items-center gap-1"
              >
                <span>Open in Budget Management</span>
                <ArrowUpRight size={14} />
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};

export default Dashboard;
