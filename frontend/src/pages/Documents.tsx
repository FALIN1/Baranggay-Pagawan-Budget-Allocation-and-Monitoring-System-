import React, { useState, useEffect } from 'react';
import { useForm } from 'react-hook-form';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { Document, BudgetItem } from '../types';
import { formatDate, formatBytes } from '../utils/formatters';
import Modal from '../components/Modal';
import Badge from '../components/Badge';
import { 
  FileText, FileSpreadsheet, Image, FileArchive, FileCode, File, 
  Upload, Search, Download, Trash2, Globe, Lock, Plus
} from 'lucide-react';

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
const DOC_TYPES = ['Ordinance', 'Resolution', 'Budget Report', 'Transparency Report', 'AIP', 'Other'];

export const Documents: React.FC = () => {
  const { user } = useAuth();
  const [documents, setDocuments] = useState<Document[]>([]);
  const [budgetProjects, setBudgetProjects] = useState<BudgetItem[]>([]);
  const [loading, setLoading] = useState(true);

  // Filters
  const [deptFilter, setDeptFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  // Modals
  const [isUploadOpen, setIsUploadOpen] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const canUpload = ['captain', 'secretary'].includes(user?.role || '');
  const canUploadProjectDoc = ['captain', 'secretary', 'treasurer'].includes(user?.role || '');

  const { register, handleSubmit, watch, reset, formState: { errors } } = useForm({
    defaultValues: {
      title: '',
      type: 'Transparency Report',
      department: 'General Administration',
      budget_item_id: '',
      requirement_label: '',
      is_public: false
    }
  });

  const selectedProjectId = watch('budget_item_id');
  const selectedProjectObj = budgetProjects.find(p => String(p.id) === String(selectedProjectId));

  const fetchDocuments = async () => {
    setLoading(true);
    try {
      const [docsRes, budgetRes] = await Promise.all([
        api.get(`/documents?department=${deptFilter}&type=${typeFilter}&search=${searchQuery}`),
        api.get('/budget')
      ]);
      setDocuments(docsRes.data);
      setBudgetProjects(budgetRes.data);
    } catch (err) {
      console.error('Failed to load documents:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchDocuments();
  }, [deptFilter, typeFilter, searchQuery]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      setSelectedFile(e.target.files[0]);
    }
  };

  const onUploadSubmit = async (data: any) => {
    if (!selectedFile) {
      setUploadError('Please select a file to upload.');
      return;
    }

    setIsSubmitting(true);
    setUploadError(null);

    const formData = new FormData();
    formData.append('title', data.title);
    formData.append('type', data.type);
    formData.append('department', data.department);
    if (data.budget_item_id) {
      formData.append('budget_item_id', String(data.budget_item_id));
    }
    if (data.requirement_label) {
      formData.append('requirement_label', data.requirement_label);
    }
    formData.append('is_public', String(data.is_public));
    formData.append('file', selectedFile);

    try {
      await api.post('/documents', formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      setIsUploadOpen(false);
      setSelectedFile(null);
      fetchDocuments();
    } catch (err: any) {
      setUploadError(err.response?.data?.message || 'Failed to upload document.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handlePublishToggle = async (id: number) => {
    try {
      await api.put(`/documents/${id}/publish`);
      fetchDocuments();
    } catch (err) {
      console.error('Failed to toggle publish status:', err);
    }
  };

  const handleDownload = async (id: number, title: string, path: string) => {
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
      alert('Failed to download document. Please make sure the file exists on the server.');
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleteConfirmId) return;
    try {
      await api.delete(`/documents/${deleteConfirmId}`);
      setDeleteConfirmId(null);
      fetchDocuments();
    } catch (err: any) {
      alert(err.response?.data?.message || 'Failed to delete document.');
      setDeleteConfirmId(null);
    }
  };

  const getFileIcon = (filePath: string) => {
    const ext = filePath.split('.').pop()?.toLowerCase();
    switch (ext) {
      case 'pdf':
        return <FileText className="w-8 h-8 text-red-500" />;
      case 'xls':
      case 'xlsx':
      case 'csv':
      case 'ods':
        return <FileSpreadsheet className="w-8 h-8 text-green-600" />;
      case 'png':
      case 'jpg':
      case 'jpeg':
      case 'webp':
      case 'gif':
      case 'svg':
        return <Image className="w-8 h-8 text-blue-500" />;
      case 'zip':
      case 'rar':
      case '7z':
      case 'tar':
      case 'gz':
        return <FileArchive className="w-8 h-8 text-amber-600" />;
      case 'doc':
      case 'docx':
      case 'txt':
      case 'rtf':
      case 'odt':
      case 'ppt':
      case 'pptx':
        return <FileText className="w-8 h-8 text-indigo-500" />;
      default:
        return <File className="w-8 h-8 text-gray-500" />;
    }
  };

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-800">Official Document Library</h1>
          <p className="text-xs sm:text-sm text-gray-500">Manage government clearances, resolutions, budgets, and transparency reports.</p>
        </div>

        {/* Buttons */}
        <div className="flex items-center gap-3 w-full sm:w-auto">
          {canUploadProjectDoc && (
            <button
              onClick={() => {
                setUploadError(null);
                setSelectedFile(null);
                reset({
                  title: '',
                  type: user?.role === 'treasurer' ? 'AIP' : 'Transparency Report',
                  department: 'General Administration',
                  budget_item_id: '',
                  requirement_label: '',
                  is_public: false
                });
                setIsUploadOpen(true);
              }}
              className="flex items-center justify-center gap-2 px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 transition-colors focus:outline-none shadow-sm min-h-[38px] w-full sm:w-auto"
            >
              <Upload size={16} />
              <span>Upload Document</span>
            </button>
          )}
        </div>
      </div>

      {/* Filters bar */}
      <div className="bg-white p-3 sm:p-4 rounded-xl border border-gray-200 shadow-sm grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4">
        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Document Type</label>
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none"
          >
            <option value="">All Types</option>
            {DOC_TYPES.map(type => <option key={type} value={type}>{type}</option>)}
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

        <div className="flex flex-col sm:col-span-2 lg:col-span-1">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Search Keywords</label>
          <div className="relative">
            <Search className="absolute left-2.5 top-2.5 sm:top-2 h-4 w-4 text-gray-400" />
            <input
              type="text"
              placeholder="Search by document title..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-8 pr-3 py-2 sm:py-1.5 w-full border border-gray-300 rounded-lg text-base sm:text-xs focus:outline-none focus:ring-1 focus:ring-brand-primary"
            />
          </div>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center min-h-[40vh]">
          <div className="inline-block animate-spin rounded-full h-8 w-8 border-4 border-brand-primary border-t-transparent"></div>
        </div>
      ) : documents.length === 0 ? (
        <div className="bg-white p-8 sm:p-12 text-center rounded-xl border border-gray-200 flex flex-col items-center">
          <FileText className="w-12 h-12 text-gray-300 mb-3" />
          <p className="font-bold text-gray-500">No Documents Uploaded</p>
          <p className="text-xs text-gray-400 mt-1">There are no files uploaded matching the select filter criteria.</p>
        </div>
      ) : (
        /* Document Cards Grid Layout */
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
          {documents.map((doc) => (
            <div 
              key={doc.id}
              className="bg-white rounded-xl shadow-sm border border-gray-200 p-5 flex flex-col justify-between hover:shadow-md transition-all duration-200"
            >
              <div className="flex gap-4 items-start mb-4">
                {getFileIcon(doc.file_path)}
                <div className="min-w-0 flex-1">
                  <h3 className="font-bold text-gray-800 text-sm leading-snug truncate" title={doc.title}>
                    {doc.title}
                  </h3>
                  <span className="text-[10px] text-gray-450 font-bold block uppercase tracking-wider mt-0.5">
                    {doc.type} • {doc.department || 'General'}
                  </span>
                  {doc.budget_item_title && (
                    <span className="inline-block mt-1 px-2 py-0.5 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded text-[10px] font-bold truncate max-w-full">
                      Project: {doc.budget_item_title}{doc.requirement_label ? ` (${doc.requirement_label})` : ''}
                    </span>
                  )}
                </div>
              </div>

              {/* Upload Meta */}
              <div className="space-y-1.5 mb-5 text-[11px] font-semibold text-gray-500">
                <div className="flex justify-between">
                  <span className="text-gray-450">File Size:</span>
                  <span>{formatBytes(doc.file_size)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-450">Uploaded:</span>
                  <span>{formatDate(doc.created_at)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-450">Uploader:</span>
                  <span className="truncate max-w-[120px]">{doc.uploaded_by_name || 'System Admin'}</span>
                </div>
              </div>

              {/* Actions footer of card */}
              <div className="flex items-center justify-between pt-3 border-t border-gray-100">
                {/* Visibility Badge & Action */}
                <div>
                  {canUpload ? (
                    <button
                      onClick={() => handlePublishToggle(doc.id)}
                      className="flex items-center gap-1 text-[10px] font-bold focus:outline-none transition-colors"
                      title={doc.is_public ? 'Make Private (hide from resident portal)' : 'Publish (make visible on resident portal)'}
                    >
                      {doc.is_public === 1 || doc.is_public === true ? (
                        <span className="text-green-600 flex items-center gap-1">
                          <Globe size={12} />
                          <span>PUBLIC</span>
                        </span>
                      ) : (
                        <span className="text-gray-400 flex items-center gap-1">
                          <Lock size={12} />
                          <span>PRIVATE</span>
                        </span>
                      )}
                    </button>
                  ) : (
                    <Badge 
                      text={doc.is_public ? 'Public' : 'Private'} 
                      variant={doc.is_public ? 'green' : 'gray'} 
                    />
                  )}
                </div>

                {/* Operations */}
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => handleDownload(doc.id, doc.title, doc.file_path)}
                    className="p-1.5 bg-gray-50 text-brand-secondary hover:bg-emerald-50 hover:text-brand-primary rounded-lg transition-colors focus:outline-none"
                    title="Download File"
                  >
                    <Download size={14} />
                  </button>
                  {(canUpload || (user?.role === 'treasurer' && doc.budget_item_id)) && (
                    <button
                      onClick={() => setDeleteConfirmId(doc.id)}
                      className="p-1.5 bg-gray-50 text-red-600 hover:bg-red-50 rounded-lg transition-colors focus:outline-none"
                      title="Delete Document"
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Upload Modal */}
      <Modal
        isOpen={isUploadOpen}
        onClose={() => setIsUploadOpen(false)}
        title="Upload Document"
        size="md"
      >
        <form onSubmit={handleSubmit(onUploadSubmit)} className="space-y-4">
          {uploadError && (
            <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-xs font-semibold rounded-lg flex items-center gap-2">
              <Lock size={16} />
              <span>{uploadError}</span>
            </div>
          )}

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Document Title</label>
            <input
              type="text"
              {...register('title', { required: 'Document title is required' })}
              placeholder="Ex. 2025 Annual Budget Ordinance"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
            />
            {errors.title && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.title.message}</p>}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Document Type</label>
              <select
                {...register('type', { required: true })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
              >
                {DOC_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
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

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                Link to AIP Project {user?.role === 'treasurer' ? '(Required)' : '(Optional)'}
              </label>
              <select
                {...register('budget_item_id', {
                  required: user?.role === 'treasurer' ? 'Treasurers must attach uploads to an AIP project' : false
                })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
              >
                <option value="">None (General Barangay Document)</option>
                {budgetProjects.map(p => (
                  <option key={p.id} value={p.id}>
                    FY {p.aip_year} - {p.title}
                  </option>
                ))}
              </select>
              {errors.budget_item_id && (
                <p className="text-red-500 text-[10px] mt-1 font-semibold">{String(errors.budget_item_id.message)}</p>
              )}
            </div>

            {selectedProjectObj && (
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                  Supporting Document Type / Slot
                </label>
                <select
                  {...register('requirement_label')}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
                >
                  <option value="Supporting Document">General Supporting Document</option>
                  {(selectedProjectObj.required_documents || []).map(reqDoc => (
                    <option key={reqDoc} value={reqDoc}>{reqDoc}</option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {/* Custom File Upload Box */}
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
              Select Document File (PDF, Word, Excel, CSV, Text, etc. - Max 50MB)
            </label>
            <div className="flex items-center justify-center w-full">
              <label className="flex flex-col items-center justify-center w-full h-28 border-2 border-gray-300 border-dashed rounded-lg cursor-pointer bg-gray-55/50 hover:bg-gray-100 transition-colors">
                <div className="flex flex-col items-center justify-center pt-5 pb-6">
                  <Upload className="w-8 h-8 text-gray-400 mb-2" />
                  <p className="text-xs text-gray-750 font-semibold px-4 text-center truncate max-w-full">
                    {selectedFile ? selectedFile.name : 'Click to select document or drag & drop'}
                  </p>
                  <p className="text-[10px] text-gray-400 mt-1">PDF, Word (DOC/DOCX), Excel (XLS/XLSX), CSV, Text, Presentations, or Images</p>
                </div>
                <input 
                  type="file" 
                  className="hidden" 
                  accept=".pdf,.docx,.doc,.xlsx,.xls,.csv,.txt,.rtf,.odt,.ods,.odp,.ppt,.pptx,.png,.jpg,.jpeg,.webp,.zip,.rar"
                  onChange={handleFileChange}
                />
              </label>
            </div>
          </div>

          {/* Public checkbox */}
          <div className="flex items-center gap-2 pt-2">
            <input
              type="checkbox"
              id="is_public_check"
              {...register('is_public')}
              className="w-4 h-4 text-brand-primary border-gray-300 rounded focus:ring-brand-primary"
            />
            <label htmlFor="is_public_check" className="text-xs font-semibold text-gray-700 select-none cursor-pointer">
              Publish to Resident Public Portal
            </label>
          </div>

          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2.5 sm:gap-3 pt-4 border-t border-gray-150">
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => setIsUploadOpen(false)}
              className="w-full sm:w-auto px-4 py-2.5 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 focus:outline-none min-h-[40px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="w-full sm:w-auto px-4 py-2.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 focus:outline-none flex items-center justify-center gap-2 min-h-[40px]"
            >
              {isSubmitting ? (
                <>
                  <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                  <span>Uploading...</span>
                </>
              ) : (
                <span>Upload Document</span>
              )}
            </button>
          </div>
        </form>
      </Modal>

      {/* Delete confirmation */}
      <Modal
        isOpen={deleteConfirmId !== null}
        onClose={() => setDeleteConfirmId(null)}
        title="Delete Document"
        size="sm"
      >
        <div className="text-center">
          <p className="text-sm text-gray-600 mb-6">Are you sure you want to permanently delete this document from the server? This action cannot be undone.</p>
          <div className="flex justify-center gap-3">
            <button onClick={() => setDeleteConfirmId(null)} className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 focus:outline-none">Cancel</button>
            <button onClick={handleDeleteConfirm} className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-bold rounded-lg focus:outline-none">Delete</button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default Documents;
