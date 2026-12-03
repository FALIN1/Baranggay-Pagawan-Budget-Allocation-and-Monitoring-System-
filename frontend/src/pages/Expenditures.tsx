import React, { useState, useEffect } from 'react';
import { useForm } from 'react-hook-form';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { ExpenditureRecord, BudgetItem } from '../types';
import { formatCurrency, formatDate } from '../utils/formatters';
import { exportToCSV, exportTableToPDF } from '../utils/exporters';
import Table from '../components/Table';
import Modal from '../components/Modal';
import Badge from '../components/Badge';
import { Plus, Download, Check, X, AlertCircle } from 'lucide-react';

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

export const Expenditures: React.FC = () => {
  const { user } = useAuth();
  const [expenditures, setExpenditures] = useState<ExpenditureRecord[]>([]);
  const [budgetItems, setBudgetItems] = useState<BudgetItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<number | null>(null);

  // Filters
  const [deptFilter, setDeptFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  // Modals
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [decisionModal, setDecisionModal] = useState<{ id: number; action: 'approved' | 'rejected' } | null>(null);

  const isTreasurer = user?.role === 'treasurer';
  const isCaptain = user?.role === 'captain';
  const isAdmin = ['captain', 'treasurer'].includes(user?.role || '');

  const { register, handleSubmit, reset, watch, setValue, formState: { errors } } = useForm({
    defaultValues: {
      budget_item_id: '',
      description: '',
      amount: 0,
      date: new Date().toISOString().slice(0, 10),
      department: 'Health',
      payee: '',
      voucher_number: ''
    }
  });

  const selectedBudgetItemId = watch('budget_item_id');

  // Auto-fill department when a budget item is selected
  useEffect(() => {
    if (selectedBudgetItemId) {
      const selectedItem = budgetItems.find(item => item.id === parseInt(selectedBudgetItemId, 10));
      if (selectedItem) {
        setValue('department', selectedItem.department);
      }
    }
  }, [selectedBudgetItemId, budgetItems, setValue]);

  const fetchData = async () => {
    setLoading(true);
    try {
      const [expRes, budgetRes] = await Promise.all([
        api.get(`/expenditures?department=${deptFilter}&status=${statusFilter}&startDate=${startDate}&endDate=${endDate}&search=${searchQuery}`),
        api.get('/budget') // Fetch active budget items for the dropdown
      ]);
      setExpenditures(expRes.data);
      // Only keep planned/ongoing budget items with complete supporting documents for charging
      setBudgetItems(budgetRes.data.filter((item: BudgetItem) => item.status !== 'pending_documents' && item.status !== 'cancelled'));
    } catch (err) {
      console.error('Failed to load expenditures:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, [deptFilter, statusFilter, startDate, endDate, searchQuery]);

  const handleAddClick = () => {
    reset({
      budget_item_id: '',
      description: '',
      amount: 0,
      date: new Date().toISOString().slice(0, 10),
      department: 'Health',
      payee: '',
      voucher_number: ''
    });
    setIsModalOpen(true);
  };

  const onFormSubmit = async (data: any) => {
    try {
      const payload = {
        ...data,
        budget_item_id: parseInt(data.budget_item_id, 10)
      };
      await api.post('/expenditures', payload);
      setIsModalOpen(false);
      fetchData();
    } catch (err: any) {
      alert(err.response?.data?.message || 'Error recording expenditure.');
    }
  };

  const handleDecision = async () => {
    if (!decisionModal) return;
    const { id, action } = decisionModal;
    setActionLoading(id);
    setDecisionModal(null);
    try {
      await api.put(`/expenditures/${id}/approve`, { decision: action });
      fetchData();
    } catch (err: any) {
      alert(err.response?.data?.message || `Failed to process expenditure ${action}.`);
    } finally {
      setActionLoading(null);
    }
  };

  // Exports
  const handleCSVExport = () => {
    const csvHeaders = [
      { label: 'Date', key: 'date' },
      { label: 'Description', key: 'description' },
      { label: 'Department', key: 'department' },
      { label: 'Charged Budget Item', key: 'budget_item_title' },
      { label: 'Funding Source', key: 'funding_source' },
      { label: 'Amount', key: 'amount' },
      { label: 'Payee', key: 'payee' },
      { label: 'Voucher Number', key: 'voucher_number' },
      { label: 'Status', key: 'status' },
      { label: 'Approved By', key: 'approved_by_name' },
      { label: 'Recorded By', key: 'recorded_by_name' }
    ];
    exportToCSV(expenditures, csvHeaders, 'Barangay_Pagawan_Expenditures_Vouchers');
  };

  const handlePDFExport = () => {
    exportTableToPDF('expenditures-table-container', 'Expenditure Ledger & Disbursement Vouchers', 'Barangay_Pagawan_Expenditures');
  };

  const columns = [
    { header: 'Date', accessor: 'date', render: (row: ExpenditureRecord) => formatDate(row.date) },
    { header: 'Description/Voucher', accessor: 'description', render: (row: ExpenditureRecord) => (
      <div>
        <p className="font-bold text-gray-850 truncate max-w-[180px]" title={row.description}>{row.description}</p>
        <span className="text-[10px] text-gray-400 font-semibold">Voucher #{row.voucher_number || 'N/A'}</span>
      </div>
    )},
    { header: 'Department', accessor: 'department' },
    { header: 'Budget Item Charged', accessor: 'budget_item_title', render: (row: ExpenditureRecord) => (
      <div>
        <p className="text-xs text-gray-600 truncate max-w-[150px] font-medium" title={row.budget_item_title}>{row.budget_item_title || 'N/A'}</p>
        <span className="text-[10px] text-brand-secondary font-bold">({row.funding_source || 'IRA'})</span>
      </div>
    )},
    { header: 'Amount', accessor: 'amount', render: (row: ExpenditureRecord) => (
      <span className="font-bold text-red-600">{formatCurrency(row.amount)}</span>
    )},
    { header: 'Payee', accessor: 'payee' },
    { header: 'Status', accessor: 'status', render: (row: ExpenditureRecord) => {
      const variantMap: Record<string, 'yellow' | 'green' | 'red'> = {
        pending: 'yellow',
        approved: 'green',
        rejected: 'red'
      };
      return <Badge text={row.status} variant={variantMap[row.status] || 'gray'} />;
    }},
    {
      header: 'Actions/Approval',
      render: (row: ExpenditureRecord) => {
        if (row.status === 'pending') {
          if (isCaptain) {
            return (
              <div className="flex items-center gap-1">
                <button
                  onClick={() => setDecisionModal({ id: row.id, action: 'approved' })}
                  disabled={actionLoading === row.id}
                  className="p-1 text-white bg-green-600 hover:bg-green-700 rounded-md focus:outline-none flex items-center justify-center"
                  title="Approve Voucher"
                >
                  <Check size={14} />
                </button>
                <button
                  onClick={() => setDecisionModal({ id: row.id, action: 'rejected' })}
                  disabled={actionLoading === row.id}
                  className="p-1 text-white bg-red-600 hover:bg-red-700 rounded-md focus:outline-none flex items-center justify-center"
                  title="Reject Voucher"
                >
                  <X size={14} />
                </button>
              </div>
            );
          }
          return <span className="text-xs text-amber-600 font-semibold italic">Awaiting Captain Approval</span>;
        }
        return (
          <div className="text-[10px] text-gray-400 font-medium">
            <span className="block capitalize">{row.status} by:</span>
            <span className="font-bold text-gray-500">{row.approved_by_name || 'System Admin'}</span>
          </div>
        );
      }
    }
  ];

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-800">Expenditure & Disbursement Vouchers</h1>
          <p className="text-xs sm:text-sm text-gray-500">Track and approve disbursements charged against the AIP budget.</p>
        </div>

        {/* Buttons */}
        <div className="flex flex-wrap items-center gap-2 sm:gap-3 w-full sm:w-auto">
          <div className="flex border border-gray-300 rounded-lg shadow-sm overflow-hidden bg-white">
            <button 
              onClick={handleCSVExport}
              className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50 border-r border-gray-250 focus:outline-none min-h-[38px]"
            >
              <Download size={14} />
              <span>CSV</span>
            </button>
            <button 
              onClick={handlePDFExport}
              className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50 focus:outline-none min-h-[38px]"
            >
              <Download size={14} />
              <span>PDF</span>
            </button>
          </div>
          {isTreasurer && (
            <button
              onClick={handleAddClick}
              className="flex items-center justify-center gap-2 px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 transition-colors focus:outline-none shadow-sm min-h-[38px] flex-1 sm:flex-none"
            >
              <Plus size={16} />
              <span>Record Expenditure</span>
            </button>
          )}
        </div>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
        <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col">
          <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">Total Used / Disbursed (Approved)</span>
          <span className="text-lg sm:text-xl font-bold text-red-600 mt-1">
            {formatCurrency(
              expenditures
                .filter(e => e.status === 'approved')
                .reduce((sum, e) => sum + e.amount, 0)
            )}
          </span>
        </div>
        <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col">
          <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">Pending Captain Approval</span>
          <span className="text-lg sm:text-xl font-bold text-amber-600 mt-1">
            {formatCurrency(
              expenditures
                .filter(e => e.status === 'pending')
                .reduce((sum, e) => sum + e.amount, 0)
            )}
          </span>
        </div>
        <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col">
          <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">Total Expenditure Vouchers</span>
          <span className="text-lg sm:text-xl font-bold text-brand-secondary mt-1">{expenditures.length}</span>
        </div>
      </div>

      {/* Filters bar */}
      <div className="bg-white p-3 sm:p-4 rounded-xl border border-gray-200 shadow-sm grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Status</label>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none"
          >
            <option value="">All Statuses</option>
            <option value="pending">Pending</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
          </select>
        </div>

        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Department</label>
          <select
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none"
          >
            <option value="">All Departments</option>
            {DEPARTMENTS.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
        </div>

        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Date Range</label>
          <div className="flex gap-2 items-center">
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="px-2 py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs focus:outline-none w-full"
            />
            <span className="text-gray-400 text-xs">to</span>
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="px-2 py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs focus:outline-none w-full"
            />
          </div>
        </div>

        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Keywords</label>
          <input
            type="text"
            placeholder="Search description, payee, voucher no..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs focus:outline-none"
          />
        </div>
      </div>

      {/* Main Table Container */}
      <div id="expenditures-table-container">
        <Table
          columns={columns}
          data={expenditures}
          loading={loading}
          searchPlaceholder="Search expenditures..."
          searchKeys={['description', 'payee', 'voucher_number']}
        />
      </div>

      {/* Add Modal */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        title="Record New Expenditure"
        size="lg"
      >
        <form onSubmit={handleSubmit(onFormSubmit)} className="space-y-4">
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
              Charge to Budget Item (AIP Project)
            </label>
            <select
              {...register('budget_item_id', { required: 'Please select a budget item to charge' })}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
            >
              <option value="">Select AIP Item...</option>
              {budgetItems.map(item => {
                const remaining = item.allocated_amount - item.used_amount;
                return (
                  <option key={item.id} value={item.id}>
                    {item.title} (Remaining: {formatCurrency(remaining)} - Source: {item.funding_source})
                  </option>
                );
              })}
            </select>
            {errors.budget_item_id && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.budget_item_id.message}</p>}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Department</label>
              <input
                type="text"
                {...register('department')}
                readOnly
                className="w-full px-3 py-2 bg-gray-100 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none cursor-not-allowed font-semibold text-gray-650"
              />
              <p className="text-[10px] text-gray-400 mt-1 italic">Automatically determined by selected AIP item.</p>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Voucher Number</label>
              <input
                type="text"
                {...register('voucher_number', { required: 'Voucher number is required' })}
                placeholder="Ex. DISB-2025-0104"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.voucher_number && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.voucher_number.message}</p>}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Payee/Recipient</label>
              <input
                type="text"
                {...register('payee', { required: 'Payee name is required' })}
                placeholder="Ex. ABC Construction Inc."
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.payee && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.payee.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Date of Voucher</label>
              <input
                type="date"
                {...register('date', { required: 'Voucher date is required' })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.date && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.date.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Amount (₱)</label>
              <input
                type="number"
                step="0.01"
                {...register('amount', { required: 'Voucher amount is required', valueAsNumber: true })}
                placeholder="10000.00"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.amount && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.amount.message}</p>}
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Disbursement Details/Remarks</label>
            <textarea
              {...register('description', { required: 'Details are required' })}
              rows={3}
              placeholder="Explain the purpose of the payout, purchase details..."
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
            />
            {errors.description && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.description.message}</p>}
          </div>

          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2.5 sm:gap-3 pt-4 border-t border-gray-150">
            <button
              type="button"
              onClick={() => setIsModalOpen(false)}
              className="w-full sm:w-auto px-4 py-2.5 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 focus:outline-none min-h-[40px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="w-full sm:w-auto px-4 py-2.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 focus:outline-none min-h-[40px]"
            >
              Submit Voucher
            </button>
          </div>
        </form>
      </Modal>

      {/* Decision confirmation modal (Approve/Reject) */}
      <Modal
        isOpen={decisionModal !== null}
        onClose={() => setDecisionModal(null)}
        title="Confirm Voucher Decision"
        size="sm"
      >
        <div className="text-center">
          <AlertCircle className={`w-12 h-12 ${decisionModal?.action === 'approved' ? 'text-green-500' : 'text-red-500'} mx-auto mb-4`} />
          <h3 className="text-base font-bold text-gray-800 mb-2">
            Confirm {decisionModal?.action === 'approved' ? 'Approval' : 'Rejection'}
          </h3>
          <p className="text-xs text-gray-500 mb-6 leading-relaxed">
            {decisionModal?.action === 'approved' 
              ? 'Are you sure you want to approve this expenditure? This will deduct from the corresponding fund balance and mark the AIP project used amount.'
              : 'Are you sure you want to reject this expenditure? Once rejected, the voucher cannot be processed.'}
          </p>
          <div className="flex justify-center gap-3">
            <button
              onClick={() => setDecisionModal(null)}
              className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 focus:outline-none"
            >
              Cancel
            </button>
            <button
              onClick={handleDecision}
              className={`px-4 py-2 text-white text-xs font-bold rounded-lg focus:outline-none shadow-sm ${
                decisionModal?.action === 'approved' ? 'bg-green-600 hover:bg-green-700' : 'bg-red-600 hover:bg-red-700'
              }`}
            >
              Yes, Confirm
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default Expenditures;
