import React, { useState } from 'react';
import api from '../api';
import { TransactionAttachment } from '../utils/financeTypes';
import { formatBytes, formatDate } from '../utils/formatters';
import { FileText, Image, Eye, Download, Upload, Trash2, RefreshCw, History, X, Lock } from 'lucide-react';

interface AttachmentPanelProps {
  targetType: 'income_record_id' | 'expenditure_record_id' | 'revision_id';
  targetId: number;
  attachments: TransactionAttachment[];
  archivedAttachments?: TransactionAttachment[];
  categories: string[];
  canEdit: boolean;
  onChanged: () => void;
}

export const AttachmentPanel: React.FC<AttachmentPanelProps> = ({
  targetType,
  targetId,
  attachments,
  archivedAttachments = [],
  categories,
  canEdit,
  onChanged
}) => {
  const [selectedCategory, setSelectedCategory] = useState(categories[0] || 'Supporting Document');
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [previewDoc, setPreviewDoc] = useState<{ title: string; url: string; mime: string } | null>(null);

  const handleUploadNew = async () => {
    if (selectedFiles.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      const formData = new FormData();
      formData.append(targetType, String(targetId));
      formData.append('attachment_category', selectedCategory);
      selectedFiles.forEach(f => formData.append('files', f));
      await api.post('/documents/attachments', formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      setSelectedFiles([]);
      onChanged();
    } catch (err: any) {
      setError(err.response?.data?.message || 'Failed to upload supporting file(s).');
    } finally {
      setUploading(false);
    }
  };

  const handleReplace = async (docId: number, file: File) => {
    setUploading(true);
    setError(null);
    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('attachment_category', selectedCategory);
      await api.post(`/documents/${docId}/replace`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      onChanged();
    } catch (err: any) {
      setError(err.response?.data?.message || 'Failed to replace attachment.');
    } finally {
      setUploading(false);
    }
  };

  const handleArchive = async (docId: number) => {
    setError(null);
    try {
      await api.delete(`/documents/${docId}`);
      onChanged();
    } catch (err: any) {
      setError(err.response?.data?.message || 'Failed to remove attachment.');
    }
  };

  const handlePreview = async (doc: TransactionAttachment) => {
    setError(null);
    try {
      const res = await api.get(`/documents/${doc.id}/preview`, { responseType: 'blob' });
      const rawHeaderMime = res.headers?.['content-type'];
      const mime = doc.mime_type || (typeof rawHeaderMime === 'string' ? rawHeaderMime : 'application/pdf');
      const blob = new Blob([res.data], { type: mime });
      const url = window.URL.createObjectURL(blob);
      setPreviewDoc({ title: doc.original_filename || doc.title, url, mime });
    } catch (err: any) {
      setError(err.response?.data?.message || 'Unable to preview document.');
    }
  };

  const handleDownload = async (doc: TransactionAttachment) => {
    setError(null);
    try {
      const res = await api.get(`/documents/${doc.id}/download`, { responseType: 'blob' });
      const url = window.URL.createObjectURL(new Blob([res.data]));
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', doc.original_filename || doc.title);
      document.body.appendChild(link);
      link.click();
      link.parentNode?.removeChild(link);
      window.URL.revokeObjectURL(url);
    } catch (err: any) {
      setError(err.response?.data?.message || 'Unable to download document.');
    }
  };

  const closePreview = () => {
    if (previewDoc?.url) window.URL.revokeObjectURL(previewDoc.url);
    setPreviewDoc(null);
  };

  const renderIcon = (doc: TransactionAttachment) => {
    const ext = (doc.file_path || '').split('.').pop()?.toLowerCase();
    if (ext === 'pdf') return <FileText size={16} className="text-red-500 flex-shrink-0" />;
    return <Image size={16} className="text-blue-500 flex-shrink-0" />;
  };

  return (
    <div className="bg-gray-50 p-3.5 rounded-xl border border-gray-200 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Lock size={13} className="text-brand-secondary" />
          <h4 className="text-xs font-bold uppercase tracking-wider text-gray-700">
            Internal Supporting Documents ({attachments.length})
          </h4>
        </div>
        {archivedAttachments.length > 0 && (
          <button
            type="button"
            onClick={() => setShowHistory(h => !h)}
            className="inline-flex items-center gap-1 text-[11px] font-bold text-gray-600 hover:text-brand-primary"
          >
            <History size={13} />
            <span>{showHistory ? 'Hide History' : `History (${archivedAttachments.length})`}</span>
          </button>
        )}
      </div>

      {error && (
        <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg font-semibold">
          {error}
        </div>
      )}

      {attachments.length === 0 ? (
        <p className="text-xs text-gray-500 italic">No active supporting documents attached yet.</p>
      ) : (
        <div className="divide-y divide-gray-200 bg-white rounded-lg border border-gray-200">
          {attachments.map(doc => (
            <div key={doc.id} className="p-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                {renderIcon(doc)}
                <div className="min-w-0">
                  <p className="font-bold text-gray-800 truncate">{doc.original_filename || doc.title}</p>
                  <p className="text-[10px] text-gray-500">
                    {doc.attachment_category || 'Supporting Document'} • {formatBytes(doc.file_size)} • {formatDate(doc.created_at)}
                    {doc.uploaded_by_name ? ` • ${doc.uploaded_by_name}` : ''}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1.5 flex-shrink-0">
                <button
                  type="button"
                  onClick={() => handlePreview(doc)}
                  className="inline-flex items-center gap-1 px-2 py-1 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 rounded text-[11px] font-bold"
                  title="Preview Document"
                >
                  <Eye size={12} />
                  <span>Preview</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleDownload(doc)}
                  className="inline-flex items-center gap-1 px-2 py-1 bg-emerald-50 text-brand-primary hover:bg-emerald-100 rounded text-[11px] font-bold"
                  title="Download Document"
                >
                  <Download size={12} />
                  <span>Download</span>
                </button>
                {canEdit && (
                  <>
                    <label
                      className="inline-flex items-center gap-1 px-2 py-1 bg-gray-100 text-gray-700 hover:bg-gray-200 rounded text-[11px] font-bold cursor-pointer"
                      title="Replace file while preserving previous version in history"
                    >
                      <RefreshCw size={12} />
                      <span>Replace</span>
                      <input
                        type="file"
                        accept=".pdf,.jpg,.jpeg,.png"
                        className="hidden"
                        disabled={uploading}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) handleReplace(doc.id, f);
                          e.target.value = '';
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => handleArchive(doc.id)}
                      className="p-1 text-red-600 hover:bg-red-50 rounded"
                      title="Remove from active list (preserves archive history)"
                    >
                      <Trash2 size={13} />
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {showHistory && archivedAttachments.length > 0 && (
        <div className="bg-amber-50/60 border border-amber-200 rounded-lg p-2.5 space-y-1.5">
          <p className="text-[10px] font-bold uppercase tracking-wider text-amber-800">
            Preserved Document History (Replaced / Removed)
          </p>
          {archivedAttachments.map(doc => (
            <div key={doc.id} className="flex items-center justify-between gap-2 text-[11px] text-gray-700 bg-white/80 p-2 rounded border border-amber-100">
              <div className="min-w-0">
                <p className="font-semibold truncate">{doc.original_filename || doc.title}</p>
                <p className="text-[10px] text-gray-500">
                  {doc.attachment_category || 'Supporting Document'} • Archived {formatDate(doc.archived_at || doc.created_at)}
                  {doc.archived_by_name ? ` by ${doc.archived_by_name}` : ''}
                </p>
              </div>
              <div className="flex items-center gap-1 flex-shrink-0">
                <button
                  type="button"
                  onClick={() => handlePreview(doc)}
                  className="px-2 py-0.5 bg-white border border-gray-300 rounded text-[10px] font-bold hover:bg-gray-50"
                >
                  Preview
                </button>
                <button
                  type="button"
                  onClick={() => handleDownload(doc)}
                  className="px-2 py-0.5 bg-white border border-gray-300 rounded text-[10px] font-bold hover:bg-gray-50"
                >
                  Download
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {canEdit && (
        <div className="pt-2 border-t border-gray-200 flex flex-col sm:flex-row gap-2 items-stretch sm:items-center">
          <select
            value={selectedCategory}
            onChange={(e) => setSelectedCategory(e.target.value)}
            className="px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs bg-white focus:outline-none"
          >
            {categories.map(c => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
          <label className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 bg-white border border-dashed border-gray-300 hover:border-brand-primary rounded-lg text-xs font-semibold text-gray-700 cursor-pointer">
            <Upload size={13} />
            <span className="truncate">
              {selectedFiles.length > 0
                ? `${selectedFiles.length} file(s) ready (${selectedFiles.map(f => f.name).join(', ')})`
                : 'Attach PDF, JPG, JPEG, PNG (multi-file)'}
            </span>
            <input
              type="file"
              multiple
              accept=".pdf,.jpg,.jpeg,.png"
              className="hidden"
              onChange={(e) => {
                if (e.target.files) setSelectedFiles(Array.from(e.target.files));
              }}
            />
          </label>
          <button
            type="button"
            disabled={uploading || selectedFiles.length === 0}
            onClick={handleUploadNew}
            className="px-3.5 py-1.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 disabled:opacity-50"
          >
            {uploading ? 'Uploading...' : 'Upload'}
          </button>
        </div>
      )}

      {/* Inline Preview Overlay */}
      {previewDoc && (
        <div className="fixed inset-0 z-[70] bg-black/70 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-200 flex items-center justify-between bg-gray-50">
              <span className="text-sm font-bold text-gray-800 truncate">{previewDoc.title}</span>
              <button
                type="button"
                onClick={closePreview}
                className="p-1 text-gray-500 hover:text-gray-800 rounded"
              >
                <X size={18} />
              </button>
            </div>
            <div className="flex-1 overflow-auto p-3 bg-gray-100 flex items-center justify-center min-h-[60vh]">
              {previewDoc.mime.includes('pdf') ? (
                <iframe src={previewDoc.url} title={previewDoc.title} className="w-full h-[72vh] rounded border border-gray-300 bg-white" />
              ) : (
                <img src={previewDoc.url} alt={previewDoc.title} className="max-w-full max-h-[72vh] object-contain rounded shadow" />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default AttachmentPanel;
