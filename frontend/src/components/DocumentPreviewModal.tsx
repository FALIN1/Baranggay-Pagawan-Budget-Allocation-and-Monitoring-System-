import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import api from '../api';
import { downloadAuthenticatedDocument } from '../utils/fileDownload';
import {
  X,
  ZoomIn,
  ZoomOut,
  RotateCw,
  Maximize2,
  Minimize2,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  ShieldCheck,
  ShieldAlert,
  Plus,
  Trash2,
  RefreshCw,
  Save,
  AlertTriangle,
  FileText,
  ScanSearch
} from 'lucide-react';

// Configure PDF.js worker cleanly for Vite/Vercel production builds
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

export interface RedactionBox {
  id: string;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  category: string;
  label: string;
  confidence?: number;
  uncertain?: boolean;
  mode: 'full' | 'partial';
  textMatch?: string;
  replacement?: string;
}

interface PreviewPayload {
  kind: 'pdf' | 'image' | 'html' | 'spreadsheet' | 'slides' | 'text' | 'unsupported';
  mimeType?: string;
  html?: string;
  sheets?: { name: string; rows: string[][] }[];
  slides?: { slideNumber: number; title: string; lines: string[] }[];
  text?: string;
  message?: string;
}

interface PreviewDataResponse {
  id: number;
  title: string;
  type: string;
  file_path: string;
  original_filename: string;
  mime_type: string;
  file_size: number;
  is_public: boolean;
  redaction_status: 'none' | 'pending_review' | 'approved' | 'not_required';
  redaction_boxes: RedactionBox[];
  has_redacted_copy: boolean;
  can_view_original: boolean;
  can_edit_redaction: boolean;
  variant: 'original' | 'redacted';
  preview: PreviewPayload;
}

interface DocumentPreviewModalProps {
  docId: number | null;
  initialTitle?: string;
  onClose: () => void;
  onUpdated?: () => void;
}

