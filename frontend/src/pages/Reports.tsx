import React, { useState, useEffect } from 'react';
import { useForm } from 'react-hook-form';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { BudgetReport } from '../types';
import { formatCurrency, formatDate } from '../utils/formatters';
import { exportTableToPDF } from '../utils/exporters';
import Table from '../components/Table';
import Modal from '../components/Modal';
import Badge from '../components/Badge';
import { Plus, Download, Eye, FileCheck, Trash2, BookOpen } from 'lucide-react';

export const Reports: React.FC = () => {
  const { user } = useAuth();
  const [reports, setReports] = useState<BudgetReport[]>([]);
  const [loading, setLoading] = useState(true);

  // Modals
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [viewingReport, setViewingReport] = useState<BudgetReport | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);

  // Auto-calculated preview values
  const [previewStats, setPreviewStats] = useState<{ totalIncome: number; totalExpenditure: number; totalBudget: number } | null>(null);
  const [calculating, setCalculating] = useState(false);

  const isCaptain = user?.role === 'captain';
  const isAdmin = ['captain', 'treasurer', 'secretary'].includes(user?.role || '');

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

  // Trigger preview calculations when year or quarter changes in create modal
  useEffect(() => {
    if (!isCreateOpen) return;
    const calculatePreview = async () => {
      setCalculating(true);
      try {
        // We simulate a dry-run calculation or fetch stats for that period
        const res = await api.get(`/dashboard/stats?year=${watchYear}`);
        // For simplicity, we query the dashboard stats which gives us the totals.
        // In the real POST endpoint, it compiles it dynamically.
        setPreviewStats({
          totalBudget: res.data.totalBudget,
          totalIncome: res.data.totalIncome,
          totalExpenditure: res.data.totalExpenditure
        });
      } catch (err) {
        console.error(err);
      } finally {
        setCalculating(false);
      }
    };
    calculatePreview();
  }, [watchYear, watchQuarter, isCreateOpen]);

  const fetchReports = async () => {
    setLoading(true);
    try {
      const res = await api.get('/reports');
      setReports(res.data);
    } catch (err) {
      console.error('Failed to fetch reports:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchReports();
  }, []);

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
      // If we are currently viewing the report, update the status
      if (viewingReport && viewingReport.id === id) {
        setViewingReport(prev => prev ? { ...prev, status: 'published', published_by_name: user?.full_name } : null);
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
    { header: 'Period/Year', accessor: 'title', render: (row: BudgetReport) => (
      <div>
        <p className="font-bold text-gray-850">{row.title}</p>
        <span className="text-[10px] text-gray-400 font-bold block uppercase tracking-wider">{row.period}</span>
      </div>
    )},
    { header: 'AIP Budget Allocation', accessor: 'total_budget', render: (row: BudgetReport) => formatCurrency(row.total_budget) },
    { header: 'Revenue/Income', accessor: 'total_income', render: (row: BudgetReport) => (
      <span className="font-semibold text-green-600">+{formatCurrency(row.total_income)}</span>
    )},
    { header: 'Disbursements', accessor: 'total_expenditure', render: (row: BudgetReport) => (
      <span className="font-semibold text-red-650">-{formatCurrency(row.total_expenditure)}</span>
    )},
    { header: 'Net Savings', render: (row: BudgetReport) => {
      const net = (row.total_income || 0) - (row.total_expenditure || 0);
      return (
        <span className={`font-bold ${net >= 0 ? 'text-green-700' : 'text-red-750'}`}>
          {formatCurrency(net)}
        </span>
      );
    }},
    { header: 'Status', accessor: 'status', render: (row: BudgetReport) => (
      <Badge text={row.status} variant={row.status === 'published' ? 'green' : 'gray'} />
    )},
    {
      header: 'Actions',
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

          {isAdmin && (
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

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-800">Financial Reports & Statements</h1>
          <p className="text-xs sm:text-sm text-gray-500">Generate, compile, and publish budget summaries for public resident view.</p>
        </div>

        {isAdmin && (
          <button
            onClick={() => {
              reset({
                title: '',
                period: 'Annual 2025',
                year: new Date().getFullYear(),
                quarter: '',
                content: ''
              });
              setPreviewStats(null);
              setIsCreateOpen(true);
            }}
            className="flex items-center justify-center gap-2 px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 transition-colors focus:outline-none shadow-sm min-h-[38px] w-full sm:w-auto"
          >
            <Plus size={16} />
            <span>Generate Report</span>
          </button>
        )}
      </div>

      {/* Main Table */}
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
        title="Generate Budget Report"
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
              <div className="grid grid-cols-3 gap-2 text-xs font-bold text-gray-700">
                <div>
                  <p className="text-[9px] text-gray-400 uppercase">AIP Budget</p>
                  <p className="text-sm font-bold mt-0.5 text-brand-secondary">{formatCurrency(previewStats.totalBudget)}</p>
                </div>
                <div>
                  <p className="text-[9px] text-gray-400 uppercase">Total Revenue</p>
                  <p className="text-sm font-bold mt-0.5 text-green-600">{formatCurrency(previewStats.totalIncome)}</p>
                </div>
                <div>
                  <p className="text-[9px] text-gray-400 uppercase">Total Approved Exp.</p>
                  <p className="text-sm font-bold mt-0.5 text-red-600">{formatCurrency(previewStats.totalExpenditure)}</p>
                </div>
              </div>
            ) : (
              <p className="text-xs text-gray-400">Select year and quarter to preview ledger summaries.</p>
            )}
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Narrative & Notes (supports Markdown)</label>
            <textarea
              {...register('content')}
              rows={5}
              placeholder="Provide a detailed narrative summarizing the financial performance, projects completed, and explanations for budget variances..."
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
            {/* Control panel for PDF export & publish */}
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

            {/* Document body (which gets exported as PDF) */}
            <div 
              id={`report-print-${viewingReport.id}`}
              className="p-4 sm:p-8 bg-white border border-gray-200 shadow-inner rounded-xl space-y-5 sm:space-y-6 text-gray-800 overflow-x-auto"
            >
              {/* Header Letterhead inside PDF */}
              <div className="flex flex-col sm:flex-row items-center sm:items-start text-center sm:text-left gap-3 sm:gap-4 border-b border-brand-secondary pb-4">
                <img 
                  src="/pagawan_seal.png" 
                  alt="Barangay Pagawan Seal" 
                  className="w-16 h-16 sm:w-20 sm:h-20 rounded-full border border-brand-primary bg-white p-0.5 sm:p-1 object-contain shadow-md flex-shrink-0"
                />
                <div>
                  <h2 className="text-sm sm:text-base font-bold text-brand-secondary tracking-wide uppercase leading-tight">Barangay Pagawan</h2>
                  <p className="text-xs text-gray-500 font-semibold">MUNICIPALITY OF MANTICAO, MISAMIS ORIENTAL</p>
                  <p className="text-[10px] text-gray-400 font-medium">OFFICE OF THE BARANGAY CAPTAIN</p>
                </div>
              </div>

              {/* Title */}
              <div className="text-center">
                <h1 className="text-sm sm:text-base md:text-lg font-bold uppercase tracking-wider text-gray-800">{viewingReport.title}</h1>
                <p className="text-xs text-gray-550 font-bold uppercase tracking-wider mt-0.5">COVERING PERIOD: {viewingReport.period}</p>
              </div>

              {/* Financial Metrics Summary Table */}
              <div className="bg-gray-50 p-3 sm:p-4 rounded-xl border border-gray-150 space-y-3">
                <h3 className="text-xs font-bold text-brand-secondary uppercase tracking-wider">Financial Summary</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 sm:gap-4 text-xs font-semibold">
                  <div className="flex justify-between border-b pb-1">
                    <span className="text-gray-400 uppercase">Annual AIP Budget:</span>
                    <span className="font-bold">{formatCurrency(viewingReport.total_budget)}</span>
                  </div>
                  <div className="flex justify-between border-b pb-1">
                    <span className="text-gray-400 uppercase">Total Revenue:</span>
                    <span className="font-bold text-green-600">{formatCurrency(viewingReport.total_income)}</span>
                  </div>
                  <div className="flex justify-between border-b pb-1">
                    <span className="text-gray-400 uppercase">Total Expenditures:</span>
                    <span className="font-bold text-red-650">{formatCurrency(viewingReport.total_expenditure)}</span>
                  </div>
                  <div className="flex justify-between border-b pb-1">
                    <span className="text-gray-400 uppercase">Net Balance/Savings:</span>
                    <span className={`font-bold ${((viewingReport.total_income || 0) - (viewingReport.total_expenditure || 0)) >= 0 ? 'text-green-700' : 'text-red-750'}`}>
                      {formatCurrency((viewingReport.total_income || 0) - (viewingReport.total_expenditure || 0))}
                    </span>
                  </div>
                </div>
              </div>

              {/* Narrative Content */}
              <div className="space-y-2 whitespace-pre-line text-xs sm:text-sm leading-relaxed text-gray-700">
                <h3 className="text-xs font-bold text-brand-secondary uppercase tracking-wider border-b pb-1">Narrative Report & Remarks</h3>
                <p>{viewingReport.content || 'No narrative notes compiled for this report.'}</p>
              </div>

              {/* Signatures */}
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
