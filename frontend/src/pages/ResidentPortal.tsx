import React, { useState, useEffect } from 'react';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { BudgetReport, Document as DocType, DashboardStats } from '../types';
import { formatCurrency, formatDate, formatBytes } from '../utils/formatters';
import { exportTableToPDF } from '../utils/exporters';
import { 
  LogOut, Wallet, TrendingUp, TrendingDown, ClipboardList, 
  FolderOpen, Info, Download, Eye, FileText, FileSpreadsheet, Image, File
} from 'lucide-react';
import { BarChart, Bar, ResponsiveContainer, XAxis, YAxis, Tooltip, CartesianGrid } from 'recharts';
import Modal from '../components/Modal';
import Badge from '../components/Badge';

const COLORS = ['#10802E', '#274C0A', '#1E40AF', '#854D0E', '#9D174D', '#15803D', '#4338CA'];

export const ResidentPortal: React.FC = () => {
  const { user, logout } = useAuth();
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [reports, setReports] = useState<BudgetReport[]>([]);
  const [documents, setDocuments] = useState<DocType[]>([]);
  const [chartData, setChartData] = useState<{ name: string; value: number }[]>([]);
  const [loading, setLoading] = useState(true);

  // Tabs: dashboard, reports, documents, about
  const [activeTab, setActiveTab] = useState<'dashboard' | 'reports' | 'documents' | 'about'>('dashboard');
  const [selectedYear, setSelectedYear] = useState<number>(2024);
  const [availableYears, setAvailableYears] = useState<number[]>([2024, 2025, 2026, 2027, 2028]);

  // Modal
  const [viewingReport, setViewingReport] = useState<BudgetReport | null>(null);

  const fetchPortalData = async () => {
    setLoading(true);
    try {
      const [statsRes, reportsRes, docsRes, chartsRes, yearsRes] = await Promise.all([
        api.get(`/dashboard/stats?year=${selectedYear}`),
        api.get('/reports'), // Will only return published reports for residents
        api.get('/documents'), // Will only return public docs for residents
        api.get(`/dashboard/charts?year=${selectedYear}`),
        api.get('/dashboard/years').catch(() => ({ data: [] }))
      ]);
      setStats(statsRes.data);
      setReports(reportsRes.data);
      setDocuments(docsRes.data);
      setChartData(chartsRes.data.budgetByDepartment || []);
      if (Array.isArray(yearsRes.data) && yearsRes.data.length > 0) {
        setAvailableYears(yearsRes.data);
      }
    } catch (err) {
      console.error('Failed to load citizen portal data:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchPortalData();
  }, [selectedYear]);

  const handleDownloadDoc = async (id: number, title: string, path: string) => {
    try {
      const response = await api.get(`/documents/${id}/download`, {
        responseType: 'blob'
      });
      const fileExtension = path.split('.').pop();
      const blob = new Blob([response.data]);
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', `${title}.${fileExtension}`);
      document.body.appendChild(link);
      link.click();
      link.parentNode?.removeChild(link);
    } catch (err) {
      alert('Failed to download document.');
    }
  };

  const getFileIcon = (filePath: string) => {
    const ext = filePath.split('.').pop()?.toLowerCase();
    switch (ext) {
      case 'pdf': return <FileText className="w-8 h-8 text-red-500" />;
      case 'xls':
      case 'xlsx':
      case 'csv': return <FileSpreadsheet className="w-8 h-8 text-green-600" />;
      case 'png':
      case 'jpg':
      case 'jpeg': return <Image className="w-8 h-8 text-blue-500" />;
      default: return <File className="w-8 h-8 text-gray-500" />;
    }
  };

  if (loading || !stats) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-brand-bg">
        <div className="flex flex-col items-center">
          <div className="inline-block animate-spin rounded-full h-10 w-10 border-4 border-brand-primary border-t-transparent"></div>
          <p className="mt-4 text-sm font-semibold text-gray-700">Loading Resident Portal...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-brand-bg flex flex-col">
      {/* Citizens Portal Header */}
      <header className="bg-brand-secondary text-white shadow-md">
        <div className="max-w-7xl mx-auto px-3 sm:px-6 py-3 sm:py-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 sm:gap-3.5 min-w-0">
            <img 
              src="/pagawan_seal.png" 
              alt="Barangay Pagawan Seal" 
              className="w-12 h-12 sm:w-16 sm:h-16 md:w-20 md:h-20 rounded-full border border-emerald-700 bg-white p-0.5 sm:p-1 object-contain shadow-md flex-shrink-0"
            />
            <div className="min-w-0">
              <h1 className="text-sm sm:text-base md:text-lg font-bold tracking-wider leading-tight truncate">BARANGAY PAGAWAN</h1>
              <p className="text-[10px] sm:text-xs text-emerald-300 font-semibold uppercase truncate">Budget & Transparency Portal</p>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-4 flex-shrink-0">
            <div className="hidden sm:block text-right">
              <p className="text-sm font-bold text-white truncate max-w-[150px]">{user?.full_name}</p>
              <span className="text-[10px] text-emerald-300 uppercase font-bold tracking-wider">Approved Citizen</span>
            </div>
            <button
              onClick={logout}
              className="flex items-center justify-center gap-1.5 px-3 py-2 bg-red-900 hover:bg-red-800 text-white text-xs font-bold rounded-lg transition-colors focus:outline-none min-h-[40px] shadow-sm"
              title="Log out"
            >
              <LogOut size={14} />
              <span className="hidden xs:inline sm:inline">Log out</span>
            </button>
          </div>
        </div>
      </header>

      {/* Navigation Subheader Tabs (horizontally swipeable on mobile) */}
      <div className="bg-white border-b border-gray-200 sticky top-0 z-10 shadow-xs">
        <div className="max-w-7xl mx-auto px-2 sm:px-6 flex overflow-x-auto no-scrollbar scroll-touch">
          {[
            { id: 'dashboard', label: 'Budget Overview', icon: Wallet },
            { id: 'reports', label: 'Financial Reports', icon: ClipboardList },
            { id: 'documents', label: 'Transparency Documents', icon: FolderOpen },
            { id: 'about', label: 'About Pagawan', icon: Info }
          ].map(tab => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as any)}
              className={`flex-shrink-0 whitespace-nowrap flex items-center gap-2 px-3.5 sm:px-5 py-3 sm:py-3.5 border-b-2 font-bold text-xs uppercase tracking-wider transition-all focus:outline-none min-h-[44px] ${
                activeTab === tab.id
                  ? 'border-brand-primary text-brand-primary bg-emerald-50/40 sm:bg-transparent'
                  : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
              }`}
            >
              <tab.icon size={16} />
              <span>{tab.label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Main Container */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-3 sm:px-6 py-4 sm:py-8">
        
        {/* TAB 1: Budget Overview */}
        {activeTab === 'dashboard' && (
          <div className="space-y-6 sm:space-y-8 animate-fadeIn">
            {/* Introductory panel */}
            <div className="bg-white p-4 sm:p-6 rounded-2xl border border-gray-200 shadow-sm leading-relaxed">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h2 className="text-xl font-bold text-gray-800 mb-2">Good Day, Barangay Pagawan Citizen!</h2>
                  <p className="text-sm text-gray-600">
                    In compliance with the Philippine government's Full Disclosure Policy, Barangay Pagawan presents this transparency ledger showing our allocations, revenues, and actual program expenditures. Everything posted here is verified and approved.
                  </p>
                </div>
                <div className="flex-shrink-0">
                  <label className="block text-[10px] font-bold uppercase text-gray-500 mb-1">Fiscal Year</label>
                  <select
                    value={selectedYear}
                    onChange={(e) => setSelectedYear(parseInt(e.target.value, 10))}
                    className="w-full sm:w-auto px-4 py-2 border border-gray-300 rounded-lg text-sm bg-white font-medium text-gray-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
                  >
                    {availableYears.map(yr => (
                      <option key={yr} value={yr}>Fiscal Year {yr}</option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            {/* KPI Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-6">
              <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-sm flex items-center gap-4">
                <div className="p-3 bg-emerald-50 text-brand-primary rounded-xl">
                  <Wallet size={28} />
                </div>
                <div>
                  <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">Annual AIP Budget</span>
                  <p className="text-lg font-bold text-gray-800 mt-1">{formatCurrency(stats.totalBudget)}</p>
                </div>
              </div>

              <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-sm flex items-center gap-4">
                <div className="p-3 bg-blue-50 text-blue-600 rounded-xl">
                  <TrendingUp size={28} />
                </div>
                <div>
                  <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">Total Received Revenue</span>
                  <p className="text-lg font-bold text-gray-800 mt-1">{formatCurrency(stats.totalIncome)}</p>
                </div>
              </div>

              <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-sm flex items-center gap-4">
                <div className="p-3 bg-red-50 text-red-600 rounded-xl">
                  <TrendingDown size={28} />
                </div>
                <div>
                  <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">Actual Disbursements</span>
                  <p className="text-lg font-bold text-gray-800 mt-1">{formatCurrency(stats.totalExpenditure)}</p>
                </div>
              </div>
            </div>

            {/* Chart: Budget by Department */}
            <div className="bg-white p-4 sm:p-6 rounded-2xl border border-gray-200 shadow-sm flex flex-col h-72 sm:h-80 md:h-[400px]">
              <h3 className="text-xs sm:text-sm font-bold text-gray-700 uppercase tracking-wider mb-4 sm:mb-6">Barangay Budget Allocation by Department</h3>
              {chartData.length === 0 ? (
                <div className="flex-1 flex items-center justify-center text-xs text-gray-400">No published budgets this year.</div>
              ) : (
                <div className="flex-1 min-h-0">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={chartData} margin={{ top: 10, right: 10, left: 10, bottom: 20 }}>
                      <CartesianGrid strokeDasharray="3 3" vertical={false} />
                      <XAxis dataKey="name" tick={{ fontSize: 10 }} />
                      <YAxis tick={{ fontSize: 10 }} />
                      <Tooltip formatter={(value) => formatCurrency(value as number)} />
                      <Bar dataKey="value" fill="#10802E" radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 2: Published Reports */}
        {activeTab === 'reports' && (
          <div className="space-y-6 animate-fadeIn">
            <h2 className="text-lg font-bold text-gray-800 mb-4">Published Financial Reports</h2>
            
            {reports.length === 0 ? (
              <div className="bg-white p-12 text-center rounded-2xl border border-gray-200 flex flex-col items-center">
                <ClipboardList className="w-12 h-12 text-gray-300 mb-3" />
                <p className="font-bold text-gray-500">No Published Reports Yet</p>
                <p className="text-xs text-gray-400 mt-1">The Barangay Captain has not published any quarterly or annual financial statements yet.</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {reports.map(report => (
                  <div key={report.id} className="bg-white rounded-2xl border border-gray-200 p-6 flex flex-col justify-between shadow-sm hover:shadow-md transition-shadow">
                    <div>
                      <div className="flex justify-between items-start mb-2">
                        <h3 className="font-bold text-gray-800 text-base leading-snug">{report.title}</h3>
                        <Badge text="Official" variant="green" />
                      </div>
                      <span className="text-[10px] text-gray-400 font-bold block uppercase tracking-wider mb-4">
                        Fiscal Period: {report.period}
                      </span>
                      
                      <div className="grid grid-cols-2 gap-2 text-xs font-semibold text-gray-600 mb-6">
                        <div className="p-2 bg-gray-50 rounded-lg">
                          <p className="text-[9px] text-gray-400 uppercase">Allocated Budget</p>
                          <p className="font-bold text-gray-850">{formatCurrency(report.total_budget)}</p>
                        </div>
                        <div className="p-2 bg-gray-50 rounded-lg">
                          <p className="text-[9px] text-gray-400 uppercase">Actual Revenue</p>
                          <p className="font-bold text-green-600">{formatCurrency(report.total_income)}</p>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 pt-3 border-t border-gray-100">
                      <button
                        onClick={() => setViewingReport(report)}
                        className="flex-1 flex items-center justify-center gap-1.5 py-2 border border-brand-primary text-brand-primary text-xs font-bold rounded-lg hover:bg-emerald-50 focus:outline-none transition-colors"
                      >
                        <Eye size={14} />
                        <span>View Details</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 3: Public Documents */}
        {activeTab === 'documents' && (
          <div className="space-y-6 animate-fadeIn">
            <h2 className="text-lg font-bold text-gray-800 mb-4">Official Public Releases</h2>
            
            {documents.length === 0 ? (
              <div className="bg-white p-12 text-center rounded-2xl border border-gray-200 flex flex-col items-center">
                <FolderOpen className="w-12 h-12 text-gray-300 mb-3" />
                <p className="font-bold text-gray-500">No Public Documents Released</p>
                <p className="text-xs text-gray-400 mt-1">There are no ordinances, resolutions, or transparency documents posted yet.</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                {documents.map(doc => (
                  <div key={doc.id} className="bg-white rounded-2xl border border-gray-200 p-5 flex flex-col justify-between shadow-sm">
                    <div className="flex gap-4 items-start mb-4">
                      {getFileIcon(doc.file_path)}
                      <div className="min-w-0 flex-1">
                        <h3 className="font-bold text-gray-800 text-sm leading-snug truncate" title={doc.title}>
                          {doc.title}
                        </h3>
                        <span className="text-[10px] text-gray-450 font-bold block uppercase tracking-wider mt-0.5">
                          {doc.type} • {doc.department || 'General'}
                        </span>
                      </div>
                    </div>

                    <div className="flex justify-between items-center text-[10px] text-gray-400 font-bold mb-4">
                      <span>Size: {formatBytes(doc.file_size)}</span>
                      <span>Released: {formatDate(doc.created_at)}</span>
                    </div>

                    <button
                      onClick={() => handleDownloadDoc(doc.id, doc.title, doc.file_path)}
                      className="w-full py-2 bg-brand-primary hover:bg-brand-primary/95 text-white text-xs font-bold rounded-lg transition-colors flex items-center justify-center gap-2 focus:outline-none shadow-sm"
                    >
                      <Download size={14} />
                      <span>Download File</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 4: About */}
        {activeTab === 'about' && (
          <div className="space-y-6 animate-fadeIn">
            <div className="bg-white rounded-2xl border border-gray-200 p-6 shadow-sm leading-relaxed">
              <h2 className="text-lg font-bold text-gray-800 mb-4">Barangay Pagawan Information</h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-8 text-sm">
                <div>
                  <h3 className="font-bold text-brand-secondary mb-2">Our Mission</h3>
                  <p className="text-gray-650 mb-4">
                    To deliver standard administrative services, implement development projects, and assure active citizen inclusion in local legislation, budgeting, and transparency initiatives.
                  </p>
                  
                  <h3 className="font-bold text-brand-secondary mb-2">Our Vision</h3>
                  <p className="text-gray-650">
                    A secure, healthy, and transparent Barangay Pagawan where funds are audited, public services are standard, and residents participate actively in governance.
                  </p>
                </div>
                <div>
                  <h3 className="font-bold text-brand-secondary mb-3">Barangay Council & Officials</h3>
                  <ul className="space-y-2 font-medium">
                    <li className="flex justify-between border-b pb-1">
                      <span className="text-gray-800">Hon. Barangay Captain</span>
                      <span className="text-gray-500">Hon. Barangay Captain (Captain)</span>
                    </li>
                    <li className="flex justify-between border-b pb-1">
                      <span className="text-gray-800">Barangay Treasurer</span>
                      <span className="text-gray-500">Barangay Treasurer (Treasurer)</span>
                    </li>
                    <li className="flex justify-between border-b pb-1">
                      <span className="text-gray-800">Barangay Secretary</span>
                      <span className="text-gray-500">Barangay Secretary (Secretary)</span>
                    </li>
                    <li className="flex justify-between">
                      <span className="text-gray-800">Office Location</span>
                      <span className="text-gray-500">Barangay Pagawan Hall</span>
                    </li>
                  </ul>
                </div>
              </div>
            </div>
          </div>
        )}
      </main>

      {/* View Published Report Modal */}
      <Modal
        isOpen={viewingReport !== null}
        onClose={() => setViewingReport(null)}
        title="Official Budget Report Details"
        size="lg"
      >
        {viewingReport && (
          <div className="space-y-6">
            {/* PDF export button */}
            <div className="p-3 bg-gray-100 rounded-lg flex items-center justify-between">
              <span className="text-xs text-gray-500 font-semibold">Published Statement</span>
              <button
                onClick={() => exportTableToPDF(`portal-print-${viewingReport.id}`, viewingReport.title, `Barangay_Pagawan_Report_${viewingReport.id}`)}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-brand-primary text-white text-xs font-bold rounded-md hover:bg-brand-primary/95 transition-colors focus:outline-none"
              >
                <Download size={14} />
                <span>Export PDF</span>
              </button>
            </div>

            {/* Document sheet */}
            <div 
              id={`portal-print-${viewingReport.id}`}
              className="p-4 sm:p-8 bg-white border border-gray-200 shadow-sm rounded-xl space-y-5 sm:space-y-6 text-gray-800 overflow-x-auto"
            >
              {/* Header Letterhead */}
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
                <h1 className="text-sm sm:text-base font-bold uppercase tracking-wider text-gray-800">{viewingReport.title}</h1>
                <p className="text-xs text-gray-500 font-bold uppercase tracking-wider mt-0.5">COVERING PERIOD: {viewingReport.period}</p>
              </div>

              {/* Financial Metrics Summary Table */}
              <div className="bg-gray-50 p-3 sm:p-4 rounded-xl border border-gray-150 space-y-3">
                <h3 className="text-xs font-bold text-brand-secondary uppercase tracking-wider">Financial Summary</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 sm:gap-4 text-xs font-semibold">
                  <div className="flex justify-between border-b pb-1">
                    <span className="text-gray-400 uppercase">Allocated Budget:</span>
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
                    <span className="text-gray-400 uppercase">Net Savings:</span>
                    <span className={`font-bold ${((viewingReport.total_income || 0) - (viewingReport.total_expenditure || 0)) >= 0 ? 'text-green-700' : 'text-red-750'}`}>
                      {formatCurrency((viewingReport.total_income || 0) - (viewingReport.total_expenditure || 0))}
                    </span>
                  </div>
                </div>
              </div>

              {/* Narrative Content */}
              <div className="space-y-2 whitespace-pre-line text-xs sm:text-sm leading-relaxed text-gray-700">
                <h3 className="text-xs font-bold text-brand-secondary uppercase tracking-wider border-b pb-1">Narrative Notes</h3>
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

      {/* Footer */}
      <footer className="bg-emerald-950 text-emerald-400 text-center py-4 text-xs font-medium border-t border-emerald-900 mt-auto">
        <div className="max-w-7xl mx-auto px-6">
          © {new Date().getFullYear()} Barangay Pagawan, Manticao, Misamis Oriental. All Rights Reserved. Full Disclosure Policy Portal.
        </div>
      </footer>
    </div>
  );
};

export default ResidentPortal;
