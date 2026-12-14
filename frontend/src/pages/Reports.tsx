import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useForm } from 'react-hook-form';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { BudgetReport } from '../types';
import { formatCurrency, formatDate } from '../utils/formatters';
import { exportTableToPDF } from '../utils/exporters';
import { downloadAuthenticatedDocument } from '../utils/fileDownload';
import { buildCacheKey, getCachedEntry, setCachedEntry, invalidateModule } from '../utils/aipCache';
import Table from '../components/Table';
import Modal from '../components/Modal';
import Badge from '../components/Badge';
import DocumentPreviewModal from '../components/DocumentPreviewModal';
import { Plus, Upload, Download, Eye, FileCheck, EyeOff, Edit2, Trash2, BarChart3, AlertCircle, CheckCircle2 } from 'lucide-react';
import pagawanSeal from '../assets/pagawan_seal.png';

const FINANCIAL_REPORT_CATEGORIES = [
  'Budget Report',
  'Budget Utilization Report',
  'Financial Performance Report',
  'Statement of Receipts and Expenditures (SRE)',
  'Other'
] as const;

const REPORT_ALLOWED_EXTS = ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.jpg', '.jpeg', '.png'];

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

  // Modals & Filters for Reports List
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [isUploadOpen, setIsUploadOpen] = useState(false);
  const [editingReport, setEditingReport] = useState<BudgetReport | null>(null);
  const [viewingReport, setViewingReport] = useState<any | null>(null);
  const [previewFileReport, setPreviewFileReport] = useState<{ id: number; title: string } | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Reports table filters
  const [reportCategoryFilter, setReportCategoryFilter] = useState('');
  const [reportYearFilter, setReportYearFilter] = useState('');
  const [reportPeriodFilter, setReportPeriodFilter] = useState('');
  const [reportSearchQuery, setReportSearchQuery] = useState('');

  // Upload form states
  const [uploadCategory, setUploadCategory] = useState<string>(FINANCIAL_REPORT_CATEGORIES[0]);
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadYear, setUploadYear] = useState<number>(2025);
  const [uploadPeriod, setUploadPeriod] = useState('Annual 2025');
  const [uploadQuarter, setUploadQuarter] = useState('');
  const [uploadDescription, setUploadDescription] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  // Edit form states
  const [editTitle, setEditTitle] = useState('');
  const [editCategory, setEditCategory] = useState<string>(FINANCIAL_REPORT_CATEGORIES[0]);
  const [editYear, setEditYear] = useState<number>(2025);
  const [editPeriod, setEditPeriod] = useState('');
  const [editQuarter, setEditQuarter] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const [previewStats, setPreviewStats] = useState<{
    actualIncomeReceived: number;
    totalActualExpenditures: number;
    approvedAipAllocation: number;
    actualAvailableFundBalance: number;
    pendingExpenditures: number;
  } | null>(null);
  const [calculating, setCalculating] = useState(false);

  const isCaptain = ['creator', 'barangay_captain'].includes(user?.role || '');
  const canGenerateReport = ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'].includes(user?.role || '');
  const canUploadReport = ['creator', 'barangay_treasurer'].includes(user?.role || '');
  const canEditReport = ['creator', 'barangay_treasurer'].includes(user?.role || '');
  const canDeleteReport = ['creator', 'barangay_captain', 'barangay_treasurer'].includes(user?.role || '');

  const { register, handleSubmit, watch, reset, formState: { errors } } = useForm({
    defaultValues: {
      title: '',
      category: FINANCIAL_REPORT_CATEGORIES[0] as string,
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
        category: data.category || FINANCIAL_REPORT_CATEGORIES[0],
        period: data.period,
        year: parseInt(data.year, 10),
        quarter: data.quarter !== '' ? parseInt(data.quarter, 10) : null,
        content: data.content
      };
      await api.post('/reports', payload);
      setIsCreateOpen(false);
      setBanner({ type: 'success', text: 'Financial report compiled from live database records.' });
      fetchReports();
    } catch (err: any) {
      setBanner({ type: 'error', text: err.response?.data?.message || 'Error generating report.' });
    }
  };

  const handleUploadSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setUploadError(null);
    if (!uploadTitle.trim() || !uploadPeriod.trim() || !uploadYear) {
      setUploadError('Report title, fiscal year, and reporting period are required.');
      return;
    }
    if (!uploadFile) {
      setUploadError('Please choose a supported financial report file to upload.');
      return;
    }
    const ext = `.${uploadFile.name.split('.').pop()?.toLowerCase() || ''}`;
    if (!REPORT_ALLOWED_EXTS.includes(ext)) {
      setUploadError('Unsupported file format. Allowed: PDF, DOC, DOCX, XLS, XLSX, CSV, JPG, JPEG, PNG.');
      return;
    }
    setUploadBusy(true);
    try {
      const formData = new FormData();
      formData.append('title', uploadTitle.trim());
      formData.append('category', uploadCategory);
      formData.append('year', String(uploadYear));
      formData.append('period', uploadPeriod.trim());
      if (uploadQuarter) formData.append('quarter', uploadQuarter);
      if (uploadDescription.trim()) formData.append('description', uploadDescription.trim());
      formData.append('file', uploadFile);

      await api.post('/reports/upload', formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      setIsUploadOpen(false);
      setUploadFile(null);
      setBanner({ type: 'success', text: `Uploaded "${uploadTitle.trim()}" securely to private storage.` });
      fetchReports();
    } catch (err: any) {
      setUploadError(err.response?.data?.message || 'Failed to upload financial report.');
    } finally {
      setUploadBusy(false);
    }
  };

  const openEditModal = (rep: BudgetReport) => {
    setEditingReport(rep);
    setEditTitle(rep.title || '');
    setEditCategory(rep.category || FINANCIAL_REPORT_CATEGORIES[0]);
    setEditYear(rep.year || 2025);
    setEditPeriod(rep.period || '');
    setEditQuarter(rep.quarter ? String(rep.quarter) : '');
    setEditDescription(rep.description || rep.content || '');
    setEditError(null);
  };

  const handleEditSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingReport) return;
    setEditError(null);
    setEditBusy(true);
    try {
      await api.put(`/reports/${editingReport.id}`, {
        title: editTitle.trim(),
        category: editCategory,
        year: editYear,
        period: editPeriod.trim(),
        quarter: editQuarter ? parseInt(editQuarter, 10) : null,
        description: editDescription.trim(),
        content: editDescription.trim()
      });
      setEditingReport(null);
      setBanner({ type: 'success', text: 'Report metadata updated successfully.' });
      fetchReports();
    } catch (err: any) {
      setEditError(err.response?.data?.message || 'Failed to update report metadata.');
    } finally {
      setEditBusy(false);
    }
  };

  const handlePublish = async (id: number) => {
    try {
      await api.put(`/reports/${id}/publish`);
      setBanner({ type: 'success', text: 'Report published and is now visible to residents.' });
      fetchReports();
      if (viewingReport && viewingReport.id === id) {
        setViewingReport((prev: any) => (prev ? { ...prev, status: 'published', published_by_name: user?.full_name } : null));
      }
    } catch (err: any) {
      setBanner({ type: 'error', text: err.response?.data?.message || 'Failed to publish report.' });
    }
  };

  const handleUnpublish = async (id: number) => {
    try {
      await api.put(`/reports/${id}/unpublish`);
      setBanner({ type: 'success', text: 'Report unpublished and hidden from public access.' });
      fetchReports();
      if (viewingReport && viewingReport.id === id) {
        setViewingReport((prev: any) => (prev ? { ...prev, status: 'draft', published_by_name: undefined } : null));
      }
    } catch (err: any) {
      setBanner({ type: 'error', text: err.response?.data?.message || 'Failed to unpublish report.' });
    }
  };

  const handleDelete = async () => {
    if (!deleteConfirmId) return;
    try {
      await api.delete(`/reports/${deleteConfirmId}`);
      setDeleteConfirmId(null);
      setBanner({ type: 'success', text: 'Financial report deleted successfully.' });
      fetchReports();
    } catch (err: any) {
      setBanner({ type: 'error', text: err.response?.data?.message || 'Failed to delete report.' });
      setDeleteConfirmId(null);
    }
  };

  const handleDownloadReportFile = async (row: BudgetReport) => {
    try {
      await downloadAuthenticatedDocument({
        docId: row.id,
        title: row.title,
        filePath: row.file_name || row.file_path || '',
        resourceBase: '/reports'
      });
    } catch (err: any) {
      setBanner({ type: 'error', text: err?.message || 'Failed to download report file.' });
    }
  };

  const triggerPDFExport = (reportId: string, title: string) => {
    exportTableToPDF(reportId, 'Official Financial Statement', `Barangay_Pagawan_Report_${title.replace(/\s+/g, '_')}`);
  };

  const availableReportYears = useMemo(() => {
    const yrs = new Set<number>(reports.map((r) => Number(r.year)).filter(Boolean));
    yrs.add(liveYear);
    return Array.from(yrs).sort((a, b) => b - a);
  }, [reports, liveYear]);

  const filteredReports = useMemo(() => {
    return reports.filter((r) => {
      if (reportCategoryFilter && (r.category || 'Budget Report') !== reportCategoryFilter) return false;
      if (reportYearFilter && String(r.year) !== reportYearFilter) return false;
      if (reportPeriodFilter) {
        if (reportPeriodFilter === 'annual' && r.quarter != null) return false;
        if (['1', '2', '3', '4'].includes(reportPeriodFilter) && String(r.quarter || '') !== reportPeriodFilter) return false;
      }
      return true;
    });
  }, [reports, reportCategoryFilter, reportYearFilter, reportPeriodFilter]);

  const columns = [
    {
      header: 'PERIOD / YEAR',
      accessor: 'title',
      render: (row: BudgetReport) => (
        <div className="max-w-[260px]">
          <p className="font-bold text-gray-850 truncate" title={row.title}>{row.title}</p>
          <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
            <span className="text-[10px] text-gray-400 font-bold uppercase tracking-wider">{row.period}</span>
            <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-brand-secondary text-[9px] font-bold">
              {row.category || 'Budget Report'}
            </span>
            <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${row.report_source === 'uploaded' ? 'bg-blue-50 text-blue-700' : 'bg-gray-100 text-gray-600'}`}>
              {row.report_source === 'uploaded' ? 'Uploaded File' : 'Generated'}
            </span>
          </div>
          {row.file_name && (
            <p className="text-[10px] text-gray-500 truncate mt-0.5" title={row.file_name}>{row.file_name}</p>
          )}
        </div>
      )
    },
    {
      header: 'AIP ALLOCATED BUDGET',
      accessor: 'total_budget',
      render: (row: any) => row.report_source === 'uploaded' && !row.total_budget ? '—' : formatCurrency(row.approved_budget ?? row.total_budget)
    },
    {
      header: 'NTA RECEIVED',
      accessor: 'total_income',
      render: (row: any) => row.report_source === 'uploaded' && !row.total_income ? '—' : <span className="font-semibold text-green-600">+{formatCurrency(row.total_income)}</span>
    },
    {
      header: 'ACTUAL EXPENDITURES',
      accessor: 'total_expenditure',
      render: (row: any) => row.report_source === 'uploaded' && !row.total_expenditure ? '—' : <span className="font-semibold text-red-600">-{formatCurrency(row.total_expenditure)}</span>
    },
    {
      header: 'REMAINING FUNDS',
      render: (row: any) => {
        if (row.report_source === 'uploaded' && row.available_balance == null && !row.total_income) return '—';
        const net = row.available_balance ?? row.available_fund_balance ?? ((row.total_income || 0) - (row.total_expenditure || 0));
        return (
          <span className={`font-bold ${net >= 0 ? 'text-green-700' : 'text-red-700'}`}>
            {formatCurrency(net)}
          </span>
        );
      }
    },
    {
      header: 'UPLOADED / DATE',
      render: (row: BudgetReport) => (
        <div className="text-xs">
          <p className="font-semibold text-gray-700">{row.uploaded_by_name || 'System'}</p>
          <p className="text-[10px] text-gray-400">{formatDate(row.created_at)}</p>
        </div>
      )
    },
    {
      header: 'STATUS',
      accessor: 'status',
      render: (row: BudgetReport) => <Badge text={row.status} variant={row.status === 'published' ? 'green' : 'gray'} />
    },
    {
      header: 'ACTIONS',
      render: (row: BudgetReport) => (
        <div className="flex items-center gap-1">
          <button
            onClick={() => row.file_path ? setPreviewFileReport({ id: row.id, title: row.title }) : setViewingReport(row)}
            className="p-1.5 bg-gray-50 text-brand-secondary hover:bg-emerald-50 hover:text-brand-primary rounded-lg transition-colors focus:outline-none"
            title={row.file_path ? 'Preview uploaded file' : 'View generated report'}
          >
            <Eye size={15} />
          </button>

          {row.file_path && (
            <button
              onClick={() => handleDownloadReportFile(row)}
              className="p-1.5 bg-gray-50 text-blue-600 hover:bg-blue-50 rounded-lg transition-colors focus:outline-none"
              title="Download report file"
            >
              <Download size={15} />
            </button>
          )}

          {canEditReport && (
            <button
              onClick={() => openEditModal(row)}
              className="p-1.5 bg-gray-50 text-amber-600 hover:bg-amber-50 rounded-lg transition-colors focus:outline-none"
              title="Edit report details"
            >
              <Edit2 size={15} />
            </button>
          )}

          {isCaptain && row.status === 'draft' && (
            <button
              onClick={() => handlePublish(row.id)}
              className="p-1.5 bg-gray-50 text-green-600 hover:bg-green-100 rounded-lg transition-colors focus:outline-none"
              title="Publish Report"
            >
              <FileCheck size={15} />
            </button>
          )}

          {isCaptain && row.status === 'published' && (
            <button
              onClick={() => handleUnpublish(row.id)}
              className="p-1.5 bg-gray-50 text-gray-600 hover:bg-gray-200 rounded-lg transition-colors focus:outline-none"
              title="Unpublish Report"
            >
              <EyeOff size={15} />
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

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
          {canGenerateReport && (
            <button
              onClick={() => {
                reset({
                  title: '',
                  category: FINANCIAL_REPORT_CATEGORIES[0],
                  period: `Annual ${liveYear}`,
                  year: liveYear,
                  quarter: '',
                  content: ''
                });
                setPreviewStats(null);
                setIsCreateOpen(true);
              }}
              className="flex items-center justify-center gap-2 px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 transition-colors focus:outline-none shadow-sm min-h-[38px] flex-1 sm:flex-none"
            >
              <Plus size={16} />
              <span>Generate Report</span>
            </button>
          )}

          {canUploadReport && (
            <button
              onClick={() => {
                setUploadCategory(FINANCIAL_REPORT_CATEGORIES[0]);
                setUploadTitle('');
                setUploadYear(liveYear);
                setUploadPeriod(`Annual ${liveYear}`);
                setUploadQuarter('');
                setUploadDescription('');
                setUploadFile(null);
                setUploadError(null);
                setIsUploadOpen(true);
              }}
              className="flex items-center justify-center gap-2 px-4 py-2 bg-brand-secondary text-white text-xs font-bold rounded-lg hover:opacity-95 transition-colors focus:outline-none shadow-sm min-h-[38px] flex-1 sm:flex-none"
            >
              <Upload size={16} />
              <span>Upload Report</span>
            </button>
          )}
        </div>
      </div>

      {banner && (
        <div
          className={`p-3 rounded-xl border text-xs font-semibold flex items-center justify-between gap-2 ${
            banner.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-red-50 border-red-200 text-red-700'
          }`}
        >
          <div className="flex items-center gap-2">
            {banner.type === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
            <span>{banner.text}</span>
          </div>
          <button onClick={() => setBanner(null)} className="text-[11px] font-bold underline">Dismiss</button>
        </div>
      )}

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

      {/* Reports Filter Bar */}
      <div className="bg-white p-3 sm:p-4 rounded-xl border border-gray-200 shadow-sm grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Report Category</label>
          <select
            value={reportCategoryFilter}
            onChange={(e) => setReportCategoryFilter(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-xs bg-white focus:outline-none"
          >
            <option value="">All Categories</option>
            {FINANCIAL_REPORT_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>{cat}</option>
            ))}
          </select>
        </div>

        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Fiscal Year</label>
          <select
            value={reportYearFilter}
            onChange={(e) => setReportYearFilter(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-xs bg-white focus:outline-none"
          >
            <option value="">All Years</option>
            {availableReportYears.map((yr) => (
              <option key={yr} value={String(yr)}>FY {yr}</option>
            ))}
          </select>
        </div>

        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Reporting Period</label>
          <select
            value={reportPeriodFilter}
            onChange={(e) => setReportPeriodFilter(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-xs bg-white focus:outline-none"
          >
            <option value="">All Periods</option>
            <option value="annual">Full Year / Annual</option>
            <option value="1">Q1 (Jan - Mar)</option>
            <option value="2">Q2 (Apr - Jun)</option>
            <option value="3">Q3 (Jul - Sep)</option>
            <option value="4">Q4 (Oct - Dec)</option>
          </select>
        </div>

        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Search Reports</label>
          <input
            type="text"
            placeholder="Search title, category, period..."
            value={reportSearchQuery}
            onChange={(e) => setReportSearchQuery(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-xs focus:outline-none"
          />
        </div>
      </div>

      {/* Compiled & Uploaded Reports Table */}
      <Table
        columns={columns}
        data={filteredReports}
        loading={loading}
        searchPlaceholder="Search financial reports..."
        searchKeys={['title', 'category', 'period', 'description', 'file_name', 'uploaded_by_name']}
        searchValue={reportSearchQuery}
        onSearchChange={setReportSearchQuery}
        resetPageKey={`${reportCategoryFilter}|${reportYearFilter}|${reportPeriodFilter}|${reportSearchQuery}`}
      />

      {/* Create / Generate Official Financial Report Modal */}
      <Modal
        isOpen={isCreateOpen}
        onClose={() => setIsCreateOpen(false)}
        title="Generate Official Financial Report"
        size="lg"
      >
        <form onSubmit={handleSubmit(handleCreateSubmit)} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Report Category</label>
              <select
                {...register('category', { required: true })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
              >
                {FINANCIAL_REPORT_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>{cat}</option>
                ))}
              </select>
            </div>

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
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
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
                {isCaptain && viewingReport.status === 'published' && (
                  <button
                    onClick={() => handleUnpublish(viewingReport.id)}
                    className="px-3 py-1.5 bg-gray-600 text-white text-xs font-bold rounded-md hover:bg-gray-700 transition-colors focus:outline-none min-h-[36px]"
                  >
                    Unpublish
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
                <span className="inline-block px-2.5 py-0.5 rounded-full bg-emerald-50 text-brand-secondary text-[10px] font-bold uppercase tracking-wider mb-1">
                  {viewingReport.category || 'Budget Report'}
                </span>
                <h1 className="text-sm sm:text-base md:text-lg font-bold uppercase tracking-wider text-gray-800">{viewingReport.title}</h1>
                <p className="text-xs text-gray-550 font-bold uppercase tracking-wider mt-0.5">
                  COVERING PERIOD: {viewingReport.period} | FY {viewingReport.year} | GENERATED: {formatDate(viewingReport.created_at)}
                </p>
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
                  <div className="flex justify-between border-b pb-1 sm:col-span-2">
                    <span className="text-gray-400 uppercase">Budget Utilization:</span>
                    <span className="font-bold text-brand-primary">
                      {Number(viewingReport.approved_budget ?? viewingReport.total_budget ?? 0) > 0
                        ? `${((Number(viewingReport.total_expenditure || 0) / Number(viewingReport.approved_budget ?? viewingReport.total_budget)) * 100).toFixed(2)}%`
                        : '0.00%'}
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
          <p className="text-sm text-gray-600 mb-6">Are you sure you want to permanently delete this financial report? This cannot be undone.</p>
          <div className="flex justify-center gap-3">
            <button onClick={() => setDeleteConfirmId(null)} className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 focus:outline-none">Cancel</button>
            <button onClick={handleDelete} className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-bold rounded-lg focus:outline-none">Delete</button>
          </div>
        </div>
      </Modal>

      {/* Upload Financial Report Modal (Treasurer & Creator) */}
      <Modal
        isOpen={isUploadOpen}
        onClose={() => setIsUploadOpen(false)}
        title="Upload Financial Report"
        size="lg"
      >
        <form onSubmit={handleUploadSubmit} className="space-y-4">
          {uploadError && (
            <div className="p-3 bg-red-50 border-l-4 border-red-500 rounded-r-lg text-xs font-semibold text-red-700 flex items-center gap-2">
              <AlertCircle size={16} />
              <span>{uploadError}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Report Category</label>
              <select
                value={uploadCategory}
                onChange={(e) => {
                  const nextCat = e.target.value;
                  setUploadCategory(nextCat);
                  if (nextCat !== 'Other' && !uploadTitle.trim()) {
                    setUploadTitle(`${nextCat} - FY ${uploadYear}`);
                  }
                }}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white focus:outline-none"
              >
                {FINANCIAL_REPORT_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>{cat}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                {uploadCategory === 'Other' ? 'Specific Report Title *' : 'Report Title *'}
              </label>
              <input
                type="text"
                required
                value={uploadTitle}
                onChange={(e) => setUploadTitle(e.target.value)}
                placeholder={uploadCategory === 'Other' ? 'Enter specific financial report title...' : `Ex. ${uploadCategory} FY ${uploadYear}`}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Fiscal Year *</label>
              <input
                type="number"
                required
                min={1900}
                max={9999}
                value={uploadYear}
                onChange={(e) => setUploadYear(parseInt(e.target.value, 10) || new Date().getFullYear())}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Reporting Period *</label>
              <input
                type="text"
                required
                value={uploadPeriod}
                onChange={(e) => setUploadPeriod(e.target.value)}
                placeholder="Ex. Annual 2025 or Q1 2025"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Quarter (Optional)</label>
              <select
                value={uploadQuarter}
                onChange={(e) => setUploadQuarter(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white focus:outline-none"
              >
                <option value="">Full Year / Annual</option>
                <option value="1">Q1 (Jan - Mar)</option>
                <option value="2">Q2 (Apr - Jun)</option>
                <option value="3">Q3 (Jul - Sep)</option>
                <option value="4">Q4 (Oct - Dec)</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Description</label>
            <textarea
              rows={3}
              value={uploadDescription}
              onChange={(e) => setUploadDescription(e.target.value)}
              placeholder="Optional summary or remarks for this financial report..."
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
              File Attachment (PDF, DOC, DOCX, XLS, XLSX, CSV, JPG, JPEG, PNG) *
            </label>
            <div className="flex items-center gap-3 p-3 border border-dashed border-gray-300 rounded-lg bg-gray-50 min-w-0">
              <input
                type="file"
                accept=".pdf,.doc,.docx,.xls,.xlsx,.csv,.jpg,.jpeg,.png"
                onChange={(e) => setUploadFile(e.target.files?.[0] || null)}
                className="block w-full min-w-0 text-xs text-gray-600 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-bold file:bg-brand-primary file:text-white hover:file:bg-brand-primary/90"
              />
            </div>
            {uploadFile && (
              <p className="text-[11px] text-gray-600 font-medium mt-1 truncate" title={uploadFile.name}>
                Selected: {uploadFile.name} ({(uploadFile.size / 1024).toFixed(1)} KB)
              </p>
            )}
          </div>

          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2.5 pt-4 border-t border-gray-150">
            <button
              type="button"
              onClick={() => setIsUploadOpen(false)}
              className="w-full sm:w-auto px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={uploadBusy}
              className="w-full sm:w-auto px-4 py-2 bg-brand-secondary text-white text-xs font-bold rounded-lg hover:opacity-95 disabled:opacity-50"
            >
              {uploadBusy ? 'Uploading...' : 'Upload Financial Report'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Edit Report Metadata Modal (Treasurer & Creator) */}
      <Modal
        isOpen={editingReport !== null}
        onClose={() => setEditingReport(null)}
        title="Edit Financial Report Details"
        size="md"
      >
        <form onSubmit={handleEditSubmit} className="space-y-4">
          {editError && (
            <div className="p-3 bg-red-50 border-l-4 border-red-500 rounded-r-lg text-xs font-semibold text-red-700 flex items-center gap-2">
              <AlertCircle size={16} />
              <span>{editError}</span>
            </div>
          )}

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Report Category</label>
            <select
              value={editCategory}
              onChange={(e) => setEditCategory(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white focus:outline-none"
            >
              {FINANCIAL_REPORT_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>{cat}</option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Report Title</label>
            <input
              type="text"
              required
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Fiscal Year</label>
              <input
                type="number"
                required
                min={1900}
                max={9999}
                value={editYear}
                onChange={(e) => setEditYear(parseInt(e.target.value, 10) || new Date().getFullYear())}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Reporting Period</label>
              <input
                type="text"
                required
                value={editPeriod}
                onChange={(e) => setEditPeriod(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Quarter</label>
              <select
                value={editQuarter}
                onChange={(e) => setEditQuarter(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white focus:outline-none"
              >
                <option value="">Annual</option>
                <option value="1">Q1</option>
                <option value="2">Q2</option>
                <option value="3">Q3</option>
                <option value="4">Q4</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Description</label>
            <textarea
              rows={3}
              value={editDescription}
              onChange={(e) => setEditDescription(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none"
            />
          </div>

          <div className="flex justify-end gap-2.5 pt-3 border-t border-gray-150">
            <button
              type="button"
              onClick={() => setEditingReport(null)}
              className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={editBusy}
              className="px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg disabled:opacity-50"
            >
              {editBusy ? 'Saving...' : 'Save Changes'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Preview Uploaded Financial Report File */}
      <DocumentPreviewModal
        docId={previewFileReport?.id ?? null}
        initialTitle={previewFileReport?.title}
        resourceBase="/reports"
        onClose={() => setPreviewFileReport(null)}
      />
    </div>
  );
};

export default Reports;
