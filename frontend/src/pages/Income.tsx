import React, { useState, useEffect } from 'react';
import { useForm } from 'react-hook-form';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { IncomeRecord } from '../types';
import { formatCurrency, formatDate } from '../utils/formatters';
import { exportToCSV, exportTableToPDF } from '../utils/exporters';
import Table from '../components/Table';
import Modal from '../components/Modal';
import { Plus, Download, Edit2, Trash2, Calendar } from 'lucide-react';
import { BarChart, Bar, ResponsiveContainer, XAxis, Tooltip } from 'recharts';

const DEPARTMENTS = ['Health', 'Education', 'Infrastructure', 'Social Services', 'Agriculture', 'Technology', 'Sports', 'General Administration'];
const INCOME_CATEGORIES = ['IRA', 'Business Permit', 'Real Property Tax', 'Grants', 'Donations', 'Service Fees', 'Other'];
const SOURCES = ['Internal Revenue Allotment', 'Local Taxes', 'Business Clearances', 'National Subsidies', 'PhilHealth Reimbursements', 'Donations', 'Miscellaneous'];

export const Income: React.FC = () => {
  const { user } = useAuth();
  const [records, setRecords] = useState<IncomeRecord[]>([]);
  const [loading, setLoading] = useState(true);
  
  // Summary Stats
  const [summary, setSummary] = useState({ thisMonth: 0, thisQuarter: 0, thisYear: 0 });

  // Filters
  const [deptFilter, setDeptFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  // Modals
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingRecord, setEditingRecord] = useState<IncomeRecord | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);

  const isAdmin = ['captain', 'treasurer'].includes(user?.role || '');

  const { register, handleSubmit, reset, setValue, formState: { errors } } = useForm({
    defaultValues: {
      source: '',
      amount: 0,
      date: new Date().toISOString().slice(0, 10),
      category: 'IRA',
      department: 'General Administration',
      reference_number: '',
      description: ''
    }
  });

  const fetchData = async () => {
    setLoading(true);
    try {
      const [recordsRes, summaryRes] = await Promise.all([
        api.get(`/income?department=${deptFilter}&category=${categoryFilter}&startDate=${startDate}&endDate=${endDate}&search=${searchQuery}`),
        api.get('/income/summary')
      ]);
      setRecords(recordsRes.data);
      setSummary(summaryRes.data);
    } catch (err) {
      console.error('Error fetching income records:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, [deptFilter, categoryFilter, startDate, endDate, searchQuery]);

  const handleAddClick = () => {
    setEditingRecord(null);
    reset({
      source: '',
      amount: 0,
      date: new Date().toISOString().slice(0, 10),
      category: 'IRA',
      department: 'General Administration',
      reference_number: '',
      description: ''
    });
    setIsModalOpen(true);
  };

  const handleEditClick = (record: IncomeRecord) => {
    setEditingRecord(record);
    setValue('source', record.source);
    setValue('amount', record.amount);
    setValue('date', record.date.slice(0, 10));
    setValue('category', record.category);
    setValue('department', record.department);
    setValue('reference_number', record.reference_number || '');
    setValue('description', record.description || '');
    setIsModalOpen(true);
  };

  const onFormSubmit = async (data: any) => {
    try {
      if (editingRecord) {
        await api.put(`/income/${editingRecord.id}`, data);
      } else {
        await api.post('/income', data);
      }
      setIsModalOpen(false);
      fetchData();
    } catch (err: any) {
      alert(err.response?.data?.message || 'Error saving income record.');
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleteConfirmId) return;
    try {
      await api.delete(`/income/${deleteConfirmId}`);
      setDeleteConfirmId(null);
      fetchData();
    } catch (err: any) {
      alert(err.response?.data?.message || 'Failed to delete record.');
      setDeleteConfirmId(null);
    }
  };

  // Compile data for the small mini chart: group by category
  const chartData = React.useMemo(() => {
    const map = new Map<string, number>();
    records.forEach(r => {
      map.set(r.category, (map.get(r.category) || 0) + r.amount);
    });
    return Array.from(map.entries()).map(([name, value]) => ({ name, value }));
  }, [records]);

  // CSV/PDF Exports
  const handleCSVExport = () => {
    const csvHeaders = [
      { label: 'Date', key: 'date' },
      { label: 'Source', key: 'source' },
      { label: 'Category', key: 'category' },
      { label: 'Amount', key: 'amount' },
      { label: 'Department', key: 'department' },
      { label: 'Reference Number', key: 'reference_number' },
      { label: 'Recorded By', key: 'recorded_by_name' }
    ];
    exportToCSV(records, csvHeaders, 'Barangay_Pagawan_Income_Ledger');
  };

  const handlePDFExport = () => {
    exportTableToPDF('income-table-container', 'Income & Revenue Ledger - Barangay Pagawan', 'Barangay_Pagawan_Income');
  };

  const columns = [
    { header: 'Date', accessor: 'date', render: (row: IncomeRecord) => formatDate(row.date) },
    { header: 'Source', accessor: 'source', render: (row: IncomeRecord) => (
      <div>
        <p className="font-bold text-gray-800">{row.source}</p>
        <span className="text-[10px] text-gray-400 font-medium">{row.category}</span>
      </div>
    )},
    { header: 'Amount', accessor: 'amount', render: (row: IncomeRecord) => (
      <span className="font-bold text-green-600">{formatCurrency(row.amount)}</span>
    )},
    { header: 'Department', accessor: 'department' },
    { header: 'Reference No.', accessor: 'reference_number', render: (row: IncomeRecord) => row.reference_number || 'N/A' },
    { header: 'Recorded By', accessor: 'recorded_by_name' },
    {
      header: 'Actions',
      render: (row: IncomeRecord) => (
        <div className="flex items-center gap-2">
          {isAdmin ? (
            <>
              <button
                onClick={() => handleEditClick(row)}
                className="p-1.5 text-blue-600 hover:bg-blue-50 rounded-lg transition-colors focus:outline-none"
                title="Edit record"
              >
                <Edit2 size={15} />
              </button>
              <button
                onClick={() => setDeleteConfirmId(row.id)}
                className="p-1.5 text-red-600 hover:bg-red-50 rounded-lg transition-colors focus:outline-none"
                title="Delete record"
              >
                <Trash2 size={15} />
              </button>
            </>
          ) : (
            <span className="text-xs text-gray-400 italic">Read-only</span>
          )}
        </div>
      )
    }
  ];

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-800">Income & Revenue Records</h1>
          <p className="text-xs sm:text-sm text-gray-500">Track IRA shares, local permits, tax allocations, and grants.</p>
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
        {/* Summary figures */}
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
              <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">This Year</span>
              <span className="text-lg sm:text-xl font-bold text-green-600 mt-2">{formatCurrency(summary.thisYear)}</span>
            </div>
          </div>

          {/* Filters Row */}
          <div className="bg-white p-3 sm:p-4 rounded-xl border border-gray-200 shadow-sm grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
            <div className="flex flex-col">
              <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Category</label>
              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none"
              >
                <option value="">All Categories</option>
                {INCOME_CATEGORIES.map(cat => <option key={cat} value={cat}>{cat}</option>)}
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
                placeholder="Search source, ref..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs focus:outline-none"
              />
            </div>
          </div>
        </div>

        {/* Small embedded Category Bar Chart */}
        <div className="bg-white p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col h-[180px] lg:h-auto">
          <span className="text-xs text-gray-400 font-bold uppercase tracking-wider mb-2">Revenue breakdown</span>
          {chartData.length === 0 ? (
            <div className="flex-1 flex items-center justify-center text-xs text-gray-450">No data to plot</div>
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

      {/* Main Table Container */}
      <div id="income-table-container">
        <Table
          columns={columns}
          data={records}
          loading={loading}
          searchPlaceholder="Search revenue ledger..."
          searchKeys={['source', 'reference_number', 'description']}
        />
      </div>

      {/* Modal Form */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        title={editingRecord ? 'Edit Income Record' : 'Record Income'}
        size="lg"
      >
        <form onSubmit={handleSubmit(onFormSubmit)} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Source/Payer</label>
              <input
                type="text"
                list="sources-list"
                {...register('source', { required: 'Source name is required' })}
                placeholder="Ex. Real Property Tax Collection"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              <datalist id="sources-list">
                {SOURCES.map(s => <option key={s} value={s} />)}
              </datalist>
              {errors.source && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.source.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Amount (₱)</label>
              <input
                type="number"
                step="0.01"
                {...register('amount', { required: 'Amount is required', valueAsNumber: true })}
                placeholder="25000.00"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.amount && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.amount.message}</p>}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Date of Collection</label>
              <input
                type="date"
                {...register('date', { required: 'Date is required' })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.date && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.date.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Fund Category</label>
              <select
                {...register('category', { required: true })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
              >
                {INCOME_CATEGORIES.map(cat => <option key={cat} value={cat}>{cat}</option>)}
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Department</label>
              <select
                {...register('department', { required: true })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
              >
                {DEPARTMENTS.map(d => <option key={d} value={d}>{d}</option>)}
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Reference Number (Voucher/OR#)</label>
            <input
              type="text"
              {...register('reference_number')}
              placeholder="Ex. OR-2025-0012"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Remarks/Description</label>
            <textarea
              {...register('description')}
              rows={3}
              placeholder="Provide context about this income source..."
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
            />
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
              Save Record
            </button>
          </div>
        </form>
      </Modal>

      {/* Delete confirmation */}
      <Modal
        isOpen={deleteConfirmId !== null}
        onClose={() => setDeleteConfirmId(null)}
        title="Confirm Delete Record"
        size="sm"
      >
        <div className="text-center">
          <p className="text-sm text-gray-600 mb-6">Are you sure you want to delete this income record? The associated fund balances will be adjusted automatically.</p>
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
