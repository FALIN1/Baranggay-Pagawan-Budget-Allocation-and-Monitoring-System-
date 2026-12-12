import React, { useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { Document } from '../types';
import { formatDate, formatBytes } from '../utils/formatters';
import { downloadAuthenticatedDocument } from '../utils/fileDownload';
import { pollDocumentStatus } from '../utils/documentProcessing';
import { buildCacheKey, getCachedEntry, setCachedEntry, invalidateModule } from '../utils/aipCache';
import Modal from '../components/Modal';
import Badge from '../components/Badge';
import DocumentPreviewModal from '../components/DocumentPreviewModal';
import { 
  FileText, FileSpreadsheet, Image, FileArchive, FileCode, File, 
  Upload, Search, Download, Trash2, Globe, Lock, Plus, Eye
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
  const [loading, setLoading] = useState(true);

  // Filters
  const [deptFilter, setDeptFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  // Modals
  const [isUploadOpen, setIsUploadOpen] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [previewDoc, setPreviewDoc] = useState<{ id: number; title: string } | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [searchParams] = useSearchParams();
  const canUpload = ['creator', 'barangay_captain', 'barangay_secretary'].includes(user?.role || '');

  useEffect(() => {
    if (canUpload && searchParams.get('action') === 'upload') {
      setIsUploadOpen(true);
    }
  }, [canUpload, searchParams]);

  const { register, handleSubmit, reset, formState: { errors } } = useForm({
    defaultValues: {
      title: '',
      type: 'Transparency Report',
      department: 'General Administration',
      is_public: false
    }
  });

  const fetchDocuments = async (forceRefresh = false) => {
    const cacheKey = buildCacheKey('documents', 'all', `${deptFilter}|${typeFilter}|${searchQuery}`);
    const cached = !forceRefresh ? getCachedEntry<Document[]>(cacheKey) : null;
    if (cached) {
      setDocuments(cached.data);
      setLoading(false);
      if (cached.isFresh) return;
    } else {
      setLoading(true);
    }
    try {
      const docsRes = await api.get(`/documents?department=${deptFilter}&type=${typeFilter}&search=${searchQuery}`);
      setDocuments(docsRes.data);
      setCachedEntry(cacheKey, docsRes.data, 'documents', 'all');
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

  const [uploadProgress, setUploadProgress] = useState<number | null>(null);

  const patchDocStatus = (id: number, patch: Partial<Document>) => {
    setDocuments(prev => prev.map(d => (d.id === id ? { ...d, ...patch } : d)));
  };

  const watchProcessing = async (docId: number) => {
    // Legacy documents may still be preparing (423 path). Poll briefly, then refresh.
    try {
      const final = await pollDocumentStatus(docId, {
        intervalMs: 3000,
        maxWaitMs: 60000,
        onUpdate: (s) => patchDocStatus(docId, { process_status: s.process_status, redaction_status: s.redaction_status, process_error: s.process_error }),
      });
      patchDocStatus(docId, { process_status: final.process_status, redaction_status: final.redaction_status, process_error: final.process_error });
      if (final.process_status === 'completed') {
        invalidateModule('documents');
        fetchDocuments(true);
      }
    } catch {
      // Polling aborted/failed: keep last known status; user can retry via buttons.
    }
  };

  const onUploadSubmit = async (data: any) => {
    if (!selectedFile) {
      setUploadError('Please select a file to upload.');
      return;
    }

    setIsSubmitting(true);
    setUploadError(null);
    setUploadProgress(0);

    const formData = new FormData();
    formData.append('title', data.title);
    formData.append('type', data.type);
    formData.append('department', data.department);
    formData.append('is_public', String(data.is_public));
    formData.append('file', selectedFile);

    try {
      const res = await api.post('/documents', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
        onUploadProgress: (e: any) => {
          if (e.total) setUploadProgress(Math.round((e.loaded / e.total) * 100));
        },
      });
      const newId: number | undefined = res.data?.id || res.data?.document_id;
      const isBlocked = Boolean(res.data?.security_blocked);
      const blockedWarn: string | undefined = res.data?.warning;
      setIsUploadOpen(false);
      setSelectedFile(null);
      setUploadProgress(null);
      invalidateModule('documents');
      if (isBlocked && blockedWarn) {
        setUploadError(blockedWarn);
      }
      if (newId) {
        // Show the new document immediately. Manual redaction: the verified copy
        // is ready at upload (zero boxes), unless blocked by security scan.
        setDocuments(prev => {
          if (prev.some(d => d.id === newId)) return prev;
          const optimistic: Document = {
            id: newId,
            title: data.title,
            type: data.type,
            file_path: selectedFile.name,
            file_size: selectedFile.size,
            is_public: isBlocked ? false : data.is_public,
            department: data.department,
            created_at: new Date().toISOString(),
            process_status: isBlocked ? 'failed' : 'completed',
            process_error: isBlocked ? blockedWarn : undefined,
            security_blocked: isBlocked,
            redaction_status: isBlocked ? 'failed' : 'completed',
          };
          return [optimistic, ...prev];
        });
      } else {
        fetchDocuments(true);
      }
    } catch (err: any) {
      setUploadError(err.response?.data?.message || 'Failed to upload document.');
    } finally {
      setIsSubmitting(false);
      setUploadProgress(null);
    }
  };

  const handlePublishToggle = async (id: number) => {
    try {
      await api.put(`/documents/${id}/publish`);
      invalidateModule('documents');
      fetchDocuments(true);
    } catch (err) {
      console.error('Failed to toggle publish status:', err);
    }
  };

  const [downloadingId, setDownloadingId] = useState<number | null>(null);

  const handleDownload = async (id: number, title: string, path: string) => {
    setDownloadingId(id);
    try {
      await downloadAuthenticatedDocument({ docId: id, title, filePath: path });
    } catch (err: any) {
      alert(err?.response?.data?.message || 'Failed to download document. Please make sure you are signed in and the file exists.');
    } finally {
      setDownloadingId(null);
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleteConfirmId || deleteBusy) return;
    const targetId = deleteConfirmId;
    // Optimistic removal: instant UI update, preview close, cache purge.
    // On backend failure the item is restored exactly where it was.
    let removedIndex = -1;
    let removedDoc: Document | undefined;
    setDocuments(prev => {
      removedIndex = prev.findIndex(d => d.id === targetId);
      removedDoc = removedIndex >= 0 ? prev[removedIndex] : undefined;
      return prev.filter(d => d.id !== targetId);
    });
    if (previewDoc?.id === targetId) setPreviewDoc(null);
    setDeleteBusy(true);
    setNotice(null);
    setDeleteConfirmId(null);
    try {
      await api.delete(`/documents/${targetId}`);
      // Success: purge cached lists so the deleted doc can never resurrect
      // from stale cache, then background-refetch (forced, bypasses cache).
      invalidateModule('documents');
      setNotice({ type: 'success', text: 'Document deleted.' });
      void fetchDocuments(true);
    } catch (err: any) {
      // Failure: restore the item (preserved in interface) and report.
      if (removedDoc) {
        setDocuments(prev => {
          if (prev.some(d => d.id === targetId)) return prev;
          const next = [...prev];
          next.splice(Math.max(0, removedIndex), 0, removedDoc as Document);
          return next;
        });
      }
      setNotice({ type: 'error', text: err.response?.data?.message || 'Failed to delete document. The document was kept.' });
    } finally {
      setDeleteBusy(false);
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
          {canUpload && (
            <button
              onClick={() => {
                setUploadError(null);
                setSelectedFile(null);
                reset({
                  title: '',
                  type: 'Transparency Report',
                  department: 'General Administration',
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

      {notice && (
        <div className={`px-4 py-2.5 rounded-lg border text-xs font-semibold flex items-center justify-between gap-3 ${
          notice.type === 'success' ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-red-50 text-red-700 border-red-200'
        }`} role="status">
          <span>{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} className="font-bold hover:opacity-70" aria-label="Dismiss">×</button>
        </div>
      )}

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
                  <span className="truncate max-w-[120px]">{doc.uploaded_by_name || 'System Official'}</span>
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
                    onClick={() => setPreviewDoc({ id: doc.id, title: doc.title })}
                    className="p-1.5 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 rounded-lg transition-colors focus:outline-none"
                    title="Preview Document"
                  >
                    <Eye size={16} />
                  </button>
                  <button
                    onClick={() => handleDownload(doc.id, doc.title, doc.file_path)}
                    disabled={downloadingId === doc.id}
                    className="p-1.5 bg-gray-50 text-brand-secondary hover:bg-emerald-50 hover:text-brand-primary rounded-lg transition-colors focus:outline-none disabled:opacity-50"
                    title={downloadingId === doc.id ? 'Downloading...' : 'Download File'}
                  >
                    {downloadingId === doc.id ? (
                      <div className="w-3.5 h-3.5 border-2 border-brand-primary border-t-transparent rounded-full animate-spin" />
                    ) : (
                      <Download size={14} />
                    )}
                  </button>
                  {canUpload && (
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
                  accept=".pdf,.docx,.doc,.xlsx,.xls,.csv,.txt,.rtf,.odt,.ods,.odp,.ppt,.pptx,.png,.jpg,.jpeg,.gif,.webp,.svg,.json,.xml"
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
                  <span>{uploadProgress !== null ? `Uploading... ${uploadProgress}%` : 'Uploading...'}</span>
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

      <DocumentPreviewModal
        docId={previewDoc?.id ?? null}
        initialTitle={previewDoc?.title}
        onClose={() => setPreviewDoc(null)}
        onUpdated={() => {
          invalidateModule('documents');
          fetchDocuments(true);
        }}
      />
    </div>
  );
};

export default Documents;
