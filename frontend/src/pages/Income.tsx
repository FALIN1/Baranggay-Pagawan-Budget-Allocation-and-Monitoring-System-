import React, { useState, useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { useSearchParams } from 'react-router-dom';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { IncomeRecord } from '../types';
import { TransactionAttachment } from '../utils/financeTypes';
import { formatCurrency, formatDate, parseMoneyInput, validateMoneyInput } from '../utils/formatters';
import { buildCacheKey, getCachedEntry, setCachedEntry, invalidateYear } from '../utils/aipCache';
import { DEFAULT_FISCAL_YEAR, FALLBACK_FISCAL_YEARS, normalizeFiscalYears } from '../utils/fiscalYears';
import Table from '../components/Table';
import Modal from '../components/Modal';
import AttachmentPanel from '../components/AttachmentPanel';
import { Plus, Edit2, Trash2, Eye, Paperclip, Upload, RotateCcw } from 'lucide-react';
import { BarChart, Bar, ResponsiveContainer, XAxis, Tooltip } from 'recharts';

const DEPARTMENTS = [
  'General Administration',
  'Health',
  'Education',
  'Infrastructure',
  'Social Services',
  'Agriculture',
  'Disaster Risk Reduction (BDRRMF)',
  'Sangguniang Kabataan (SK)',
  'Technology',
  'Sports'
];
const INCOME_CATEGORIES = [
  'National Tax Allotment (NTA)',
  'LGU Financial Assistance',
  'Government Grants',
  'Government Fund Releases',
  'Business Permit',
  'Real Property Tax',
  'Service Fees',
  'Donations',
  'IRA',
  'SEF',
  'Other'
];
const SOURCES = [
  'National Tax Allotment (NTA)',
  'Financial Assistance from LGU',
  'Government Grants',
  'Government Fund Release',
  'Business Clearances & Permits',
  'Real Property Tax Collection',
  'Barangay Clearance & Service Fees',
  'Donations'
];
const FUNDING_SOURCES = ['General Fund', '20% BDF', 'BDRRMF 5%', 'SK Fund 10%', 'IRA', 'SEF'];
const INCOME_DOC_CATEGORIES = [
  'Fund Release Document',
  'Deposit Slip',
  'Official Receipt',
  'Financial Assistance Document',
  'Proof of Received Income'
];

type HydratedIncomeRecord = IncomeRecord & {
  fiscal_year?: number;
  funding_source?: string;
  attachments?: TransactionAttachment[];
  archived_attachments?: TransactionAttachment[];
  updated_by_name?: string;
};

export const Income: React.FC = () => {
  const { user } = useAuth();
  const [records, setRecords] = useState<HydratedIncomeRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [summary, setSummary] = useState({ thisMonth: 0, thisQuarter: 0, thisYear: 0 });

  // Filters
  const [yearFilter, setYearFilter] = useState(String(DEFAULT_FISCAL_YEAR));
  const [deptFilter, setDeptFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [availableYears, setAvailableYears] = useState<number[]>(FALLBACK_FISCAL_YEARS);
  const [eligibleYears, setEligibleYears] = useState<number[]>([]);

  // Modals
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingRecord, setEditingRecord] = useState<HydratedIncomeRecord | null>(null);
  const [viewingRecord, setViewingRecord] = useState<HydratedIncomeRecord | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);
  const [reverseTarget, setReverseTarget] = useState<HydratedIncomeRecord | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [modalFiles, setModalFiles] = useState<File[]>([]);
  const [modalFileCategory, setModalFileCategory] = useState(INCOME_DOC_CATEGORIES[0]);
  const [submitting, setSubmitting] = useState(false);

  const [searchParams] = useSearchParams();
  const isAdmin = ['creator', 'barangay_treasurer'].includes(user?.role || '');

  useEffect(() => {
    if (isAdmin && searchParams.get('action') === 'new') {
      setIsModalOpen(true);
    }
  }, [isAdmin, searchParams]);

  const { register, handleSubmit, reset, setValue, watch, formState: { errors } } = useForm({
    defaultValues: {
      source: '',
      amount: 0,
      date: new Date().toISOString().slice(0, 10),
      fiscal_year: new Date().getFullYear(),
      category: 'National Tax Allotment (NTA)',
      funding_source: 'General Fund',
      department: '',
      reference_number: '',
      description: ''
    }
  });

  const watchedDate = watch('date');
  const watchedCategory = watch('category');
  useEffect(() => {
    if (!editingRecord && watchedDate && /^\d{4}-\d{2}-\d{2}$/.test(watchedDate)) {
      const yr = parseInt(watchedDate.slice(0, 4), 10);
      if (eligibleYears.includes(yr)) {
        setValue('fiscal_year', yr);
      }
    }
  }, [watchedDate, editingRecord, eligibleYears, setValue]);

  useEffect(() => {
    if (watchedCategory === 'National Tax Allotment (NTA)') {
      setValue('funding_source', 'General Fund');
    }
  }, [watchedCategory, setValue]);

  const loadEligibleYears = async (): Promise<number[]> => {
    try {
      const res = await api.get('/income/eligible-years');
      if (Array.isArray(res.data) && res.data.length > 0) {
        const yrs = Array.from(new Set(res.data.map((y: any) => Number(y)).filter((n: number) => Number.isFinite(n) && n > 0))).sort((a, b) => b - a);
        setEligibleYears(yrs);
        return yrs;
      }
    } catch {
      // Fallback to aip-submissions check below
    }
    try {
      const subRes = await api.get('/budget/aip-submissions');
      const yrs = Array.from(
        new Set(
          (Array.isArray(subRes.data) ? subRes.data : [])
            .filter((s: any) => String(s?.status || '').trim().toLowerCase() === 'approved')
            .map((s: any) => Number(s.aip_year))
            .filter((n: number) => Number.isFinite(n) && n > 0)
        )
      ).sort((a, b) => b - a);
      setEligibleYears(yrs);
      return yrs;
    } catch {
      return eligibleYears;
    }
  };

  const fetchData = async (forceRefresh = false) => {
    const hasYear = Boolean(yearFilter && /^\d{4}$/.test(yearFilter));
    const filterKey = `${deptFilter}|${categoryFilter}|${startDate}|${endDate}|${searchQuery}`;
    const recCacheKey = buildCacheKey('income', hasYear ? yearFilter : 'all', filterKey);
    const sumCacheKey = buildCacheKey('income-summary', hasYear ? yearFilter : 'auto', 'summary');

    const cachedRecs = !forceRefresh ? getCachedEntry<HydratedIncomeRecord[]>(recCacheKey) : null;
    const cachedSum = !forceRefresh ? getCachedEntry<{ year?: number; thisMonth: number; thisQuarter: number; thisYear: number }>(sumCacheKey) : null;

    if (cachedRecs && cachedSum) {
      setRecords(cachedRecs.data);
      setSummary(cachedSum.data);
      setLoading(false);
      if (cachedRecs.isFresh && cachedSum.isFresh) {
        return;
      }
    } else {
      setLoading(true);
    }

    try {
      const summaryUrl = hasYear ? `/income/summary?year=${yearFilter}` : '/income/summary';
      const [recordsRes, summaryRes, yrsRes, eligYrs] = await Promise.all([
        api.get(`/income?year=${yearFilter}&department=${deptFilter}&category=${encodeURIComponent(categoryFilter)}&startDate=${startDate}&endDate=${endDate}&search=${encodeURIComponent(searchQuery)}`),
        api.get(summaryUrl),
        api.get('/dashboard/years').catch(() => ({ data: [] })),
        loadEligibleYears()
      ]);
      setRecords(recordsRes.data);
      setSummary(summaryRes.data);
      setCachedEntry(recCacheKey, recordsRes.data, 'income', hasYear ? yearFilter : 'all');
      setCachedEntry(sumCacheKey, summaryRes.data, 'income', hasYear ? yearFilter : 'all');
      if (Array.isArray(yrsRes.data) && yrsRes.data.length > 0) {
        setAvailableYears(normalizeFiscalYears(yrsRes.data));
      }
      if (Array.isArray(eligYrs)) {
        setEligibleYears(eligYrs);
      }
    } catch (err) {
      console.error('Error fetching income records:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, [yearFilter, deptFilter, categoryFilter, startDate, endDate, searchQuery]);

  const refreshViewingRecord = async (id: number) => {
    try {
      const res = await api.get(`/income/${id}`);
      setViewingRecord(res.data);
      fetchData();
    } catch (err) {
      console.error(err);
    }
  };

  const handleOpenView = async (record: HydratedIncomeRecord) => {
    setViewingRecord(record);
    try {
      const res = await api.get(`/income/${record.id}`);
      setViewingRecord(res.data);
    } catch {
      // Keep row snapshot if detail call fails
    }
  };

  const handleAddClick = async () => {
    setEditingRecord(null);
    setModalFiles([]);
    setModalFileCategory(INCOME_DOC_CATEGORIES[0]);
    const latestYrs = await loadEligibleYears();
    const yrs = latestYrs.length > 0 ? latestYrs : eligibleYears;
    const defaultFy = yearFilter && yrs.includes(parseInt(yearFilter, 10))
      ? parseInt(yearFilter, 10)
      : (yrs[0] || ('' as any));
    reset({
      source: '',
      amount: 0,
      date: new Date().toISOString().slice(0, 10),
      fiscal_year: defaultFy,
      category: 'National Tax Allotment (NTA)',
      funding_source: 'General Fund',
      department: '',
      reference_number: '',
      description: ''
    });
    setIsModalOpen(true);
  };

  const handleEditClick = async (record: HydratedIncomeRecord) => {
    setEditingRecord(record);
    setModalFiles([]);
    setModalFileCategory(INCOME_DOC_CATEGORIES[0]);
    await loadEligibleYears();
    reset({
      source: record.source,
      amount: record.amount,
      date: record.date.slice(0, 10),
      fiscal_year: record.fiscal_year || parseInt(record.date.slice(0, 4), 10),
      category: record.category,
      funding_source: record.funding_source || 'General Fund',
      department: record.department,
      reference_number: record.reference_number || '',
      description: record.description || ''
    });
    setIsModalOpen(true);
  };

  const onFormSubmit = async (data: any) => {
    const selectedFy = Number(data.fiscal_year);
    if (!selectedFy || !eligibleYears.includes(selectedFy)) {
      alert('No approved AIP found for this fiscal year. Income records can only be recorded for fiscal years with an approved AIP.');
      return;
    }
    setSubmitting(true);
    try {
      const parsedAmt = parseMoneyInput(data.amount);
      const formData = new FormData();
      formData.append('source', data.source);
      formData.append('amount', String(Number.isFinite(parsedAmt) ? parsedAmt : data.amount));
      formData.append('date', data.date);
      formData.append('fiscal_year', String(data.fiscal_year));
      const effectiveFundingSource =
        data.category === 'National Tax Allotment (NTA)'
          ? 'General Fund'
          : (data.funding_source || 'General Fund');
      formData.append('category', data.category);
      formData.append('funding_source', effectiveFundingSource);
      if (data.department) {
        formData.append('department', data.department);
      }
      formData.append('reference_number', data.reference_number || '');
      formData.append('description', data.description || '');
      formData.append('attachment_category', modalFileCategory);
      modalFiles.forEach(f => formData.append('files', f));

      if (editingRecord) {
        await api.put(`/income/${editingRecord.id}`, formData, {
          headers: { 'Content-Type': 'multipart/form-data' }
        });
      } else {
        await api.post('/income', formData, {
          headers: { 'Content-Type': 'multipart/form-data' }
        });
      }
      setIsModalOpen(false);
      setModalFiles([]);
      invalidateYear(data.fiscal_year || (data.date ? data.date.slice(0, 4) : null));
      fetchData(true);
    } catch (err: any) {
      alert(err.response?.data?.message || 'Error saving income record.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleteConfirmId) return;
    try {
      await api.delete(`/income/${deleteConfirmId}`);
      setDeleteConfirmId(null);
      invalidateYear();
      fetchData(true);
    } catch (err: any) {
      alert(err.response?.data?.message || 'Failed to delete record.');
      setDeleteConfirmId(null);
    }
  };

  const handleReverseSubmit = async () => {
    if (!reverseTarget || !reverseReason.trim()) return;
    try {
      await api.post(`/income/${reverseTarget.id}/reverse`, { reason: reverseReason.trim() });
      setReverseTarget(null);
      setReverseReason('');
      setViewingRecord(null);
      invalidateYear(reverseTarget.fiscal_year);
      fetchData(true);
    } catch (err: any) {
      alert(err.response?.data?.message || 'Failed to reverse income record.');
    }
  };

  const chartData = React.useMemo(() => {
    const map = new Map<string, number>();
    records.forEach(r => {
      map.set(r.category, (map.get(r.category) || 0) + r.amount);
    });
    return Array.from(map.entries()).map(([name, value]) => ({ name, value }));
  }, [records]);

  const columns = [
    {
      header: 'Date / FY',
      accessor: 'date',
      render: (row: HydratedIncomeRecord) => (
        <div>
          <p className="font-semibold text-gray-800">{formatDate(row.date)}</p>
          <span className="text-[10px] text-gray-500 font-bold">FY {row.fiscal_year || row.date?.slice(0, 4)}</span>
        </div>
      )
    },
    {
      header: 'Source & Category',
      accessor: 'source',
      render: (row: HydratedIncomeRecord) => (
        <div>
          <p className="font-bold text-gray-800">{row.source}</p>
          <span className="text-[10px] text-gray-500 font-medium block">{row.category}</span>
          <span className="text-[10px] text-brand-primary font-bold">Fund: {row.funding_source || 'General Fund'}</span>
        </div>
      )
    },
    {
      header: 'Amount Received',
      accessor: 'amount',
      render: (row: HydratedIncomeRecord) => (
        <span className="font-bold text-green-600">{formatCurrency(row.amount)}</span>
      )
    },
    { header: 'Reference No.', accessor: 'reference_number', render: (row: HydratedIncomeRecord) => row.reference_number || 'N/A' },
    {
      header: 'Docs',
      render: (row: HydratedIncomeRecord) => {
        const cnt = (row.attachments || []).length;
        return (
          <button
            type="button"
            onClick={() => handleOpenView(row)}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-bold border ${
              cnt > 0 ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-gray-50 text-gray-500 border-gray-200'
            }`}
          >
            <Paperclip size={12} />
            <span>{cnt}</span>
          </button>
        );
      }
    },
    { header: 'Recorded By', accessor: 'recorded_by_name' },
    {
      header: 'Actions',
      render: (row: HydratedIncomeRecord) => (
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => handleOpenView(row)}
            className="p-1.5 text-gray-600 hover:bg-gray-100 rounded-lg transition-colors focus:outline-none"
            title="View details & supporting documents"
          >
            <Eye size={15} />
          </button>
          {isAdmin && (
            <>
              <button
                onClick={() => handleEditClick(row)}
                className="p-1.5 text-blue-600 hover:bg-blue-50 rounded-lg transition-colors focus:outline-none"
                title="Edit record"
              >
                <Edit2 size={15} />
              </button>
              <button
                onClick={() => { setReverseTarget(row); setReverseReason(''); }}
                className="p-1.5 text-amber-600 hover:bg-amber-50 rounded-lg transition-colors focus:outline-none"
                title="Reverse income record (audit-safe)"
              >
                <RotateCcw size={14} />
              </button>
              <button
                onClick={() => setDeleteConfirmId(row.id)}
                className="p-1.5 text-red-600 hover:bg-red-50 rounded-lg transition-colors focus:outline-none"
                title="Delete record"
              >
                <Trash2 size={15} />
              </button>
            </>
          )}
        </div>
      )
    }
  ];

  return (
    <div className="space-y-6">
      <datalist id="income-year-options">
        {availableYears.map(yr => <option key={yr} value={yr} />)}
      </datalist>

      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-800">Income & Revenue Records</h1>
          <p className="text-xs sm:text-sm text-gray-500">
            Record actual money received (NTA, LGU financial assistance, grants, local collections) with supporting documents.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 sm:gap-3 w-full sm:w-auto">
          {isAdmin && (
            <button
              onClick={handleAddClick}
              className="flex items-center justify-center gap-2 px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 transition-colors focus:outline-none shadow-sm min-h-[38px] flex-1 sm:flex-none"
            >
              <Plus size={16} />
              <span>Record Income</span>
            </button>
          )}
        </div>
      </div>

      {/* KPI Cards & Chart */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="grid grid-cols-1 gap-4 lg:col-span-2">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
            <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col justify-between">
              <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">This Month</span>
              <span className="text-lg sm:text-xl font-bold text-green-600 mt-2">{formatCurrency(summary.thisMonth)}</span>
            </div>
            <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col justify-between">
              <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">This Quarter</span>
              <span className="text-lg sm:text-xl font-bold text-green-600 mt-2">{formatCurrency(summary.thisQuarter)}</span>
            </div>
            <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col justify-between">
              <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">
                {yearFilter && /^\d{4}$/.test(yearFilter) ? `FY ${yearFilter} Received` : 'This Year Received'}
              </span>
              <span className="text-lg sm:text-xl font-bold text-green-600 mt-2">{formatCurrency(summary.thisYear)}</span>
            </div>
          </div>

          {/* Filters Row */}
          <div className="bg-white p-3 sm:p-4 rounded-xl border border-gray-200 shadow-sm grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
            <div className="flex flex-col min-w-0">
              <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Fiscal Year</label>
              <input
                type="number"
                list="income-year-options"
                placeholder="All Years"
                value={yearFilter}
                onChange={(e) => setYearFilter(e.target.value)}
                className="w-full min-w-0 px-2.5 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none"
              />
            </div>

            <div className="flex flex-col min-w-0">
              <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Category</label>
              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                className="w-full min-w-0 px-2.5 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none"
              >
                <option value="">All Categories</option>
                {INCOME_CATEGORIES.map(cat => <option key={cat} value={cat}>{cat}</option>)}
              </select>
            </div>

            <div className="flex flex-col min-w-0">
              <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Department</label>
              <select
                value={deptFilter}
                onChange={(e) => setDeptFilter(e.target.value)}
                className="w-full min-w-0 px-2.5 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none"
              >
                <option value="">All Departments</option>
                {DEPARTMENTS.map(d => <option key={d} value={d}>{d}</option>)}
              </select>
            </div>

            <div className="flex flex-col min-w-0 sm:col-span-2">
              <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Date Range</label>
              <div className="grid grid-cols-2 gap-1.5 min-w-0">
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className="w-full min-w-0 px-1.5 py-1.5 border border-gray-300 rounded-lg text-xs focus:outline-none"
                />
                <input
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  className="w-full min-w-0 px-1.5 py-1.5 border border-gray-300 rounded-lg text-xs focus:outline-none"
                />
              </div>
            </div>

            <div className="flex flex-col min-w-0">
              <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Keywords</label>
              <input
                type="text"
                placeholder="Search source, ref..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full min-w-0 px-2.5 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs focus:outline-none"
              />
            </div>
          </div>
        </div>

        {/* Category Bar Chart */}
        <div className="bg-white p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col h-[180px] lg:h-auto">
          <span className="text-xs text-gray-400 font-bold uppercase tracking-wider mb-2">Revenue breakdown</span>
          {chartData.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-xs text-gray-400">No data to plot</div>
          ) : (
            <div className="flex-1 min-h-0">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chartData} margin={{ left: -20, right: 10, top: 10 }}>
                  <XAxis dataKey="name" tick={{ fontSize: 9 }} />
                  <Tooltip formatter={(value) => formatCurrency(value as number)} />
                  <Bar dataKey="value" fill="#10802E" radius={[3, 3, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </div>

      {/* Main Table */}
      <div id="income-table-container">
        <Table
          columns={columns}
          data={records}
          loading={loading}
          searchPlaceholder="Search revenue ledger..."
          searchKeys={['source', 'reference_number', 'description', 'funding_source']}
        />
      </div>

      {/* Add / Edit Modal */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        title={editingRecord ? 'Edit Income Record' : 'Record Actual Income Received'}
        size="lg"
      >
        <form onSubmit={handleSubmit(onFormSubmit)} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Income Source / Payer</label>
              <input
                type="text"
                list="sources-list"
                {...register('source', { required: 'Source name is required' })}
                placeholder="Ex. National Tax Allotment (NTA)"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              <datalist id="sources-list">
                {SOURCES.map(s => <option key={s} value={s} />)}
              </datalist>
              {errors.source && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.source.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Amount Received (₱)</label>
              <input
                type="text"
                inputMode="decimal"
                {...register('amount', {
                  required: 'Amount is required',
                  validate: v => validateMoneyInput(v)
                })}
                placeholder="Ex. 25,000.00"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.amount && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.amount.message}</p>}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Date Received</label>
              <input
                type="date"
                {...register('date', { required: 'Date is required' })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.date && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.date.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">AIP Fiscal Year</label>
              <select
                {...register('fiscal_year', {
                  required: 'No approved AIP found for this fiscal year. Income records can only be recorded for fiscal years with an approved AIP.',
                  valueAsNumber: true
                })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
              >
                {eligibleYears.length === 0 ? (
                  <option value="">No approved AIP available</option>
                ) : (
                  <>
                    <option value="">Select Approved AIP Fiscal Year...</option>
                    {eligibleYears.map(yr => (
                      <option key={yr} value={yr}>FY {yr} (Approved AIP)</option>
                    ))}
                  </>
                )}
              </select>
              {eligibleYears.length === 0 ? (
                <p className="text-red-600 text-[11px] mt-1 font-semibold">
                  No approved AIP found for this fiscal year. Income records can only be recorded for fiscal years with an approved AIP.
                </p>
              ) : errors.fiscal_year ? (
                <p className="text-red-500 text-[10px] mt-1 font-semibold">{String(errors.fiscal_year.message)}</p>
              ) : null}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Reference / OR #</label>
              <input
                type="text"
                {...register('reference_number')}
                placeholder="Ex. OR-2025-0012"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
            </div>
          </div>

          <div className={`grid grid-cols-1 ${watchedCategory === 'National Tax Allotment (NTA)' ? '' : 'sm:grid-cols-2'} gap-4`}>
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Income Category</label>
              <select
                {...register('category', { required: true })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
              >
                {INCOME_CATEGORIES.map(cat => <option key={cat} value={cat}>{cat}</option>)}
              </select>
            </div>

            {watchedCategory !== 'National Tax Allotment (NTA)' && (
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                  Ledger Account (Optional)
                </label>
                <select
                  {...register('funding_source')}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
                >
                  {FUNDING_SOURCES.map(fs => <option key={fs} value={fs}>{fs}</option>)}
                </select>
              </div>
            )}
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Description & Remarks</label>
            <textarea
              {...register('description')}
              rows={2}
              placeholder="Provide details about this income receipt..."
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
            />
          </div>

          {/* Multi-file Supporting Documents Upload */}
          <div className="bg-gray-50 p-3.5 rounded-xl border border-gray-200 space-y-2.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-bold uppercase tracking-wider text-gray-700">
                {editingRecord ? 'Attach Additional Supporting Documents (Existing Files Preserved)' : 'Supporting Documents (PDF, JPG, JPEG, PNG — Internal Only)'}
              </label>
            </div>
            <div className="flex flex-col sm:flex-row gap-2">
              <select
                value={modalFileCategory}
                onChange={(e) => setModalFileCategory(e.target.value)}
                className="px-3 py-2 border border-gray-300 rounded-lg text-xs bg-white focus:outline-none"
              >
                {INCOME_DOC_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
              <label className="flex-1 flex items-center justify-center gap-2 px-3 py-2 border border-dashed border-gray-300 rounded-lg bg-white hover:border-brand-primary cursor-pointer text-xs font-semibold text-gray-700">
                <Upload size={14} />
                <span className="truncate">
                  {modalFiles.length > 0
                    ? `${modalFiles.length} file(s) selected: ${modalFiles.map(f => f.name).join(', ')}`
                    : 'Choose fund release docs, deposit slips, ORs...'}
                </span>
                <input
                  type="file"
                  multiple
                  accept=".pdf,.jpg,.jpeg,.png"
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files) setModalFiles(Array.from(e.target.files));
                  }}
                />
              </label>
            </div>
            {editingRecord && (editingRecord.attachments || []).length > 0 && (
              <p className="text-[11px] text-emerald-700 font-semibold">
                {editingRecord.attachments?.length} existing attachment(s) will be preserved automatically.
              </p>
            )}
          </div>

          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2.5 sm:gap-3 pt-4 border-t border-gray-150">
            <button
              type="button"
              disabled={submitting}
              onClick={() => setIsModalOpen(false)}
              className="w-full sm:w-auto px-4 py-2.5 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 focus:outline-none min-h-[40px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="w-full sm:w-auto px-4 py-2.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 focus:outline-none min-h-[40px] disabled:opacity-50"
            >
              {submitting ? 'Saving...' : 'Save Record'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Income Details & Attachments Modal */}
      <Modal
        isOpen={viewingRecord !== null}
        onClose={() => setViewingRecord(null)}
        title={viewingRecord ? `Income Details — ${viewingRecord.source}` : 'Income Details'}
        size="lg"
      >
        {viewingRecord && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 bg-white p-4 rounded-xl border border-gray-200 text-xs">
              <div>
                <p className="text-[10px] font-bold uppercase text-gray-400">Amount Received</p>
                <p className="text-base font-extrabold text-green-600 mt-0.5">{formatCurrency(viewingRecord.amount)}</p>
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase text-gray-400">Date Received / FY</p>
                <p className="font-bold text-gray-800 mt-0.5">{formatDate(viewingRecord.date)} (FY {viewingRecord.fiscal_year})</p>
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase text-gray-400">Fund Account</p>
                <p className="font-bold text-brand-secondary mt-0.5">{viewingRecord.funding_source || 'General Fund'}</p>
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase text-gray-400">Category</p>
                <p className="font-semibold text-gray-800 mt-0.5">{viewingRecord.category}</p>
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase text-gray-400">Reference Number</p>
                <p className="font-semibold text-gray-800 mt-0.5">{viewingRecord.reference_number || 'N/A'}</p>
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase text-gray-400">Recorded By</p>
                <p className="font-semibold text-gray-800 mt-0.5">{viewingRecord.recorded_by_name || 'System Official'}</p>
              </div>
              <div className="col-span-2 sm:col-span-3">
                <p className="text-[10px] font-bold uppercase text-gray-400">Description</p>
                <p className="text-gray-700 mt-0.5">{viewingRecord.description || 'No remarks provided.'}</p>
              </div>
            </div>

            <AttachmentPanel
              targetType="income_record_id"
              targetId={viewingRecord.id}
              attachments={viewingRecord.attachments || []}
              archivedAttachments={viewingRecord.archived_attachments || []}
              categories={INCOME_DOC_CATEGORIES}
              canEdit={isAdmin}
              onChanged={() => refreshViewingRecord(viewingRecord.id)}
            />
          </div>
        )}
      </Modal>

      {/* Reverse Income Modal */}
      <Modal
        isOpen={reverseTarget !== null}
        onClose={() => setReverseTarget(null)}
        title="Reverse Income Transaction"
        size="sm"
      >
        {reverseTarget && (
          <div className="space-y-4">
            <p className="text-xs text-gray-600 leading-relaxed">
              Reversing <strong className="text-gray-900">{reverseTarget.source}</strong> ({formatCurrency(reverseTarget.amount)}) keeps the audit trail intact while deducting it from available cash balances.
            </p>
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">Reversal Reason (Required)</label>
              <textarea
                rows={3}
                value={reverseReason}
                onChange={(e) => setReverseReason(e.target.value)}
                placeholder="Explain why this entry is being reversed..."
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-xs focus:outline-none"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setReverseTarget(null)} className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700">
                Cancel
              </button>
              <button
                disabled={!reverseReason.trim()}
                onClick={handleReverseSubmit}
                className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-lg disabled:opacity-50"
              >
                Confirm Reversal
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Delete confirmation */}
      <Modal
        isOpen={deleteConfirmId !== null}
        onClose={() => setDeleteConfirmId(null)}
        title="Confirm Delete Record"
        size="sm"
      >
        <div className="text-center">
          <p className="text-sm text-gray-600 mb-6">Are you sure you want to delete this income record? Fund balances will be recalculated and attachment history preserved.</p>
          <div className="flex justify-center gap-3">
            <button onClick={() => setDeleteConfirmId(null)} className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 focus:outline-none">Cancel</button>
            <button onClick={handleDeleteConfirm} className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-bold rounded-lg focus:outline-none">Delete</button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default Income;
