import React, { useState, useEffect, useRef } from 'react';
import { useForm } from 'react-hook-form';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { BudgetReport } from '../types';
import { formatCurrency, formatDate } from '../utils/formatters';
import { exportTableToPDF } from '../utils/exporters';
import { buildCacheKey, getCachedEntry, setCachedEntry, invalidateModule } from '../utils/aipCache';
import Table from '../components/Table';
import Modal from '../components/Modal';
import Badge from '../components/Badge';
import { Plus, Download, Eye, FileCheck, Trash2, BarChart3 } from 'lucide-react';
import pagawanSeal from '../assets/pagawan_seal.png';

const DEPARTMENTS = [
  'General Administration',
  'Infrastructure',
  'Social Services',
  'Health',
  'Education',
  'Agriculture',
  'Disaster Risk Reduction (BDRRMF)',
  'Sangguniang Kabataan (SK)',
  'Technology',
  'Sports'
];

export const Reports: React.FC = () => {
  const { user } = useAuth();
  const [reports, setReports] = useState<BudgetReport[]>([]);
  const [loading, setLoading] = useState(true);

  // Live financial monitoring breakdown
  const [liveYear, setLiveYear] = useState<number>(2025);
  const [liveYearInput, setLiveYearInput] = useState<string>('2025');
  const [liveQuarter, setLiveQuarter] = useState<string>('');
  const [liveDept, setLiveDept] = useState<string>('');
  const [liveFundSource, setLiveFundSource] = useState<string>('');
  const [liveExpStatus, setLiveExpStatus] = useState<string>('');
  const [liveData, setLiveData] = useState<any>(null);
  const [liveLoading, setLiveLoading] = useState(true);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveTab, setLiveTab] = useState<'overview' | 'projects' | 'income' | 'funds' | 'revisions'>('overview');
  const liveRequestIdRef = useRef(0);
  const liveAbortRef = useRef<AbortController | null>(null);

  // Modals
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [viewingReport, setViewingReport] = useState<any | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);

  const [previewStats, setPreviewStats] = useState<{
    actualIncomeReceived: number;
    totalActualExpenditures: number;
    approvedAipAllocation: number;
    actualAvailableFundBalance: number;
    pendingExpenditures: number;
  } | null>(null);
  const [calculating, setCalculating] = useState(false);

  const isCaptain = ['creator', 'barangay_captain'].includes(user?.role || '');
  const isAdmin = ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'].includes(user?.role || '');
  const canDeleteReport = ['creator', 'barangay_captain', 'barangay_treasurer'].includes(user?.role || '');

  const { register, handleSubmit, watch, reset, formState: { errors } } = useForm({
    defaultValues: {
      title: '',
      period: 'Annual 2025',
      year: new Date().getFullYear(),
      quarter: '',
      content: ''
    }
  });

  const watchYear = watch('year');
  const watchQuarter = watch('quarter');

  useEffect(() => {
    if (!isCreateOpen) return;
    const calculatePreview = async () => {
      setCalculating(true);
      try {
        const res = await api.get(`/reports/live-summary?year=${watchYear || new Date().getFullYear()}&quarter=${watchQuarter || ''}`);
        setPreviewStats(res.data?.summary || null);
      } catch (err) {
        console.error(err);
      } finally {
        setCalculating(false);
      }
    };
    calculatePreview();
  }, [watchYear, watchQuarter, isCreateOpen]);

  const fetchReports = async (options?: { useCache?: boolean }) => {
    const useCache = options?.useCache ?? false;
    const cacheKey = buildCacheKey('reports', 'all', 'list');
    if (useCache) {
      const cached = getCachedEntry<BudgetReport[]>(cacheKey);
      if (cached) {
        setReports(cached.data);
        setLoading(false);
        if (cached.isFresh) return;
      } else {
        setLoading(true);
      }
    } else {
      invalidateModule('reports');
      setLoading(true);
    }
    try {
      const res = await api.get('/reports');
      const rows: BudgetReport[] = res.data || [];
      setReports(rows);
      setCachedEntry(cacheKey, rows, 'reports', 'all');
    } catch (err) {
      console.error('Failed to fetch reports:', err);
    } finally {
      setLoading(false);
    }
  };

  const fetchLiveSummary = async () => {
    const reqId = ++liveRequestIdRef.current;
    if (liveAbortRef.current) {
      liveAbortRef.current.abort();
    }
    const controller = new AbortController();
    liveAbortRef.current = controller;

    const params = new URLSearchParams();
    params.set('year', String(liveYear));
    if (liveQuarter) params.set('quarter', liveQuarter);
    if (liveDept) params.set('department', liveDept);
    if (liveFundSource) params.set('funding_source', liveFundSource);
    if (liveExpStatus) params.set('approval_status', liveExpStatus);
    const cacheKey = buildCacheKey('reports', liveYear, `live|${params.toString()}`);
    const cached = getCachedEntry<any>(cacheKey);
    if (cached) {
      setLiveData(cached.data);
      setLiveError(null);
      setLiveLoading(false);
      if (cached.isFresh) return;
    } else {
      setLiveLoading(true);
    }
    setLiveError(null);
    try {
      const res = await api.get(`/reports/live-summary?${params.toString()}`, {
        signal: controller.signal
      });
      if (reqId === liveRequestIdRef.current) {
        const nextData = res.data || null;
        setLiveData(nextData);
        setLiveError(null);
        if (nextData) {
          setCachedEntry(cacheKey, nextData, 'reports', liveYear);
        }
      }
    } catch (err: any) {
      if (err?.code === 'ERR_CANCELED' || err?.name === 'CanceledError' || err?.name === 'AbortError') {
        return;
      }
      console.error('Failed to load live summary:', err);
      if (reqId === liveRequestIdRef.current) {
        setLiveData(null);
        setLiveError(err?.response?.data?.message || 'Unable to load financial summary records from the database.');
      }
    } finally {
      if (reqId === liveRequestIdRef.current) {
        setLiveLoading(false);
      }
    }
  };

  useEffect(() => {
    fetchReports({ useCache: true });
    return () => {
      liveAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    fetchLiveSummary();
  }, [liveYear, liveQuarter, liveDept, liveFundSource, liveExpStatus]);

  const handleCreateSubmit = async (data: any) => {
    try {
      const payload = {
        title: data.title,
        period: data.period,
        year: parseInt(data.year, 10),
        quarter: data.quarter !== '' ? parseInt(data.quarter, 10) : null,
        content: data.content
      };
      await api.post('/reports', payload);
      setIsCreateOpen(false);
      fetchReports();
    } catch (err: any) {
      alert(err.response?.data?.message || 'Error generating report.');
    }
  };

  const handlePublish = async (id: number) => {
    try {
      await api.put(`/reports/${id}/publish`);
      fetchReports();
      if (viewingReport && viewingReport.id === id) {
        setViewingReport((prev: any) => (prev ? { ...prev, status: 'published', published_by_name: user?.full_name } : null));
      }
    } catch (err: any) {
      alert(err.response?.data?.message || 'Failed to publish report.');
    }
  };

  const handleDelete = async () => {
    if (!deleteConfirmId) return;
    try {
      await api.delete(`/reports/${deleteConfirmId}`);
      setDeleteConfirmId(null);
      fetchReports();
    } catch (err: any) {
      alert(err.response?.data?.message || 'Failed to delete report.');
      setDeleteConfirmId(null);
    }
  };

  const triggerPDFExport = (reportId: string, title: string) => {
    exportTableToPDF(reportId, 'Official Financial Statement', `Barangay_Pagawan_Report_${title.replace(/\s+/g, '_')}`);
  };

  const columns = [
    {
      header: 'PERIOD / YEAR',
      accessor: 'title',
      render: (row: any) => (
        <div>
          <p className="font-bold text-gray-850">{row.title}</p>
          <span className="text-[10px] text-gray-400 font-bold block uppercase tracking-wider">{row.period}</span>
        </div>
      )
    },
    {
      header: 'AIP ALLOCATED BUDGET',
      accessor: 'approved_budget',
      render: (row: any) => formatCurrency(row.approved_budget ?? row.total_budget)
    },
    {
      header: 'NTA RECEIVED',
      accessor: 'total_income',
      render: (row: any) => <span className="font-semibold text-green-600">+{formatCurrency(row.total_income)}</span>
    },
    {
      header: 'ACTUAL EXPENDITURES',
      accessor: 'total_expenditure',
      render: (row: any) => <span className="font-semibold text-red-600">-{formatCurrency(row.total_expenditure)}</span>
    },
    {
      header: 'REMAINING FUNDS',
      render: (row: any) => {
        const net = row.available_balance ?? row.available_fund_balance ?? ((row.total_income || 0) - (row.total_expenditure || 0));
        return (
          <span className={`font-bold ${net >= 0 ? 'text-green-700' : 'text-red-700'}`}>
            {formatCurrency(net)}
          </span>
        );
      }
    },
    {
      header: 'STATUS',
      accessor: 'status',
      render: (row: BudgetReport) => <Badge text={row.status} variant={row.status === 'published' ? 'green' : 'gray'} />
    },
    {
      header: 'ACTIONS',
      render: (row: BudgetReport) => (
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setViewingReport(row)}
            className="p-1.5 bg-gray-50 text-brand-secondary hover:bg-emerald-50 hover:text-brand-primary rounded-lg transition-colors focus:outline-none"
            title="View full report"
          >
            <Eye size={15} />
          </button>

          {isCaptain && row.status === 'draft' && (
            <button
              onClick={() => handlePublish(row.id)}
              className="p-1.5 bg-gray-50 text-green-600 hover:bg-green-100 rounded-lg transition-colors focus:outline-none"
              title="Publish Report"
            >
              <FileCheck size={15} />
            </button>
          )}

          {canDeleteReport && (
            <button
              onClick={() => setDeleteConfirmId(row.id)}
              className="p-1.5 bg-gray-50 text-red-600 hover:bg-red-50 rounded-lg transition-colors focus:outline-none"
              title="Delete Report"
            >
              <Trash2 size={15} />
            </button>
          )}
        </div>
      )
    }
  ];

  const liveSum = liveData?.summary;

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-800">Financial Reports &amp; Statements</h1>
          <p className="text-xs sm:text-sm text-gray-500">
            Real-time database financial summaries, variance monitoring, and official compiled statements.
          </p>
        </div>

        {isAdmin && (
          <button
            onClick={() => {
              reset({
                title: '',
                period: `Annual ${liveYear}`,
                year: liveYear,
                quarter: '',
                content: ''
              });
              setPreviewStats(null);
              setIsCreateOpen(true);
            }}
            className="flex items-center justify-center gap-2 px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 transition-colors focus:outline-none shadow-sm min-h-[38px] w-full sm:w-auto"
          >
            <Plus size={16} />
            <span>Upload Reports</span>
          </button>
        )}
      </div>

      {/* LIVE DATABASE MONITORING SECTION */}
      <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-gray-100 pb-3">
          <div className="flex items-center gap-2">
            <BarChart3 size={18} className="text-brand-primary" />
            <div>
              <h3 className="text-xs sm:text-sm font-bold uppercase tracking-wider text-gray-800">
                Live Financial Monitoring Summary (FY {liveYear}{liveQuarter ? ` Q${liveQuarter}` : ''})
              </h3>
              <p className="text-[11px] text-gray-500">
                Calculated directly from verified AIP Allocated Budget, NTA Received, Actual Expenditures, Remaining Funds, and Budget Revisions.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <input
              type="number"
              min={1900}
              max={9999}
              value={liveYearInput}
              onChange={(e) => {
                const raw = e.target.value;
                setLiveYearInput(raw);
                const parsed = parseInt(raw, 10);
                if (/^\d{4}$/.test(raw) && parsed >= 1900 && parsed <= 9999) {
                  setLiveYear(parsed);
                }
              }}
              onBlur={() => {
                const parsed = parseInt(liveYearInput, 10);
                if (!/^\d{4}$/.test(liveYearInput) || parsed < 1900 || parsed > 9999) {
                  setLiveYearInput(String(liveYear));
                }
              }}
              className="w-24 px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs font-bold"
            />
            <select
              value={liveQuarter}
              onChange={(e) => setLiveQuarter(e.target.value)}
              className="px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs bg-white"
            >
              <option value="">Full Year</option>
              <option value="1">Q1</option>
              <option value="2">Q2</option>
              <option value="3">Q3</option>
              <option value="4">Q4</option>
            </select>
            <select
              value={liveDept}
              onChange={(e) => setLiveDept(e.target.value)}
              className="px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs bg-white"
            >
              <option value="">All Departments</option>
              {DEPARTMENTS.map(d => <option key={d} value={d}>{d}</option>)}
            </select>
            <select
              value={liveFundSource}
              onChange={(e) => setLiveFundSource(e.target.value)}
              className="px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs bg-white"
            >
              <option value="">All Funding Sources</option>
              {['General Fund', '20% BDF', 'BDRRMF 5%', 'SK Fund 10%', 'IRA', 'SEF'].map(f => (
                <option key={f} value={f}>{f}</option>
              ))}
            </select>
            <select
              value={liveExpStatus}
              onChange={(e) => setLiveExpStatus(e.target.value)}
              className="px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs bg-white"
            >
              <option value="">All Disbursement Statuses</option>
              <option value="approved">Approved</option>
              <option value="pending">Pending</option>
              <option value="rejected">Rejected</option>
            </select>
          </div>
        </div>

        {liveLoading ? (
          <p className="text-xs text-gray-400 py-4 text-center">Calculating database records...</p>
        ) : liveError ? (
          <div className="p-4 bg-red-50 border border-red-200 rounded-lg text-center space-y-2">
            <p className="text-xs font-semibold text-red-700">{liveError}</p>
            <button
              type="button"
              onClick={fetchLiveSummary}
              className="px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white text-xs font-bold rounded-lg transition-colors focus:outline-none"
            >
              Retry
            </button>
          </div>
        ) : !liveSum ? (
          <div className="py-4 text-center space-y-2">
            <p className="text-xs text-gray-500">No financial records found for FY {liveYear}{liveQuarter ? ` Q${liveQuarter}` : ''}.</p>
            <button
              type="button"
              onClick={fetchLiveSummary}
              className="px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold rounded-lg transition-colors focus:outline-none"
            >
              Refresh
            </button>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div className="p-3 bg-emerald-50/60 border border-emerald-200 rounded-lg">
                <span className="text-[10px] font-bold uppercase text-gray-500 block">NTA Received</span>
                <span className="text-base font-extrabold text-green-700">{formatCurrency(liveSum.actualIncomeReceived)}</span>
              </div>
              <div className="p-3 bg-blue-50/60 border border-blue-200 rounded-lg">
                <span className="text-[10px] font-bold uppercase text-gray-500 block">AIP Allocated Budget</span>
                <span className="text-base font-extrabold text-blue-800">{formatCurrency(liveSum.approvedAipAllocation)}</span>
                <span className="text-[10px] text-gray-500 block">Status: {liveSum.aipStatus}</span>
              </div>
              <div className="p-3 bg-red-50/60 border border-red-200 rounded-lg">
                <span className="text-[10px] font-bold uppercase text-gray-500 block">Actual Expenditures</span>
                <span className="text-base font-extrabold text-red-700">{formatCurrency(liveSum.totalActualExpenditures)}</span>
                <span className="text-[10px] text-amber-700 block">Pending: {formatCurrency(liveSum.pendingExpenditures)}</span>
              </div>
              <div className="p-3 bg-purple-50/60 border border-purple-200 rounded-lg">
                <span className="text-[10px] font-bold uppercase text-gray-500 block">Remaining Funds</span>
                <span className="text-base font-extrabold text-purple-800">{formatCurrency(liveSum.actualAvailableFundBalance)}</span>
                <span className="text-[10px] text-gray-500 block">
                  Budget Revisions: {liveSum.approvedRevisionsCount} App / {liveSum.pendingRevisionsCount} Pend
                </span>
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5 border-b border-gray-100 pb-2 text-xs font-bold">
              {[
                { id: 'overview', label: 'By Department' },
                { id: 'funds', label: 'By Funding Source' },
                { id: 'income', label: 'By Income Source' },
                { id: 'projects', label: `AIP Projects (${liveData.byProject.length})` },
                { id: 'revisions', label: `Revisions (${liveData.revisions.length})` }
              ].map(t => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setLiveTab(t.id as any)}
                  className={`px-3 py-1 rounded-lg ${
                    liveTab === t.id ? 'bg-brand-primary text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="overflow-x-auto max-h-64 overflow-y-auto text-xs">
              {liveTab === 'overview' && (
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b text-[10px] uppercase text-gray-500">
                      <th className="py-2 pr-3">Department</th>
                      <th className="py-2 pr-3 text-right">Original AIP</th>
                      <th className="py-2 pr-3 text-right">Current AIP</th>
                      <th className="py-2 pr-3 text-right">Spent</th>
                      <th className="py-2 text-right">Remaining</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {liveData.byDepartment.length === 0 ? (
                      <tr><td colSpan={5} className="py-4 text-center text-gray-400">No department allocations found for this filter.</td></tr>
                    ) : liveData.byDepartment.map((d: any) => (
                      <tr key={d.department}>
                        <td className="py-2 pr-3 font-semibold text-gray-800">{d.department} ({d.project_count})</td>
                        <td className="py-2 pr-3 text-right text-gray-600">{formatCurrency(d.original_allocated)}</td>
                        <td className="py-2 pr-3 text-right font-bold text-gray-800">{formatCurrency(d.current_allocated)}</td>
                        <td className="py-2 pr-3 text-right text-red-600">{formatCurrency(d.actual_spent)}</td>
                        <td className="py-2 text-right font-bold text-emerald-700">{formatCurrency(d.remaining_allocation)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              {liveTab === 'funds' && (
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b text-[10px] uppercase text-gray-500">
                      <th className="py-2 pr-3">Funding Source</th>
                      <th className="py-2 pr-3 text-right">Received</th>
                      <th className="py-2 pr-3 text-right">Released</th>
                      <th className="py-2 pr-3 text-right">Disbursed</th>
                      <th className="py-2 text-right">Available Cash</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {liveData.byFundingSource.length === 0 ? (
                      <tr><td colSpan={5} className="py-4 text-center text-gray-400">No funding source records found for this filter.</td></tr>
                    ) : liveData.byFundingSource.map((f: any) => (
                      <tr key={f.fund_name}>
                        <td className="py-2 pr-3 font-semibold text-gray-800">{f.fund_name}</td>
                        <td className="py-2 pr-3 text-right text-green-700">{formatCurrency(f.received_amount)}</td>
                        <td className="py-2 pr-3 text-right text-blue-700">{formatCurrency(f.released_amount)}</td>
                        <td className="py-2 pr-3 text-right text-red-600">{formatCurrency(f.used_amount)}</td>
                        <td className="py-2 text-right font-bold text-emerald-700">{formatCurrency(f.available_amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              {liveTab === 'income' && (
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b text-[10px] uppercase text-gray-500">
                      <th className="py-2 pr-3">Income Source</th>
                      <th className="py-2 pr-3">Category</th>
                      <th className="py-2 pr-3">Fund</th>
                      <th className="py-2 pr-3 text-right">Tx Count</th>
                      <th className="py-2 text-right">Total Received</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {liveData.byIncomeSource.length === 0 ? (
                      <tr><td colSpan={5} className="py-4 text-center text-gray-400">No income transactions recorded for this period.</td></tr>
                    ) : liveData.byIncomeSource.map((inc: any, idx: number) => (
                      <tr key={idx}>
                        <td className="py-2 pr-3 font-semibold text-gray-800">{inc.source}</td>
                        <td className="py-2 pr-3 text-gray-600">{inc.category}</td>
                        <td className="py-2 pr-3 text-brand-secondary font-semibold">{inc.funding_source}</td>
                        <td className="py-2 pr-3 text-right">{inc.transaction_count}</td>
                        <td className="py-2 text-right font-bold text-green-700">{formatCurrency(inc.total_amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              {liveTab === 'projects' && (
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b text-[10px] uppercase text-gray-500">
                      <th className="py-2 pr-3">AIP Project</th>
                      <th className="py-2 pr-3">AIP Approval</th>
                      <th className="py-2 pr-3">Funding</th>
                      <th className="py-2 pr-3">Implementation</th>
                      <th className="py-2 pr-3 text-right">Original</th>
                      <th className="py-2 pr-3 text-right">Current</th>
                      <th className="py-2 pr-3 text-right">Spent</th>
                      <th className="py-2 text-right">Remaining</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {liveData.byProject.length === 0 ? (
                      <tr><td colSpan={8} className="py-4 text-center text-gray-400">No AIP projects found for this filter.</td></tr>
                    ) : liveData.byProject.map((p: any) => (
                      <tr key={p.id}>
                        <td className="py-2 pr-3 font-semibold text-gray-800 max-w-[200px] truncate">{p.title}</td>
                        <td className="py-2 pr-3">{p.approval_status}</td>
                        <td className="py-2 pr-3">{p.funding_status || '—'}</td>
                        <td className="py-2 pr-3">{p.implementation_status || 'Not Yet Started'}</td>
                        <td className="py-2 pr-3 text-right">{formatCurrency(p.original_allocated_amount)}</td>
                        <td className="py-2 pr-3 text-right font-bold">{formatCurrency(p.allocated_amount)}</td>
                        <td className="py-2 pr-3 text-right text-red-600">{formatCurrency(p.used_amount)}</td>
                        <td className="py-2 text-right font-bold text-emerald-700">{formatCurrency(p.remaining_allocation)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              {liveTab === 'revisions' && (
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b text-[10px] uppercase text-gray-500">
                      <th className="py-2 pr-3">Project</th>
                      <th className="py-2 pr-3">Status</th>
                      <th className="py-2 pr-3 text-right">Original</th>
                      <th className="py-2 pr-3 text-right">Requested</th>
                      <th className="py-2 text-right">Diff</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {liveData.revisions.length === 0 ? (
                      <tr><td colSpan={5} className="py-4 text-center text-gray-400">No AIP budget revisions for this fiscal year.</td></tr>
                    ) : liveData.revisions.map((r: any) => (
                      <tr key={r.id}>
                        <td className="py-2 pr-3 font-semibold text-gray-800">{r.project_title}</td>
                        <td className="py-2 pr-3 font-bold">{r.status}</td>
                        <td className="py-2 pr-3 text-right">{formatCurrency(r.original_amount)}</td>
                        <td className="py-2 pr-3 text-right font-bold">{formatCurrency(r.requested_amount)}</td>
                        <td className="py-2 text-right font-bold text-amber-700">
                          {r.difference_amount >= 0 ? '+' : ''}{formatCurrency(r.difference_amount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </>
        )}
      </div>

      {/* Compiled Reports Table */}
      <Table
        columns={columns}
        data={reports}
        loading={loading}
        searchPlaceholder="Search budget reports..."
        searchKeys={['title', 'period', 'content']}
      />

      {/* Create Modal */}
      <Modal
        isOpen={isCreateOpen}
        onClose={() => setIsCreateOpen(false)}
        title="Generate Official Budget Report"
        size="lg"
      >
        <form onSubmit={handleSubmit(handleCreateSubmit)} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Report Title</label>
              <input
                type="text"
                {...register('title', { required: 'Title is required' })}
                placeholder="Ex. Barangay Pagawan Annual Budget Report 2025"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.title && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.title.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Period (Text Display)</label>
              <input
                type="text"
                {...register('period', { required: 'Period is required' })}
                placeholder="Ex. FY 2025 (Jan - Dec)"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.period && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.period.message}</p>}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Fiscal Year</label>
              <input
                type="number"
                min={1900}
                max={9999}
                {...register('year', { required: true, valueAsNumber: true })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Quarter Filter</label>
              <select
                {...register('quarter')}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
              >
                <option value="">Full Year / Annual</option>
                <option value="1">Q1 (Jan - Mar)</option>
                <option value="2">Q2 (Apr - Jun)</option>
                <option value="3">Q3 (Jul - Sep)</option>
                <option value="4">Q4 (Oct - Dec)</option>
              </select>
            </div>
          </div>

          {/* Dynamic calculations preview panel */}
          <div className="p-4 bg-emerald-50/50 border border-emerald-200 rounded-xl space-y-3">
            <h4 className="text-xs font-bold text-brand-secondary uppercase tracking-wider">Live Database Calculations Preview</h4>
            {calculating ? (
              <p className="text-xs text-gray-400 italic">Recalculating ledger totals...</p>
            ) : previewStats ? (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-bold text-gray-700">
                <div>
                  <p className="text-[9px] text-gray-400 uppercase">AIP Allocated Budget</p>
                  <p className="text-sm font-bold mt-0.5 text-brand-secondary">{formatCurrency(previewStats.approvedAipAllocation)}</p>
                </div>
                <div>
                  <p className="text-[9px] text-gray-400 uppercase">NTA Received</p>
                  <p className="text-sm font-bold mt-0.5 text-green-600">{formatCurrency(previewStats.actualIncomeReceived)}</p>
                </div>
                <div>
                  <p className="text-[9px] text-gray-400 uppercase">Actual Expenditures</p>
                  <p className="text-sm font-bold mt-0.5 text-red-600">{formatCurrency(previewStats.totalActualExpenditures)}</p>
                </div>
                <div>
                  <p className="text-[9px] text-gray-400 uppercase">Remaining Funds</p>
                  <p className="text-sm font-bold mt-0.5 text-purple-700">{formatCurrency(previewStats.actualAvailableFundBalance)}</p>
                </div>
              </div>
            ) : (
              <p className="text-xs text-gray-400">Select year and quarter to preview ledger summaries.</p>
            )}
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Narrative &amp; Notes</label>
            <textarea
              {...register('content')}
              rows={4}
              placeholder="Provide narrative summarizing financial performance, completed projects, and variance explanations..."
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
            />
          </div>

          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2.5 sm:gap-3 pt-4 border-t border-gray-150">
            <button
              type="button"
              onClick={() => setIsCreateOpen(false)}
              className="w-full sm:w-auto px-4 py-2.5 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 focus:outline-none min-h-[40px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="w-full sm:w-auto px-4 py-2.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 focus:outline-none min-h-[40px]"
            >
              Compile Draft Report
            </button>
          </div>
        </form>
      </Modal>

      {/* View/PDF Modal */}
      <Modal
        isOpen={viewingReport !== null}
        onClose={() => setViewingReport(null)}
        title="Official Financial Report View"
        size="lg"
      >
        {viewingReport && (
          <div className="space-y-6">
            <div className="p-3 bg-gray-100 rounded-lg flex flex-wrap items-center justify-between gap-3">
              <span className="text-xs text-gray-500 font-semibold">
                Status: <span className="uppercase font-bold text-gray-700">{viewingReport.status}</span>
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => triggerPDFExport(`report-print-${viewingReport.id}`, viewingReport.title)}
                  className="flex items-center gap-1 px-3 py-1.5 bg-brand-primary text-white text-xs font-bold rounded-md hover:bg-brand-primary/95 transition-colors focus:outline-none min-h-[36px]"
                >
                  <Download size={14} />
                  <span>Download PDF</span>
                </button>
                {isCaptain && viewingReport.status === 'draft' && (
                  <button
                    onClick={() => handlePublish(viewingReport.id)}
                    className="px-3 py-1.5 bg-green-600 text-white text-xs font-bold rounded-md hover:bg-green-700 transition-colors focus:outline-none min-h-[36px]"
                  >
                    Publish Report
                  </button>
                )}
              </div>
            </div>

            <div
              id={`report-print-${viewingReport.id}`}
              className="p-4 sm:p-8 bg-white border border-gray-200 shadow-inner rounded-xl space-y-5 sm:space-y-6 text-gray-800 overflow-x-auto"
            >
              <div className="flex flex-col sm:flex-row items-center sm:items-start text-center sm:text-left gap-3 sm:gap-4 border-b border-brand-secondary pb-4">
                <div className="w-24 h-24 sm:w-28 sm:h-28 rounded-full border-2 border-brand-primary bg-black overflow-hidden shadow-md flex-shrink-0">
                  <img
                    src={pagawanSeal}
                    alt="Barangay Pagawan Seal"
                    className="w-full h-full object-cover scale-[1.03] block"
                  />
                </div>
                <div>
                  <h2 className="text-sm sm:text-base font-bold text-brand-secondary tracking-wide uppercase leading-tight">Barangay Pagawan</h2>
                  <p className="text-xs text-gray-500 font-semibold">MUNICIPALITY OF MANTICAO, MISAMIS ORIENTAL</p>
                  <p className="text-[10px] text-gray-400 font-medium">OFFICE OF THE BARANGAY CAPTAIN</p>
                </div>
              </div>

              <div className="text-center">
                <h1 className="text-sm sm:text-base md:text-lg font-bold uppercase tracking-wider text-gray-800">{viewingReport.title}</h1>
                <p className="text-xs text-gray-550 font-bold uppercase tracking-wider mt-0.5">COVERING PERIOD: {viewingReport.period}</p>
              </div>

              <div className="bg-gray-50 p-3 sm:p-4 rounded-xl border border-gray-150 space-y-3">
                <h3 className="text-xs font-bold text-brand-secondary uppercase tracking-wider">Financial Summary</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 sm:gap-4 text-xs font-semibold">
                  <div className="flex justify-between border-b pb-1">
                    <span className="text-gray-400 uppercase">AIP Allocated Budget:</span>
                    <span className="font-bold">{formatCurrency(viewingReport.approved_budget ?? viewingReport.total_budget)}</span>
                  </div>
                  <div className="flex justify-between border-b pb-1">
                    <span className="text-gray-400 uppercase">NTA Received:</span>
                    <span className="font-bold text-green-600">{formatCurrency(viewingReport.total_income)}</span>
                  </div>
                  <div className="flex justify-between border-b pb-1">
                    <span className="text-gray-400 uppercase">Actual Expenditures:</span>
                    <span className="font-bold text-red-600">{formatCurrency(viewingReport.total_expenditure)}</span>
                  </div>
                  <div className="flex justify-between border-b pb-1">
                    <span className="text-gray-400 uppercase">Remaining Funds:</span>
                    <span className="font-bold text-green-700">
                      {formatCurrency(viewingReport.available_balance ?? viewingReport.available_fund_balance ?? ((viewingReport.total_income || 0) - (viewingReport.total_expenditure || 0)))}
                    </span>
                  </div>
                </div>
              </div>

              <div className="space-y-2 whitespace-pre-line text-xs sm:text-sm leading-relaxed text-gray-700">
                <h3 className="text-xs font-bold text-brand-secondary uppercase tracking-wider border-b pb-1">Narrative Report &amp; Remarks</h3>
                <p>{viewingReport.content || 'No narrative notes compiled for this report.'}</p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 sm:gap-12 pt-6 sm:pt-12 text-xs font-bold">
                <div className="text-center">
                  <p className="border-b border-gray-400 pb-1 mx-auto max-w-[180px]">
                    {viewingReport.published_by_name || 'Hon. Barangay Captain'}
                  </p>
                  <p className="text-[10px] text-gray-400 uppercase font-semibold mt-1">Barangay Captain</p>
                  {viewingReport.published_at && (
                    <span className="text-[9px] text-gray-400 block font-normal mt-0.5">Approved: {formatDate(viewingReport.published_at)}</span>
                  )}
                </div>
                <div className="text-center">
                  <p className="border-b border-gray-400 pb-1 mx-auto max-w-[180px]">Hon. Barangay Treasurer</p>
                  <p className="text-[10px] text-gray-400 uppercase font-semibold mt-1">Barangay Treasurer</p>
                  <span className="text-[9px] text-gray-400 block font-normal mt-0.5">Recorded: {formatDate(viewingReport.created_at)}</span>
                </div>
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* Delete confirmation */}
      <Modal
        isOpen={deleteConfirmId !== null}
        onClose={() => setDeleteConfirmId(null)}
        title="Confirm Report Deletion"
        size="sm"
      >
        <div className="text-center">
          <p className="text-sm text-gray-600 mb-6">Are you sure you want to permanently delete this compiled budget report? This cannot be undone.</p>
          <div className="flex justify-center gap-3">
            <button onClick={() => setDeleteConfirmId(null)} className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 focus:outline-none">Cancel</button>
            <button onClick={handleDelete} className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-bold rounded-lg focus:outline-none">Delete</button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default Reports;
