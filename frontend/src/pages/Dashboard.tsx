import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { DashboardStats, DashboardCharts } from '../types';
import { formatCurrency, formatDate } from '../utils/formatters';
import { 
  BarChart, Bar, LineChart, Line, PieChart, Pie, Cell, 
  XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer 
} from 'recharts';
import { 
  Wallet, TrendingUp, TrendingDown, DollarSign, 
  Clock, FolderKanban, Plus, FileSpreadsheet, UserCog, ArrowUpRight, Target
} from 'lucide-react';
import { getSdgMeta, SDGDashboardSummary } from '../utils/sdgs';

const COLORS = ['#10802E', '#274C0A', '#1E40AF', '#854D0E', '#9D174D', '#15803D', '#4338CA'];

export const Dashboard: React.FC = () => {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [charts, setCharts] = useState<DashboardCharts | null>(null);
  const [sdgSummary, setSdgSummary] = useState<SDGDashboardSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedYear, setSelectedYear] = useState(2024);
  const [availableYears, setAvailableYears] = useState<number[]>([2024, 2025, 2026, 2027, 2028]);

  useEffect(() => {
    const fetchDashboardData = async () => {
      setLoading(true);
      try {
        const [statsRes, chartsRes, yearsRes] = await Promise.all([
          api.get(`/dashboard/stats?year=${selectedYear}`),
          api.get(`/dashboard/charts?year=${selectedYear}`),
          api.get('/dashboard/years').catch(() => ({ data: [] }))
        ]);
        setStats(statsRes.data);
        setCharts(chartsRes.data);
        setSdgSummary(chartsRes.data.sdgBreakdown || null);
        if (Array.isArray(yearsRes.data) && yearsRes.data.length > 0) {
          setAvailableYears(yearsRes.data);
        }
      } catch (err) {
        console.error('Failed to load dashboard data:', err);
      } finally {
        setLoading(false);
      }
    };

    fetchDashboardData();
  }, [selectedYear]);

  if (loading || !stats || !charts) {
    return (
      <div className="flex items-center justify-center min-h-[70vh]">
        <div className="flex flex-col items-center">
          <div className="inline-block animate-spin rounded-full h-10 w-10 border-4 border-brand-primary border-t-transparent"></div>
          <p className="mt-4 text-sm text-gray-500 font-medium">Loading Dashboard Data...</p>
        </div>
      </div>
    );
  }

  // Quick Action navigations based on roles
  const handleQuickAction = (route: string) => {
    navigate(route);
  };

  return (
    <div className="space-y-6">
      {/* Year Selector / Top row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-800">Welcome back, {user?.full_name}!</h1>
          <p className="text-xs sm:text-sm text-gray-500">Here's the financial status of Barangay Pagawan.</p>
        </div>
        <select
          value={selectedYear}
          onChange={(e) => setSelectedYear(parseInt(e.target.value, 10))}
          className="w-full sm:w-auto px-4 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white font-medium text-gray-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
        >
          {availableYears.map(yr => (
            <option key={yr} value={yr}>Fiscal Year {yr}</option>
          ))}
        </select>
      </div>

      {/* KPI Cards Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3 sm:gap-4">
        {/* Card 1: Annual Budget */}
        <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm flex items-center gap-4">
          <div className="p-3 bg-emerald-50 text-brand-primary rounded-lg">
            <Wallet size={24} />
          </div>
          <div>
            <p className="text-xs text-gray-400 font-bold uppercase tracking-wider">Annual Budget</p>
            <p className="text-sm font-bold text-gray-850 truncate">{formatCurrency(stats.totalBudget)}</p>
          </div>
        </div>

        {/* Card 2: Total Income */}
        <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm flex items-center gap-4">
          <div className="p-3 bg-blue-50 text-blue-600 rounded-lg">
            <TrendingUp size={24} />
          </div>
          <div>
            <p className="text-xs text-gray-400 font-bold uppercase tracking-wider">Total Income</p>
            <p className="text-sm font-bold text-gray-850 truncate">{formatCurrency(stats.totalIncome)}</p>
          </div>
        </div>

        {/* Card 3: Total Expenditure */}
        <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm flex items-center gap-4">
          <div className="p-3 bg-red-50 text-red-600 rounded-lg">
            <TrendingDown size={24} />
          </div>
          <div>
            <p className="text-xs text-gray-400 font-bold uppercase tracking-wider">Expenditures</p>
            <p className="text-sm font-bold text-gray-850 truncate">{formatCurrency(stats.totalExpenditure)}</p>
          </div>
        </div>

        {/* Card 4: Available Funds */}
        <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm flex items-center gap-4">
          <div className="p-3 bg-purple-50 text-purple-600 rounded-lg">
            <DollarSign size={24} />
          </div>
          <div>
            <p className="text-xs text-gray-400 font-bold uppercase tracking-wider">Available Funds</p>
            <p className="text-sm font-bold text-gray-850 truncate">{formatCurrency(stats.availableFunds)}</p>
          </div>
        </div>

        {/* Card 5: Pending Approvals */}
        <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm flex items-center gap-4">
          <div className="p-3 bg-amber-50 text-amber-600 rounded-lg">
            <Clock size={24} />
          </div>
          <div>
            <p className="text-xs text-gray-400 font-bold uppercase tracking-wider">Pending Vouchers</p>
            <p className="text-sm font-bold text-gray-850 truncate">{stats.pendingApprovals}</p>
          </div>
        </div>

        {/* Card 6: Active Projects */}
        <div className="bg-white p-4 rounded-xl border border-gray-200 shadow-sm flex items-center gap-4">
          <div className="p-3 bg-indigo-50 text-indigo-600 rounded-lg">
            <FolderKanban size={24} />
          </div>
          <div>
            <p className="text-xs text-gray-400 font-bold uppercase tracking-wider">Active Projects</p>
            <p className="text-sm font-bold text-gray-850 truncate">{stats.activeProjects}</p>
          </div>
        </div>
      </div>

      {/* Quick Actions Panel */}
      <div className="bg-white p-5 rounded-xl border border-gray-200 shadow-sm">
        <h3 className="text-sm font-bold text-gray-700 uppercase tracking-wider mb-4">Quick Actions</h3>
        <div className="flex flex-wrap gap-3">
          {['captain', 'treasurer'].includes(user?.role || '') && (
            <>
              <button 
                onClick={() => handleQuickAction('/admin/budget')}
                className="flex items-center gap-2 px-4 py-2.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 transition-colors"
              >
                <Plus size={16} />
                <span>Input Full Year AIP</span>
              </button>
              <button 
                onClick={() => handleQuickAction('/admin/income')}
                className="flex items-center gap-2 px-4 py-2.5 bg-emerald-700 text-white text-xs font-bold rounded-lg hover:bg-emerald-850 transition-colors"
              >
                <Plus size={16} />
                <span>Record Income</span>
              </button>
              <button 
                onClick={() => handleQuickAction('/admin/expenditures')}
                className="flex items-center gap-2 px-4 py-2.5 bg-amber-700 text-white text-xs font-bold rounded-lg hover:bg-amber-850 transition-colors"
              >
                <Plus size={16} />
                <span>Record Expenditure</span>
              </button>
            </>
          )}
          {user?.role === 'captain' && (
            <>
              <button 
                onClick={() => handleQuickAction('/admin/expenditures?status=pending')}
                className="flex items-center gap-2 px-4 py-2.5 bg-indigo-700 text-white text-xs font-bold rounded-lg hover:bg-indigo-850 transition-colors"
              >
                <Clock size={16} />
                <span>Approve Pending Vouchers</span>
              </button>
              <button 
                onClick={() => handleQuickAction('/admin/accounts')}
                className="flex items-center gap-2 px-4 py-2.5 bg-sky-700 text-white text-xs font-bold rounded-lg hover:bg-sky-850 transition-colors"
              >
                <UserCog size={16} />
                <span>Manage Users / Approve Residents</span>
              </button>
            </>
          )}
          {['captain', 'secretary'].includes(user?.role || '') && (
            <>
              <button 
                onClick={() => handleQuickAction('/admin/documents')}
                className="flex items-center gap-2 px-4 py-2.5 bg-teal-700 text-white text-xs font-bold rounded-lg hover:bg-teal-850 transition-colors"
              >
                <Plus size={16} />
                <span>Upload Official Document</span>
              </button>
              <button 
                onClick={() => handleQuickAction('/admin/reports')}
                className="flex items-center gap-2 px-4 py-2.5 bg-slate-700 text-white text-xs font-bold rounded-lg hover:bg-slate-850 transition-colors"
              >
                <FileSpreadsheet size={16} />
                <span>Create Report</span>
              </button>
            </>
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
              <BarChart data={charts.monthlyComparison} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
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
          {charts.budgetByDepartment.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-gray-400 text-xs">
              No planned budget for this year
            </div>
          ) : (
            <div className="flex-1 min-h-0 relative">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={charts.budgetByDepartment}
                    cx="50%"
                    cy="45%"
                    innerRadius={50}
                    outerRadius={80}
                    paddingAngle={2}
                    dataKey="value"
                  >
                    {charts.budgetByDepartment.map((entry, index) => (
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
          {charts.expenditureBreakdown.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-gray-400 text-xs">
              No approved expenditures recorded for this year
            </div>
          ) : (
            <div className="flex-1 min-h-0">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={charts.expenditureBreakdown} layout="vertical" margin={{ top: 10, right: 10, left: 10, bottom: 0 }}>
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
            {charts.recentActivity.length === 0 ? (
              <div className="h-full flex items-center justify-center text-gray-400 text-xs">
                No recent activities found
              </div>
            ) : (
              <table className="w-full min-w-[500px] text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-gray-200 text-gray-400 font-bold uppercase">
                    <th className="pb-2">Date</th>
                    <th className="pb-2">Type</th>
                    <th className="pb-2">Details</th>
                    <th className="pb-2">Department</th>
                    <th className="pb-2 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 font-medium">
                  {charts.recentActivity.map((act) => (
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

      {/* UN Sustainable Development Goals Alignment Overview */}
      <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Target size={18} className="text-brand-primary" />
            <div>
              <h3 className="text-xs sm:text-sm font-bold text-gray-700 uppercase tracking-wider">
                UN SDG Alignment — FY {selectedYear}
              </h3>
              <p className="text-[11px] text-gray-500">
                Overall Barangay Budget: <strong>{formatCurrency(sdgSummary?.overallTotalBudget ?? stats.totalBudget)}</strong> (distinct project total, no multi-SDG double-counting) • {sdgSummary?.alignedProjectsCount ?? 0} SDG-aligned project(s)
              </p>
            </div>
          </div>
          <button
            onClick={() => navigate(`/admin/budget?year=${selectedYear}`)}
            className="text-brand-primary font-bold text-xs hover:underline flex items-center gap-1 focus:outline-none self-start sm:self-auto"
          >
            <span>Open AIP Projects</span>
            <ArrowUpRight size={14} />
          </button>
        </div>

        {(() => {
          const activeSdgs = (sdgSummary?.sdgs || []).filter(s => s.project_count > 0);
          if (activeSdgs.length === 0) {
            return (
              <div className="p-4 text-center rounded-lg border border-dashed border-gray-200 bg-gray-50 text-xs text-gray-400">
                No FY {selectedYear} AIP projects are tagged with Sustainable Development Goals yet.
              </div>
            );
          }

          return (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {activeSdgs.map(sdg => {
                const meta = getSdgMeta(sdg.id);
                const Icon = meta?.icon || Target;
                const badgeTextColor = meta?.textColor || '#FFFFFF';
                return (
                  <button
                    key={sdg.id}
                    type="button"
                    onClick={() => navigate(`/admin/budget?year=${selectedYear}&sdg_id=${sdg.id}`)}
                    className="p-3 rounded-xl border border-gray-200 hover:border-brand-primary bg-gray-50/50 hover:bg-emerald-50/40 text-left transition-all flex items-center gap-3 focus:outline-none"
                    title={`View FY ${selectedYear} projects aligned with SDG ${sdg.number}`}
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
                        <span className="text-[10px] font-bold text-emerald-700">{sdg.project_count} proj</span>
                      </div>
                      <p className="text-xs font-bold text-gray-800 truncate">{sdg.name}</p>
                      <p className="text-xs font-extrabold text-brand-primary mt-0.5">{formatCurrency(sdg.total_budget)}</p>
                    </div>
                  </button>
                );
              })}
            </div>
          );
        })()}
      </div>
    </div>
  );
};

export default Dashboard;