export const DocumentPreviewModal: React.FC<DocumentPreviewModalProps> = ({
  docId,
  initialTitle,
  onClose,
  onUpdated
}) => {
  const [data, setData] = useState<PreviewDataResponse | null>(null);
  const [variant, setVariant] = useState<'original' | 'redacted'>('original');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Viewer controls
  const [zoom, setZoom] = useState(1);
  const [fitMode, setFitMode] = useState<'width' | 'screen' | 'custom'>('width');
  const [rotation, setRotation] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);

  // PDF state
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pageNum, setPageNum] = useState(1);
  const [numPages, setNumPages] = useState(1);
  const [canvasDims, setCanvasDims] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const modalRootRef = useRef<HTMLDivElement | null>(null);

  // Image blob URL
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  // Spreadsheet active sheet
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);

  // Redaction editing state
  const [boxes, setBoxes] = useState<RedactionBox[]>([]);
  const [editingRedactions, setEditingRedactions] = useState(false);
  const [selectedBoxId, setSelectedBoxId] = useState<string | null>(null);
  const [savingRedactions, setSavingRedactions] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const dragStateRef = useRef<{
    type: 'move' | 'resize';
    boxId: string;
    startX: number;
    startY: number;
    origBox: RedactionBox;
  } | null>(null);

  const loadDocumentPreview = useCallback(async (targetId: number, targetVariant: 'original' | 'redacted') => {
    setLoading(true);
    setError(null);
    setActionMsg(null);
    setPdfDoc(null);
    setPageNum(1);
    setNumPages(1);
    setActiveSheetIdx(0);

    setImageUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });

    try {
      const res = await api.get<PreviewDataResponse>(`/documents/${targetId}/preview-data?variant=${targetVariant}`);
      const payload = res.data;
      setData(payload);
      setBoxes(Array.isArray(payload.redaction_boxes) ? payload.redaction_boxes : []);
      if (!payload.can_view_original && targetVariant !== 'redacted') {
        setVariant('redacted');
      }

      if (payload.preview.kind === 'pdf') {
        const binRes = await api.get(`/documents/${targetId}/preview?variant=${payload.variant}`, {
          responseType: 'arraybuffer'
        });
        const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(binRes.data) });
        const loadedPdf = await loadingTask.promise;
        setPdfDoc(loadedPdf);
        setNumPages(loadedPdf.numPages || 1);
      } else if (payload.preview.kind === 'image') {
        const imgRes = await api.get(`/documents/${targetId}/preview?variant=${payload.variant}`, {
          responseType: 'blob'
        });
        const blobUrl = URL.createObjectURL(new Blob([imgRes.data], { type: payload.mime_type || 'image/png' }));
        setImageUrl(blobUrl);
      }
    } catch (err: any) {
      const msg = err?.response?.data?.message || err?.message || 'Unable to load document preview.';
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!docId) return;
    loadDocumentPreview(docId, variant);
    return () => {
      setImageUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
    };
  }, [docId, variant, loadDocumentPreview]);

  // Render active PDF page onto canvas
  useEffect(() => {
    let cancelled = false;
    const renderPage = async () => {
      if (!pdfDoc || !canvasRef.current || !containerRef.current) return;
      try {
        const page = await pdfDoc.getPage(pageNum);
        if (cancelled) return;

        const baseViewport = page.getViewport({ scale: 1, rotation });
        const availW = Math.max(280, containerRef.current.clientWidth - 40);
        const availH = Math.max(300, containerRef.current.clientHeight - 40);

        let effectiveScale = zoom;
        if (fitMode === 'width') {
          effectiveScale = availW / baseViewport.width;
        } else if (fitMode === 'screen') {
          effectiveScale = Math.min(availW / baseViewport.width, availH / baseViewport.height);
        }
        effectiveScale = Math.max(0.35, Math.min(3.0, effectiveScale));

        const viewport = page.getViewport({ scale: effectiveScale, rotation });
        const canvas = canvasRef.current;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        setCanvasDims({ width: canvas.width, height: canvas.height });

        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
      } catch (renderErr) {
        if (!cancelled) console.error('PDF page render error:', renderErr);
      }
    };
    renderPage();
    return () => { cancelled = true; };
  }, [pdfDoc, pageNum, zoom, fitMode, rotation]);

  // Pointer drag/resize handlers for interactive redaction boxes
  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag || !canvasDims.width || !canvasDims.height) return;
      const dx = (e.clientX - drag.startX) / canvasDims.width;
      const dy = (e.clientY - drag.startY) / canvasDims.height;

      setBoxes((prev) =>
        prev.map((b) => {
          if (b.id !== drag.boxId) return b;
          if (drag.type === 'move') {
            return {
              ...b,
              x: Math.max(0, Math.min(1 - b.width, Number((drag.origBox.x + dx).toFixed(4)))),
              y: Math.max(0, Math.min(1 - b.height, Number((drag.origBox.y + dy).toFixed(4))))
            };
          }
          return {
            ...b,
            width: Math.max(0.03, Math.min(1 - b.x, Number((drag.origBox.width + dx).toFixed(4)))),
            height: Math.max(0.02, Math.min(1 - b.y, Number((drag.origBox.height + dy).toFixed(4))))
          };
        })
      );
    };

    const onPointerUp = () => {
      dragStateRef.current = null;
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, [canvasDims]);

  if (!docId) return null;

  const toggleFullscreen = async () => {
    if (!modalRootRef.current) return;
    if (!document.fullscreenElement) {
      await modalRootRef.current.requestFullscreen?.().catch(() => {});
      setIsFullscreen(true);
    } else {
      await document.exitFullscreen?.().catch(() => {});
      setIsFullscreen(false);
    }
  };

  const handleAddBox = () => {
    const newBox: RedactionBox = {
      id: `manual-${Date.now()}`,
      page: pageNum,
      x: 0.15,
      y: 0.15,
      width: 0.24,
      height: 0.04,
      category: 'custom',
      label: 'Manual Redaction',
      confidence: 1,
      uncertain: false,
      mode: 'full',
      textMatch: '',
      replacement: '[REDACTED]'
    };
    setBoxes((prev) => [...prev, newBox]);
    setSelectedBoxId(newBox.id);
    setEditingRedactions(true);
  };

  const handleSaveBoxes = async () => {
    if (!data) return;
    setSavingRedactions(true);
    setActionMsg(null);
    try {
      const res = await api.put(`/documents/${data.id}/redactions`, { boxes });
      setBoxes(res.data.redaction_boxes || []);
      setData((prev) => prev ? { ...prev, redaction_status: res.data.redaction_status, redaction_boxes: res.data.redaction_boxes } : prev);
      setActionMsg({ type: 'success', text: 'Proposed redaction boxes saved. Click "Approve Public Copy" when ready.' });
      onUpdated?.();
    } catch (err: any) {
      setActionMsg({ type: 'error', text: err?.response?.data?.message || 'Failed to save redactions.' });
    } finally {
      setSavingRedactions(false);
    }
  };

  const handleRescan = async () => {
    if (!data) return;
    setSavingRedactions(true);
    setActionMsg(null);
    try {
      const res = await api.post(`/documents/${data.id}/redactions/rescan`);
      setBoxes(res.data.redaction_boxes || []);
      setData((prev) => prev ? { ...prev, redaction_status: res.data.redaction_status, redaction_boxes: res.data.redaction_boxes } : prev);
      setActionMsg({ type: 'success', text: res.data.message || 'Sensitive data scan complete.' });
      onUpdated?.();
    } catch (err: any) {
      setActionMsg({ type: 'error', text: err?.response?.data?.message || 'Failed to re-scan document.' });
    } finally {
      setSavingRedactions(false);
    }
  };

  const handleApproveRedaction = async () => {
    if (!data) return;
    setSavingRedactions(true);
    setActionMsg(null);
    try {
      const res = await api.post(`/documents/${data.id}/redactions/approve`, { boxes });
      setData((prev) => prev ? {
        ...prev,
        redaction_status: 'approved',
        has_redacted_copy: true,
        redaction_boxes: res.data.redaction_boxes || boxes
      } : prev);
      setEditingRedactions(false);
      setVariant('redacted');
      setActionMsg({ type: 'success', text: 'Permanent redacted public copy generated. Original file remains intact.' });
      onUpdated?.();
    } catch (err: any) {
      setActionMsg({ type: 'error', text: err?.response?.data?.message || 'Failed to approve redacted copy.' });
    } finally {
      setSavingRedactions(false);
    }
  };

  const handleDownload = async () => {
    if (!data) return;
    setDownloading(true);
    try {
      const useRedactedParam = (!data.can_view_original || (variant === 'redacted' && data.has_redacted_copy)) ? 'redacted' : 'original';
      await downloadAuthenticatedDocument({
        docId: data.id,
        title: data.original_filename || data.title,
        filePath: data.file_path,
        variant: useRedactedParam
      });
    } catch (err: any) {
      setActionMsg({ type: 'error', text: err?.message || 'Failed to download document.' });
    } finally {
      setDownloading(false);
    }
  };

  const pageBoxes = boxes.filter((b) => (b.page || 1) === pageNum);
  const uncertainCount = boxes.filter((b) => b.uncertain).length;
  const showOverlayBoxes =
    (data?.preview.kind === 'pdf' || data?.preview.kind === 'image') &&
    ((variant === 'original' && editingRedactions) || (variant === 'redacted' && !data?.has_redacted_copy && boxes.length > 0));

  return (
    <div
      ref={modalRootRef}
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-2 sm:p-4"
      role="dialog"
      aria-modal="true"
    >
      <div className="bg-white rounded-xl sm:rounded-2xl shadow-2xl w-full max-w-6xl h-[92vh] flex flex-col overflow-hidden border border-gray-200">
        {/* Top Header */}
        <div className="px-4 py-3 border-b border-gray-200 bg-gray-50 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <FileText size={18} className="text-brand-primary flex-shrink-0" />
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-gray-800 truncate">
                {data?.title || initialTitle || 'Document Preview'}
              </h3>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-gray-500">
                <span>{data?.original_filename}</span>
                {data?.redaction_status === 'approved' && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-bold">
                    <ShieldCheck size={11} /> Public Redacted Copy Approved
                  </span>
                )}
                {data?.redaction_status === 'pending_review' && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-bold">
                    <ShieldAlert size={11} /> {boxes.length} Sensitive Item(s) — Review Required
                  </span>
                )}
                {uncertainCount > 0 && data?.can_edit_redaction && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-orange-100 text-orange-800 font-bold">
                    <AlertTriangle size={11} /> {uncertainCount} Uncertain
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {data?.can_view_original && (
              <div className="inline-flex rounded-lg border border-gray-300 bg-white p-0.5 text-xs font-bold">
                <button
                  type="button"
                  onClick={() => setVariant('original')}
                  className={`px-2.5 py-1 rounded-md transition-colors ${
                    variant === 'original' ? 'bg-brand-primary text-white' : 'text-gray-600 hover:bg-gray-100'
                  }`}
                >
                  Original
                </button>
                <button
                  type="button"
                  onClick={() => setVariant('redacted')}
                  className={`px-2.5 py-1 rounded-md transition-colors ${
                    variant === 'redacted' ? 'bg-emerald-700 text-white' : 'text-gray-600 hover:bg-gray-100'
                  }`}
                >
                  Redacted Public
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={handleDownload}
              disabled={downloading || !!error}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/90 disabled:opacity-50"
            >
              <Download size={14} />
              <span className="hidden sm:inline">{downloading ? 'Downloading...' : 'Download'}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-gray-500 hover:bg-gray-200 rounded-lg"
              aria-label="Close Preview"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Viewer Controls Toolbar */}
        <div className="px-4 py-2 border-b border-gray-200 bg-white flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            {data?.preview.kind === 'pdf' && (
              <>
                <button
                  type="button"
                  onClick={() => setPageNum((p) => Math.max(1, p - 1))}
                  disabled={pageNum <= 1}
                  className="p-1.5 border border-gray-300 rounded hover:bg-gray-100 disabled:opacity-40"
                  title="Previous Page"
                >
                  <ChevronLeft size={14} />
                </button>
                <span className="px-2 font-bold text-gray-700">
                  Page {pageNum} / {numPages}
                </span>
                <button
                  type="button"
                  onClick={() => setPageNum((p) => Math.min(numPages, p + 1))}
                  disabled={pageNum >= numPages}
                  className="p-1.5 border border-gray-300 rounded hover:bg-gray-100 disabled:opacity-40"
                  title="Next Page"
                >
                  <ChevronRight size={14} />
                </button>
                <span className="mx-1 text-gray-300">|</span>
              </>
            )}

            <button
              type="button"
              onClick={() => { setFitMode('custom'); setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2)))); }}
              className="p-1.5 border border-gray-300 rounded hover:bg-gray-100"
              title="Zoom Out"
            >
              <ZoomOut size={14} />
            </button>
            <span className="px-1.5 font-semibold text-gray-700">
              {fitMode === 'width' ? 'Fit Width' : fitMode === 'screen' ? 'Fit Screen' : `${Math.round(zoom * 100)}%`}
            </span>
            <button
              type="button"
              onClick={() => { setFitMode('custom'); setZoom((z) => Math.min(2.5, Number((z + 0.15).toFixed(2)))); }}
              className="p-1.5 border border-gray-300 rounded hover:bg-gray-100"
              title="Zoom In"
            >
              <ZoomIn size={14} />
            </button>
            <button
              type="button"
              onClick={() => setFitMode('width')}
              className={`px-2 py-1 border rounded font-semibold ${fitMode === 'width' ? 'bg-gray-200 border-gray-400' : 'border-gray-300 hover:bg-gray-100'}`}
            >
              Fit Width
            </button>
            <button
              type="button"
              onClick={() => setFitMode('screen')}
              className={`px-2 py-1 border rounded font-semibold ${fitMode === 'screen' ? 'bg-gray-200 border-gray-400' : 'border-gray-300 hover:bg-gray-100'}`}
            >
              Fit Screen
            </button>
            <button
              type="button"
              onClick={() => setRotation((r) => (r + 90) % 360)}
              className="p-1.5 border border-gray-300 rounded hover:bg-gray-100"
              title="Rotate 90°"
            >
              <RotateCw size={14} />
            </button>
            <button
              type="button"
              onClick={toggleFullscreen}
              className="p-1.5 border border-gray-300 rounded hover:bg-gray-100"
              title="Toggle Fullscreen"
            >
              {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          </div>

          {data?.can_edit_redaction && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  if (variant !== 'original') setVariant('original');
                  setEditingRedactions((e) => !e);
                }}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded font-bold border ${
                  editingRedactions ? 'bg-amber-600 text-white border-amber-700' : 'border-amber-300 text-amber-800 bg-amber-50 hover:bg-amber-100'
                }`}
              >
                <Eye size={13} />
                <span>{editingRedactions ? 'Exit Redaction Editor' : 'Edit Redactions'}</span>
              </button>
              <button
                type="button"
                onClick={handleRescan}
                disabled={savingRedactions}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded font-bold border border-gray-300 bg-white hover:bg-gray-100 text-gray-700"
              >
                <ScanSearch size={13} />
                <span>Re-scan</span>
              </button>
              <button
                type="button"
                onClick={handleAddBox}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded font-bold border border-gray-300 bg-white hover:bg-gray-100 text-gray-700"
              >
                <Plus size={13} />
                <span>Add Box</span>
              </button>
              <button
                type="button"
                onClick={handleSaveBoxes}
                disabled={savingRedactions}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded font-bold border border-blue-300 bg-blue-50 text-blue-800 hover:bg-blue-100"
              >
                <Save size={13} />
                <span>Save</span>
              </button>
              <button
                type="button"
                onClick={handleApproveRedaction}
                disabled={savingRedactions}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded font-bold bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-50"
              >
                <ShieldCheck size={13} />
                <span>Approve Public Copy</span>
              </button>
            </div>
          )}
        </div>

        {actionMsg && (
          <div className={`px-4 py-2 text-xs font-semibold border-b ${
            actionMsg.type === 'success' ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-red-50 text-red-700 border-red-200'
          }`}>
            {actionMsg.text}
          </div>
        )}

        {/* Main Content + Optional Redaction Inspector */}
        <div className="flex-1 flex flex-col lg:flex-row overflow-hidden bg-gray-100">
          <div ref={containerRef} className="flex-1 overflow-auto p-4 flex justify-center items-start">
            {loading ? (
              <div className="flex flex-col items-center justify-center py-20 text-gray-500 gap-3">
                <RefreshCw size={28} className="animate-spin text-brand-primary" />
                <p className="text-sm font-semibold">Loading document preview...</p>
              </div>
            ) : error ? (
              <div className="max-w-md bg-white border border-red-200 rounded-xl p-6 text-center my-12 shadow-sm">
                <AlertTriangle size={32} className="text-red-500 mx-auto mb-2" />
                <h4 className="font-bold text-gray-800 mb-1">Preview Unavailable</h4>
                <p className="text-xs text-gray-600 mb-4">{error}</p>
              </div>
            ) : data?.preview.kind === 'pdf' ? (
              <div className="relative inline-block shadow-lg bg-white">
                <canvas ref={canvasRef} className="block" />
                {showOverlayBoxes && canvasDims.width > 0 && (
                  <div className="absolute inset-0">
                    {pageBoxes.map((box) => {
                      const isSel = selectedBoxId === box.id;
                      const isSolid = variant === 'redacted';
                      return (
                        <div
                          key={box.id}
                          onPointerDown={(e) => {
                            if (!editingRedactions) return;
                            e.stopPropagation();
                            setSelectedBoxId(box.id);
                            dragStateRef.current = {
                              type: 'move',
                              boxId: box.id,
                              startX: e.clientX,
                              startY: e.clientY,
                              origBox: box
                            };
                          }}
                          style={{
                            left: `${box.x * 100}%`,
                            top: `${box.y * 100}%`,
                            width: `${box.width * 100}%`,
                            height: `${box.height * 100}%`
                          }}
                          className={`absolute ${
                            isSolid
                              ? 'bg-black'
                              : box.uncertain
                                ? 'bg-amber-400/35 border-2 border-amber-600'
                                : 'bg-red-500/30 border-2 border-red-600'
                          } ${isSel ? 'ring-2 ring-blue-500' : ''} ${editingRedactions ? 'cursor-move' : ''}`}
                          title={`${box.label}${box.uncertain ? ' (Needs Manual Review)' : ''}`}
                        >
                          {editingRedactions && (
                            <div
                              onPointerDown={(e) => {
                                e.stopPropagation();
                                setSelectedBoxId(box.id);
                                dragStateRef.current = {
                                  type: 'resize',
                                  boxId: box.id,
                                  startX: e.clientX,
                                  startY: e.clientY,
                                  origBox: box
                                };
                              }}
                              className="absolute -right-1.5 -bottom-1.5 w-3 h-3 bg-blue-600 border border-white rounded-sm cursor-nwse-resize"
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : data?.preview.kind === 'image' && imageUrl ? (
              <div className="relative inline-block shadow-lg bg-white p-2 rounded">
                <img
                  src={imageUrl}
                  alt={data.title}
                  style={{
                    transform: `scale(${fitMode === 'custom' ? zoom : 1}) rotate(${rotation}deg)`,
                    maxWidth: fitMode === 'width' || fitMode === 'screen' ? '100%' : 'none',
                    maxHeight: fitMode === 'screen' ? '72vh' : 'none'
                  }}
                  className="block origin-center transition-transform"
                />
              </div>
            ) : data?.preview.kind === 'html' ? (
              <div
                className="w-full max-w-4xl bg-white p-6 sm:p-8 rounded-xl shadow border border-gray-200 prose prose-sm max-w-none overflow-x-auto"
                style={{ fontSize: `${Math.round(zoom * 14)}px` }}
                dangerouslySetInnerHTML={{ __html: data.preview.html || '' }}
              />
            ) : data?.preview.kind === 'spreadsheet' ? (
              <div className="w-full max-w-5xl bg-white rounded-xl shadow border border-gray-200 overflow-hidden">
                {(data.preview.sheets?.length || 0) > 1 && (
                  <div className="flex gap-1 p-2 bg-gray-50 border-b border-gray-200 overflow-x-auto">
                    {data.preview.sheets?.map((s, idx) => (
                      <button
                        key={s.name}
                        type="button"
                        onClick={() => setActiveSheetIdx(idx)}
                        className={`px-3 py-1 rounded text-xs font-bold whitespace-nowrap ${
                          activeSheetIdx === idx ? 'bg-brand-primary text-white' : 'bg-white border border-gray-200 text-gray-700'
                        }`}
                      >
                        {s.name}
                      </button>
                    ))}
                  </div>
                )}
                <div className="overflow-auto max-h-[68vh]">
                  <table className="min-w-full divide-y divide-gray-200 text-xs">
                    <tbody className="divide-y divide-gray-100">
                      {(data.preview.sheets?.[activeSheetIdx]?.rows || []).map((row, rIdx) => (
                        <tr key={rIdx} className={rIdx === 0 ? 'bg-gray-50 font-bold' : 'hover:bg-gray-50'}>
                          {row.map((cell, cIdx) => (
                            <td key={cIdx} className="px-3 py-1.5 border-r border-gray-100 whitespace-nowrap">
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : data?.preview.kind === 'slides' ? (
              <div className="w-full max-w-4xl space-y-4">
                {(data.preview.slides || []).map((slide) => (
                  <div key={slide.slideNumber} className="bg-white rounded-xl border border-gray-200 p-6 shadow-sm">
                    <p className="text-[11px] font-bold uppercase text-brand-primary mb-2">
                      Slide {slide.slideNumber}
                    </p>
                    <h4 className="text-base font-bold text-gray-800 mb-3">{slide.title}</h4>
                    <ul className="space-y-1.5 text-sm text-gray-700 list-disc pl-5">
                      {slide.lines.slice(1).map((line, i) => (
                        <li key={i}>{line}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            ) : data?.preview.kind === 'text' ? (
              <pre
                className="w-full max-w-4xl bg-white p-6 rounded-xl shadow border border-gray-200 whitespace-pre-wrap font-mono text-gray-800 overflow-x-auto"
                style={{ fontSize: `${Math.round(zoom * 13)}px` }}
              >
                {data.preview.text}
              </pre>
            ) : (
              <div className="max-w-md bg-white border border-gray-200 rounded-xl p-6 text-center my-12 shadow-sm">
                <FileText size={32} className="text-gray-400 mx-auto mb-2" />
                <h4 className="font-bold text-gray-800 mb-1">Preview Not Supported</h4>
                <p className="text-xs text-gray-600 mb-4">
                  {data?.preview.message || 'Please download this file to open it locally.'}
                </p>
                <button
                  type="button"
                  onClick={handleDownload}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg"
                >
                  <Download size={14} />
                  <span>Download File</span>
                </button>
              </div>
            )}
          </div>

          {/* Redaction Inspector Sidebar (when editing or boxes exist for officials) */}
          {data?.can_edit_redaction && (editingRedactions || boxes.length > 0) && (
            <div className="w-full lg:w-72 border-t lg:border-t-0 lg:border-l border-gray-200 bg-white overflow-y-auto p-3 space-y-2.5 max-h-56 lg:max-h-none">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold uppercase tracking-wider text-gray-700">
                  Detected / Proposed ({boxes.length})
                </h4>
              </div>
              {boxes.length === 0 ? (
                <p className="text-xs text-gray-400 italic">No sensitive fields detected. Click "Add Box" to redact manually.</p>
              ) : (
                <div className="space-y-2">
                  {boxes.map((box) => (
                    <div
                      key={box.id}
                      onClick={() => { setPageNum(box.page || 1); setSelectedBoxId(box.id); }}
                      className={`p-2 rounded-lg border text-xs cursor-pointer ${
                        selectedBoxId === box.id ? 'border-blue-500 bg-blue-50/50' : 'border-gray-200 hover:bg-gray-50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-bold text-gray-800 truncate">{box.label}</span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setBoxes((prev) => prev.filter((b) => b.id !== box.id));
                          }}
                          className="p-1 text-red-500 hover:bg-red-50 rounded"
                          title="Remove box"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                      <div className="flex items-center justify-between mt-1 text-[10px] text-gray-500">
                        <span>Page {box.page} • {box.uncertain ? 'Manual Review' : 'Auto'}</span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setBoxes((prev) =>
                              prev.map((b) => b.id === box.id ? { ...b, mode: b.mode === 'partial' ? 'full' : 'partial' } : b)
                            );
                          }}
                          className="px-1.5 py-0.5 rounded bg-gray-100 hover:bg-gray-200 font-bold text-gray-700"
                        >
                          {box.mode === 'partial' ? 'Partial' : 'Full'}
                        </button>
                      </div>
                      {box.textMatch && (
                        <p className="text-[10px] text-gray-400 truncate mt-0.5">Match: {box.textMatch}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default DocumentPreviewModal;
