import React, { useState, useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { useSearchParams } from 'react-router-dom';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { ExpenditureRecord, BudgetItem } from '../types';
import { TransactionAttachment } from '../utils/financeTypes';
import { formatCurrency, formatDate } from '../utils/formatters';
import { buildCacheKey, getCachedEntry, setCachedEntry, invalidateYear, invalidateModule } from '../utils/aipCache';
import { DEFAULT_FISCAL_YEAR, FALLBACK_FISCAL_YEARS, normalizeFiscalYears } from '../utils/fiscalYears';
import Table from '../components/Table';
import Modal from '../components/Modal';
import Badge from '../components/Badge';
import AttachmentPanel from '../components/AttachmentPanel';
import { Plus, Check, X, AlertCircle, Eye, Paperclip, Edit2, Trash2, Upload, RotateCcw } from 'lucide-react';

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

const EXPENSE_CATEGORIES = ['Capital Outlay', 'MOOE', 'Personal Services'];

const EXP_DOC_CATEGORIES = [
  'Disbursement Voucher (DV)',
  'Official Receipt (OR)',
  'Sales Invoice',
  'Purchase Order',
  'Delivery Receipt',
  'Inspection and Acceptance Report',
  'Other Supporting Document'
];

type HydratedExpenditure = ExpenditureRecord & {
  aip_year?: number;
  expense_category?: string;
  rejection_reason?: string;
  attachments?: TransactionAttachment[];
  archived_attachments?: TransactionAttachment[];
};

type BudgetProjectChoice = BudgetItem & {
  approval_status?: string;
};

export const Expenditures: React.FC = () => {
  const { user } = useAuth();
  const [expenditures, setExpenditures] = useState<HydratedExpenditure[]>([]);
  const [budgetItems, setBudgetItems] = useState<BudgetProjectChoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<number | null>(null);

  // Filters
  const [yearFilter, setYearFilter] = useState(String(DEFAULT_FISCAL_YEAR));
  const [deptFilter, setDeptFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [availableYears, setAvailableYears] = useState<number[]>(FALLBACK_FISCAL_YEARS);

  // Modals
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingExp, setEditingExp] = useState<HydratedExpenditure | null>(null);
  const [modalAipYear, setModalAipYear] = useState<string>('');
  const [modalDepartment, setModalDepartment] = useState<string>('');
  const [viewingExp, setViewingExp] = useState<HydratedExpenditure | null>(null);
  const [decisionModal, setDecisionModal] = useState<{ id: number; action: 'approved' | 'rejected' } | null>(null);
  const [rejectionReason, setRejectionReason] = useState('');
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);
  const [reverseTarget, setReverseTarget] = useState<HydratedExpenditure | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [modalFiles, setModalFiles] = useState<File[]>([]);
  const [modalFileCategory, setModalFileCategory] = useState(EXP_DOC_CATEGORIES[0]);
  const [submitting, setSubmitting] = useState(false);

  const [searchParams] = useSearchParams();
  const isTreasurer = user?.role === 'barangay_treasurer';
  const isCaptain = ['creator', 'barangay_captain'].includes(user?.role || '');
  const isAdmin = ['creator', 'barangay_treasurer'].includes(user?.role || '');

  useEffect(() => {
    if (isAdmin && searchParams.get('action') === 'new') {
      setIsModalOpen(true);
    }
  }, [isAdmin, searchParams]);

  const { register, handleSubmit, reset, watch, setValue, formState: { errors } } = useForm({
    defaultValues: {
      budget_item_id: '',
      description: '',
      amount: 0,
      date: new Date().toISOString().slice(0, 10),
      department: 'General Administration',
      expense_category: 'MOOE',
      aip_year: new Date().getFullYear(),
      payee: '',
      voucher_number: ''
    }
  });

  const selectedBudgetItemId = watch('budget_item_id');
  const selectedProject = budgetItems.find(item => item.id === parseInt(selectedBudgetItemId, 10)) || null;
  const modalYearOptions = Array.from(new Set([...availableYears, ...budgetItems.map(b => b.aip_year).filter(Boolean)])).sort((a, b) => b - a);
  const modalYearProjects = modalAipYear
    ? budgetItems.filter(item => String(item.aip_year) === modalAipYear)
    : budgetItems;
  const modalDeptOptions = Array.from(new Set(modalYearProjects.map(item => item.department).filter(Boolean))).sort();
  const filteredModalProjects = modalDepartment
    ? modalYearProjects.filter(item => item.department === modalDepartment)
    : modalYearProjects;

  useEffect(() => {
    if (selectedBudgetItemId) {
      const selectedItem = budgetItems.find(item => item.id === parseInt(selectedBudgetItemId, 10));
      if (selectedItem) {
        setValue('department', selectedItem.department);
        setValue('expense_category', selectedItem.category);
        setValue('aip_year', selectedItem.aip_year);
      }
    }
  }, [selectedBudgetItemId, budgetItems, setValue]);

  const fetchData = async (forceRefresh = false) => {
    const yrKey = yearFilter && /^\d{4}$/.test(yearFilter) ? yearFilter : 'all';
    const filterKey = `${deptFilter}|${statusFilter}|${startDate}|${endDate}|${searchQuery}`;
    const expCacheKey = buildCacheKey('expenditures', yrKey, filterKey);
    const budgetCacheKey = buildCacheKey('budget', 'all', '|||');

    const cachedExp = !forceRefresh ? getCachedEntry<HydratedExpenditure[]>(expCacheKey) : null;
    const cachedBudget = !forceRefresh ? getCachedEntry<BudgetProjectChoice[]>(budgetCacheKey) : null;

    const filterEligibleProjects = (list: BudgetProjectChoice[]) =>
      (list || []).filter((item: BudgetProjectChoice) =>
        item.approval_status === 'Approved' &&
        item.status !== 'pending_documents' &&
        item.status !== 'cancelled'
      );

    if (cachedExp && cachedBudget) {
      setExpenditures(cachedExp.data);
      setBudgetItems(filterEligibleProjects(cachedBudget.data));
      setLoading(false);
      if (cachedExp.isFresh && cachedBudget.isFresh) return;
    } else {
      setLoading(true);
    }

    try {
      const [expRes, budgetRes, yrsRes] = await Promise.all([
        api.get(`/expenditures?year=${yearFilter}&department=${deptFilter}&status=${statusFilter}&startDate=${startDate}&endDate=${endDate}&search=${encodeURIComponent(searchQuery)}`),
        cachedBudget?.isFresh ? Promise.resolve({ data: cachedBudget.data }) : api.get('/budget'),
        api.get('/dashboard/years').catch(() => ({ data: [] }))
      ]);
      setExpenditures(expRes.data);
      setCachedEntry(expCacheKey, expRes.data, 'expenditures', yrKey);
      if (!cachedBudget?.isFresh) {
        setCachedEntry(budgetCacheKey, budgetRes.data, 'budget', 'all');
      }
      setBudgetItems(filterEligibleProjects(budgetRes.data));
      if (Array.isArray(yrsRes.data) && yrsRes.data.length > 0) {
        setAvailableYears(normalizeFiscalYears(yrsRes.data));
      }
    } catch (err) {
      console.error('Failed to load expenditures:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, [yearFilter, deptFilter, statusFilter, startDate, endDate, searchQuery]);

  const refreshViewingExp = async (id: number) => {
    try {
      const res = await api.get(`/expenditures/${id}`);
      setViewingExp(res.data);
      fetchData();
    } catch (err) {
      console.error(err);
    }
  };

  const handleOpenView = async (row: HydratedExpenditure) => {
    setViewingExp(row);
    try {
      const res = await api.get(`/expenditures/${row.id}`);
      setViewingExp(res.data);
    } catch {
      // keep row copy
    }
  };

  const handleAddClick = () => {
    setEditingExp(null);
    setModalFiles([]);
    setModalFileCategory(EXP_DOC_CATEGORIES[0]);
    const defaultFy = yearFilter || (budgetItems[0]?.aip_year ? String(budgetItems[0].aip_year) : String(availableYears[0] || new Date().getFullYear()));
    setModalAipYear(defaultFy);
    setModalDepartment(deptFilter || '');
    reset({
      budget_item_id: '',
      description: '',
      amount: 0,
      date: new Date().toISOString().slice(0, 10),
      department: 'General Administration',
      expense_category: 'MOOE',
      aip_year: parseInt(defaultFy, 10) || new Date().getFullYear(),
      payee: '',
      voucher_number: ''
    });
    setIsModalOpen(true);
  };

  const handleEditClick = (row: HydratedExpenditure) => {
    setEditingExp(row);
    setModalFiles([]);
    setModalFileCategory(EXP_DOC_CATEGORIES[0]);
    const rowFy = row.aip_year || parseInt(row.date.slice(0, 4), 10);
    setModalAipYear(String(rowFy));
    setModalDepartment(row.department || '');
    reset({
      budget_item_id: String(row.budget_item_id || ''),
      description: row.description,
      amount: row.amount,
      date: row.date.slice(0, 10),
      department: row.department,
      expense_category: row.expense_category || 'MOOE',
      aip_year: rowFy,
      payee: row.payee || '',
      voucher_number: row.voucher_number || ''
    });
    setIsModalOpen(true);
  };

  const onFormSubmit = async (data: any) => {
    setSubmitting(true);
    try {
      const parsedAmt = parseFloat(String(data.amount || '').replace(/,/g, ''));
      const formData = new FormData();
      formData.append('budget_item_id', String(data.budget_item_id));
      formData.append('description', data.description);
      formData.append('amount', String(Number.isFinite(parsedAmt) ? parsedAmt : data.amount));
      formData.append('date', data.date);
      formData.append('department', data.department);
      formData.append('expense_category', data.expense_category);
      formData.append('aip_year', String(data.aip_year));
      formData.append('payee', data.payee);
      formData.append('voucher_number', data.voucher_number);
      formData.append('attachment_category', modalFileCategory);
      modalFiles.forEach(f => formData.append('files', f));

      if (editingExp) {
        await api.put(`/expenditures/${editingExp.id}`, formData, {
          headers: { 'Content-Type': 'multipart/form-data' }
        });
      } else {
        await api.post('/expenditures', formData, {
          headers: { 'Content-Type': 'multipart/form-data' }
        });
      }
      setIsModalOpen(false);
      setModalFiles([]);
      invalidateYear(yearFilter || 'all');
      invalidateModule('expenditures');
      fetchData(true);
    } catch (err: any) {
      alert(err.response?.data?.message || 'Error recording expenditure.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDecision = async () => {
    if (!decisionModal) return;
    const { id, action } = decisionModal;
    setActionLoading(id);
    setDecisionModal(null);
    try {
      await api.put(`/expenditures/${id}/approve`, {
        decision: action,
        rejection_reason: action === 'rejected' ? rejectionReason.trim() : undefined
      });
      setRejectionReason('');
      invalidateYear(yearFilter || 'all');
      invalidateModule('expenditures');
      fetchData(true);
    } catch (err: any) {
      alert(err.response?.data?.message || `Failed to process expenditure ${action}.`);
    } finally {
      setActionLoading(null);
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleteConfirmId) return;
    try {
      await api.delete(`/expenditures/${deleteConfirmId}`);
      setDeleteConfirmId(null);
      invalidateYear(yearFilter || 'all');
      invalidateModule('expenditures');
      fetchData(true);
    } catch (err: any) {
      alert(err.response?.data?.message || 'Failed to delete expenditure.');
      setDeleteConfirmId(null);
    }
  };

  const handleReverseSubmit = async () => {
    if (!reverseTarget || !reverseReason.trim()) return;
    try {
      await api.post(`/expenditures/${reverseTarget.id}/reverse`, { reason: reverseReason.trim() });
      setReverseTarget(null);
      setReverseReason('');
      setViewingExp(null);
      invalidateYear(yearFilter || 'all');
      invalidateModule('expenditures');
      fetchData(true);
    } catch (err: any) {
      alert(err.response?.data?.message || 'Failed to reverse expenditure.');
    }
  };

  const columns = [
    {
      header: 'Date / FY',
      accessor: 'date',
      render: (row: HydratedExpenditure) => (
        <div>
          <p className="font-semibold text-gray-800">{formatDate(row.date)}</p>
          <span className="text-[10px] text-gray-500 font-bold">FY {row.aip_year || row.date?.slice(0, 4)}</span>
        </div>
      )
    },
    {
      header: 'Description / Reference',
      accessor: 'description',
      render: (row: HydratedExpenditure) => (
        <div>
          <p className="font-bold text-gray-850 truncate max-w-[180px]" title={row.description}>{row.description}</p>
          <span className="text-[10px] text-gray-500 font-semibold block">Disbursement Ref #{row.voucher_number || 'N/A'}</span>
          {row.expense_category && (
            <span className="text-[10px] text-indigo-700 font-bold">{row.expense_category}</span>
          )}
        </div>
      )
    },
    {
      header: 'AIP Project Charged',
      accessor: 'budget_item_title',
      render: (row: HydratedExpenditure) => (
        <div>
          <p className="text-xs text-gray-700 truncate max-w-[160px] font-medium" title={row.budget_item_title}>
            {row.budget_item_title || 'N/A'}
          </p>
          <span className="text-[10px] text-brand-secondary font-bold">({row.funding_source || 'General Fund'})</span>
        </div>
      )
    },
    {
      header: 'Amount',
      accessor: 'amount',
      render: (row: HydratedExpenditure) => (
        <span className="font-bold text-red-600">{formatCurrency(row.amount)}</span>
      )
    },
    { header: 'Payee', accessor: 'payee' },
    {
      header: 'Docs',
      render: (row: HydratedExpenditure) => {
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
    {
      header: 'Status',
      accessor: 'status',
      render: (row: HydratedExpenditure) => {
        const variantMap: Record<string, 'yellow' | 'green' | 'red'> = {
          pending: 'yellow',
          approved: 'green',
          rejected: 'red'
        };
        return <Badge text={row.status} variant={variantMap[row.status] || 'gray'} />;
      }
    },
    {
      header: 'Actions / Approval',
      render: (row: HydratedExpenditure) => (
        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            onClick={() => handleOpenView(row)}
            className="p-1 text-gray-600 hover:bg-gray-100 rounded-md focus:outline-none"
            title="View disbursement details & supporting documents"
          >
            <Eye size={14} />
          </button>

          {row.status === 'pending' && isAdmin && (
            <>
              <button
                onClick={() => handleEditClick(row)}
                className="p-1 text-blue-600 hover:bg-blue-50 rounded-md focus:outline-none"
                title="Edit pending disbursement"
              >
                <Edit2 size={14} />
              </button>
              <button
                onClick={() => setDeleteConfirmId(row.id)}
                className="p-1 text-red-600 hover:bg-red-50 rounded-md focus:outline-none"
                title="Delete pending disbursement"
              >
                <Trash2 size={14} />
              </button>
            </>
          )}

          {row.status === 'rejected' && isAdmin && (
            <button
              onClick={() => setDeleteConfirmId(row.id)}
              className="p-1 text-red-600 hover:bg-red-50 rounded-md focus:outline-none"
              title="Delete rejected disbursement"
            >
              <Trash2 size={14} />
            </button>
          )}

          {row.status === 'pending' && isCaptain && (
            <>
              <button
                onClick={() => { setRejectionReason(''); setDecisionModal({ id: row.id, action: 'approved' }); }}
                disabled={actionLoading === row.id}
                className="p-1 text-white bg-green-600 hover:bg-green-700 rounded-md focus:outline-none"
                title="Approve Disbursement"
              >
                <Check size={14} />
              </button>
              <button
                onClick={() => { setRejectionReason(''); setDecisionModal({ id: row.id, action: 'rejected' }); }}
                disabled={actionLoading === row.id}
                className="p-1 text-white bg-red-600 hover:bg-red-700 rounded-md focus:outline-none"
                title="Reject Disbursement"
              >
                <X size={14} />
              </button>
            </>
          )}

          {row.status === 'approved' && isCaptain && (
            <button
              onClick={() => { setReverseTarget(row); setReverseReason(''); }}
              className="p-1 text-amber-600 hover:bg-amber-50 rounded-md focus:outline-none"
              title="Documented reversal of approved expenditure"
            >
              <RotateCcw size={14} />
            </button>
          )}
        </div>
      )
    }
  ];

  return (
    <div className="space-y-6">
      <datalist id="exp-year-options">
        {availableYears.map(yr => <option key={yr} value={yr} />)}
      </datalist>

      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-800">Disbursement Management</h1>
          <p className="text-xs sm:text-sm text-gray-500">
            Track disbursements against Approved AIP projects with supporting documents (DV, OR, Invoices, PO, IAR). Balances deduct upon Barangay Captain approval.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 sm:gap-3 w-full sm:w-auto">
          {(isTreasurer || user?.role === 'creator') && (
            <button
              onClick={handleAddClick}
              className="flex items-center justify-center gap-2 px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 transition-colors focus:outline-none shadow-sm min-h-[38px] flex-1 sm:flex-none"
            >
              <Plus size={16} />
              <span>Record Disbursement Request</span>
            </button>
          )}
        </div>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
        <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col">
          <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">Approved Disbursements</span>
          <span className="text-lg sm:text-xl font-bold text-red-600 mt-1">
            {formatCurrency(expenditures.filter(e => e.status === 'approved').reduce((sum, e) => sum + e.amount, 0))}
          </span>
        </div>
        <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col">
          <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">Pending Disbursements</span>
          <span className="text-lg sm:text-xl font-bold text-amber-600 mt-1">
            {formatCurrency(expenditures.filter(e => e.status === 'pending').reduce((sum, e) => sum + e.amount, 0))}
          </span>
        </div>
        <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col">
          <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">Total Disbursement Records</span>
          <span className="text-lg sm:text-xl font-bold text-brand-secondary mt-1">{expenditures.length}</span>
        </div>
      </div>

      {/* Filters bar */}
      <div className="bg-white p-3 sm:p-4 rounded-xl border border-gray-200 shadow-sm grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
        <div className="flex flex-col min-w-0">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">AIP Year</label>
          <input
            type="number"
            list="exp-year-options"
            placeholder="All Years"
            value={yearFilter}
            onChange={(e) => setYearFilter(e.target.value)}
            className="w-full min-w-0 px-2.5 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none"
          />
        </div>

        <div className="flex flex-col min-w-0">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Status</label>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="w-full min-w-0 px-2.5 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none"
          >
            <option value="">All Statuses</option>
            <option value="pending">Pending</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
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
            placeholder="Search description, payee, reference #..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full min-w-0 px-2.5 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs focus:outline-none"
          />
        </div>
      </div>

      {/* Main Table */}
      <div id="expenditures-table-container">
        <Table
          columns={columns}
          data={expenditures}
          loading={loading}
          searchPlaceholder="Search expenditures..."
          searchKeys={['description', 'payee', 'voucher_number', 'budget_item_title']}
        />
      </div>

      {/* Add / Edit Modal */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        title={editingExp ? `Edit Pending Disbursement #${editingExp.voucher_number}` : 'Record Disbursement Request'}
        size="lg"
      >
        <form onSubmit={handleSubmit(onFormSubmit)} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                AIP Fiscal Year
              </label>
              <select
                value={modalAipYear}
                disabled={editingExp !== null}
                onChange={(e) => {
                  const fy = e.target.value;
                  setModalAipYear(fy);
                  setModalDepartment('');
                  setValue('budget_item_id', '');
                  if (fy) setValue('aip_year', parseInt(fy, 10));
                }}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none disabled:bg-gray-100"
              >
                <option value="">All AIP Fiscal Years</option>
                {modalYearOptions.map(yr => (
                  <option key={yr} value={String(yr)}>FY {yr}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                AIP Department
              </label>
              <select
                value={modalDepartment}
                disabled={editingExp !== null}
                onChange={(e) => {
                  setModalDepartment(e.target.value);
                  setValue('budget_item_id', '');
                  if (e.target.value) setValue('department', e.target.value);
                }}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none disabled:bg-gray-100"
              >
                <option value="">All Departments{modalAipYear ? ` (FY ${modalAipYear})` : ''}</option>
                {modalDeptOptions.map(d => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                Assigned Ledger Account (Auto)
              </label>
              <input
                type="text"
                readOnly
                value={selectedProject?.funding_source || editingExp?.funding_source || 'Select a project to auto-assign'}
                className="w-full px-3 py-2 bg-gray-100 border border-gray-300 rounded-lg text-base sm:text-sm font-semibold text-gray-700 cursor-not-allowed focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
              Charge to Approved &amp; Document-Complete AIP Project
            </label>
            <select
              {...register('budget_item_id', { required: 'Please select an approved AIP project to charge' })}
              disabled={editingExp !== null}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none disabled:bg-gray-100"
            >
              <option value="">Select Approved AIP Project...</option>
              {filteredModalProjects.map(item => {
                const remaining = item.allocated_amount - item.used_amount;
                return (
                  <option key={item.id} value={item.id}>
                    [FY {item.aip_year}] {item.title} (Remaining: {formatCurrency(remaining)} • Ledger: {item.funding_source})
                  </option>
                );
              })}
            </select>
            {filteredModalProjects.length === 0 && (
              <p className="text-[11px] text-amber-700 mt-1 font-semibold">
                {budgetItems.length === 0
                  ? 'No eligible projects available yet. An AIP must be Approved AND its required project documents attached first.'
                  : `No eligible approved projects found for FY ${modalAipYear || 'selected'}.`}
              </p>
            )}
            {errors.budget_item_id && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.budget_item_id.message}</p>}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Department</label>
              <input
                type="text"
                {...register('department')}
                readOnly
                className="w-full px-3 py-2 bg-gray-100 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none cursor-not-allowed font-semibold text-gray-650"
              />
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Expense Category</label>
              <select
                {...register('expense_category', { required: true })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
              >
                {EXPENSE_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Disbursement Reference Number (Optional)</label>
              <input
                type="text"
                {...register('voucher_number')}
                placeholder="Optional (Ex. DV-2024-0104)"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Payee / Recipient</label>
              <input
                type="text"
                {...register('payee', { required: 'Payee name is required' })}
                placeholder="Ex. ABC Hardware Supply"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.payee && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.payee.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Transaction Date</label>
              <input
                type="date"
                {...register('date', { required: 'Transaction date is required' })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.date && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.date.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Amount Spent (₱)</label>
              <input
                type="text"
                inputMode="decimal"
                {...register('amount', {
                  required: 'Disbursement amount is required',
                  validate: (v) => {
                    const raw = String(v || '').trim();
                    if (!/^[\d,]+(\.\d+)?$/.test(raw)) {
                      return 'Enter a valid amount using numbers, commas, or a decimal point (e.g. 24,000.00)';
                    }
                    const num = parseFloat(raw.replace(/,/g, ''));
                    return Number.isFinite(num) && num > 0 ? true : 'Amount must be greater than 0';
                  }
                })}
                placeholder="Ex. 24,000.00"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.amount && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.amount.message}</p>}
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Disbursement Purpose / Details</label>
            <textarea
              {...register('description', { required: 'Details are required' })}
              rows={2}
              placeholder="Explain the purpose of the payout, purchase details..."
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
            />
            {errors.description && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.description.message}</p>}
          </div>

          {/* Multi-file Supporting Documents Upload */}
          <div className="bg-gray-50 p-3.5 rounded-xl border border-gray-200 space-y-2.5">
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-700">
              {editingExp ? 'Attach Additional Supporting Documents (Existing Files Preserved)' : 'Supporting Documents (DV, OR, Invoice, PO, Delivery Receipt, IAR — Internal Only)'}
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <select
                value={modalFileCategory}
                onChange={(e) => setModalFileCategory(e.target.value)}
                className="px-3 py-2 border border-gray-300 rounded-lg text-xs bg-white focus:outline-none"
              >
                {EXP_DOC_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
              <label className="flex-1 flex items-center justify-center gap-2 px-3 py-2 border border-dashed border-gray-300 rounded-lg bg-white hover:border-brand-primary cursor-pointer text-xs font-semibold text-gray-700">
                <Upload size={14} />
                <span className="truncate">
                  {modalFiles.length > 0
                    ? `${modalFiles.length} file(s) ready: ${modalFiles.map(f => f.name).join(', ')}`
                    : 'Choose PDF, JPG, JPEG, PNG files (multi-file)'}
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
              {submitting ? 'Saving...' : editingExp ? 'Save Changes' : 'Record Disbursement Request'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Expenditure Details & Attachments Modal */}
      <Modal
        isOpen={viewingExp !== null}
        onClose={() => setViewingExp(null)}
        title={viewingExp ? `Disbursement Details — #${viewingExp.voucher_number || viewingExp.id}` : 'Disbursement Details'}
        size="lg"
      >
        {viewingExp && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 bg-white p-4 rounded-xl border border-gray-200 text-xs">
              <div>
                <p className="text-[10px] font-bold uppercase text-gray-400">Amount</p>
                <p className="text-base font-extrabold text-red-600 mt-0.5">{formatCurrency(viewingExp.amount)}</p>
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase text-gray-400">Status</p>
                <div className="mt-0.5">
                  <Badge
                    text={viewingExp.status}
                    variant={viewingExp.status === 'approved' ? 'green' : viewingExp.status === 'rejected' ? 'red' : 'yellow'}
                  />
                </div>
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase text-gray-400">AIP Year &amp; Fund</p>
                <p className="font-bold text-gray-800 mt-0.5">FY {viewingExp.aip_year} • {viewingExp.funding_source || 'General Fund'}</p>
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase text-gray-400">AIP Project</p>
                <p className="font-semibold text-gray-800 mt-0.5">{viewingExp.budget_item_title || 'N/A'}</p>
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase text-gray-400">Payee</p>
                <p className="font-semibold text-gray-800 mt-0.5">{viewingExp.payee}</p>
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase text-gray-400">Category &amp; Date</p>
                <p className="font-semibold text-gray-800 mt-0.5">{viewingExp.expense_category || 'N/A'} • {formatDate(viewingExp.date)}</p>
              </div>
              <div>
                <p className="text-[10px] font-bold uppercase text-gray-400">Recorded By</p>
                <p className="font-semibold text-gray-800 mt-0.5">{viewingExp.recorded_by_name || 'System Official'}</p>
              </div>
              {viewingExp.approved_by_name && (
                <div>
                  <p className="text-[10px] font-bold uppercase text-gray-400">{viewingExp.status === 'rejected' ? 'Rejected By' : 'Approved By'}</p>
                  <p className="font-semibold text-gray-800 mt-0.5">{viewingExp.approved_by_name}</p>
                </div>
              )}
              <div className="col-span-2 sm:col-span-3">
                <p className="text-[10px] font-bold uppercase text-gray-400">Description &amp; Purpose</p>
                <p className="text-gray-700 mt-0.5">{viewingExp.description}</p>
                {viewingExp.rejection_reason && (
                  <p className="text-red-700 text-xs mt-1 font-semibold">Rejection Remarks: {viewingExp.rejection_reason}</p>
                )}
              </div>
            </div>

            <AttachmentPanel
              targetType="expenditure_record_id"
              targetId={viewingExp.id}
              attachments={viewingExp.attachments || []}
              archivedAttachments={viewingExp.archived_attachments || []}
              categories={EXP_DOC_CATEGORIES}
              canEdit={isAdmin}
              onChanged={() => refreshViewingExp(viewingExp.id)}
            />
          </div>
        )}
      </Modal>

      {/* Decision confirmation modal (Approve/Reject) */}
      <Modal
        isOpen={decisionModal !== null}
        onClose={() => setDecisionModal(null)}
        title="Confirm Disbursement Decision"
        size="sm"
      >
        <div className="text-center space-y-4">
          <AlertCircle className={`w-12 h-12 ${decisionModal?.action === 'approved' ? 'text-green-500' : 'text-red-500'} mx-auto`} />
          <h3 className="text-base font-bold text-gray-800">
            Confirm {decisionModal?.action === 'approved' ? 'Approval' : 'Rejection'}
          </h3>
          <p className="text-xs text-gray-500 leading-relaxed">
            {decisionModal?.action === 'approved'
              ? 'Approving this expenditure deducts the amount from the AIP project remaining allocation and the matching available fund cash balance.'
              : 'Rejecting this expenditure marks it invalid without deducting any project or fund balances.'}
          </p>
          {decisionModal?.action === 'rejected' && (
            <textarea
              rows={2}
              value={rejectionReason}
              onChange={(e) => setRejectionReason(e.target.value)}
              placeholder="Optional reason for rejecting disbursement..."
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-xs text-left focus:outline-none"
            />
          )}
          <div className="flex justify-center gap-3">
            <button onClick={() => setDecisionModal(null)} className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50">
              Cancel
            </button>
            <button
              onClick={handleDecision}
              className={`px-4 py-2 text-white text-xs font-bold rounded-lg shadow-sm ${
                decisionModal?.action === 'approved' ? 'bg-green-600 hover:bg-green-700' : 'bg-red-600 hover:bg-red-700'
              }`}
            >
              Yes, Confirm
            </button>
          </div>
        </div>
      </Modal>

      {/* Reverse Approved Expenditure Modal */}
      <Modal
        isOpen={reverseTarget !== null}
        onClose={() => setReverseTarget(null)}
        title="Reverse Approved Expenditure"
        size="sm"
      >
        {reverseTarget && (
          <div className="space-y-4">
            <p className="text-xs text-gray-600 leading-relaxed">
              Reversing disbursement <strong>#{reverseTarget.voucher_number}</strong> ({formatCurrency(reverseTarget.amount)}) restores the project remaining allocation and fund balance while keeping full audit history.
            </p>
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">Reversal Explanation (Required)</label>
              <textarea
                rows={3}
                value={reverseReason}
                onChange={(e) => setReverseReason(e.target.value)}
                placeholder="Explain why this approved disbursement must be reversed..."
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

      {/* Delete Pending/Rejected Confirmation */}
      <Modal
        isOpen={deleteConfirmId !== null}
        onClose={() => setDeleteConfirmId(null)}
        title="Delete Unapproved Disbursement"
        size="sm"
      >
        <div className="text-center space-y-4">
          <p className="text-xs text-gray-600">Delete this pending/rejected disbursement record? Approved disbursements cannot be deleted.</p>
          <div className="flex justify-center gap-3">
            <button onClick={() => setDeleteConfirmId(null)} className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700">Cancel</button>
            <button onClick={handleDeleteConfirm} className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-bold rounded-lg">Delete</button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default Expenditures;
