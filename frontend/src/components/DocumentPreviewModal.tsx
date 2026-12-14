import React, { useEffect, useRef, useState, useCallback } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { downloadAuthenticatedDocument } from '../utils/fileDownload';
import { pollDocumentStatus } from '../utils/documentProcessing';
import { X, ZoomIn, ZoomOut, RotateCw, Maximize2, Minimize2, ChevronLeft, ChevronRight, Download, RefreshCw, AlertTriangle, FileText, PenTool } from 'lucide-react';
import RedactionEditor, { ManualBox } from './RedactionEditor';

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
  kind: 'pdf' | 'image' | 'docx' | 'html' | 'spreadsheet' | 'slides' | 'text' | 'unsupported';
  mimeType?: string;
  html?: string;
  sheets?: { name: string; rows: string[][] }[];
  slides?: { slideNumber: number; title: string; lines: string[] }[];
  text?: string;
  message?: string;
  // DOCX faithful-preview derivative (LibreOffice-rendered PDF), when present.
  derivative?: string;
  pdfBase64?: string;
  pdfSha256?: string;
}

function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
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
  redaction_status: 'none' | 'completed' | 'failed' | 'processing' | 'pending_review' | 'approved' | 'not_required';
  redaction_boxes: RedactionBox[];
  has_redacted_copy: boolean;
  can_view_original: boolean;
  can_edit_redaction: boolean;
  redaction_version?: number;
  variant: 'original' | 'redacted';
  preview: PreviewPayload;
  process_status?: string;
  ready?: boolean;
}

interface DocumentPreviewModalProps {
  docId: number | null;
  initialTitle?: string;
  resourceBase?: string;
  onClose: () => void;
  onUpdated?: () => void;
}

export const DocumentPreviewModal: React.FC<DocumentPreviewModalProps> = ({
  docId,
  initialTitle,
  resourceBase = '/documents',
  onClose,
  onUpdated
}) => {
  const [data, setData] = useState<PreviewDataResponse | null>(null);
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
  // Client-side DOCX buffer & container
  const [docxBuffer, setDocxBuffer] = useState<ArrayBuffer | null>(null);
  const docxContainerRef = useRef<HTMLDivElement | null>(null);
  // Spreadsheet active sheet
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [editMode, setEditMode] = useState(false);

  // Keyed by `${docId}:${redaction_version}`: a bare docId key would keep
  // rendering a stale PDF proxy (e.g. a legacy copy with burned automatic
  // rectangles) even after the server rebuilt the document cleanly. The
  // loading task is kept alongside the proxy (pdfjs v6 destroys via task).
  const { user } = useAuth();
  const pdfCacheRef = useRef<Map<string, { proxy: pdfjsLib.PDFDocumentProxy; task?: pdfjsLib.PDFDocumentLoadingTask }>>(new Map());
  const docxCacheRef = useRef<Map<string, ArrayBuffer>>(new Map());
  const imageCacheRef = useRef<Map<string, Blob>>(new Map());
  const inFlightBytesRef = useRef<Map<string, Promise<ArrayBuffer>>>(new Map());
  const abortRef = useRef<AbortController | null>(null);
  const [processingStatus, setProcessingStatus] = useState<string | null>(null);
  const [processError, setProcessError] = useState<string | null>(null);

  useEffect(() => {
    // Isolate cached previews by authenticated user/role
    for (const entry of pdfCacheRef.current.values()) {
      entry?.task?.destroy?.()?.catch(() => {});
    }
    pdfCacheRef.current.clear();
    docxCacheRef.current.clear();
    imageCacheRef.current.clear();
    inFlightBytesRef.current.clear();
  }, [user?.id]);

  const fetchPreviewBytesDeduped = useCallback((targetId: number, cacheKey: string) => {
    const existing = inFlightBytesRef.current.get(cacheKey);
    if (existing) return existing;
    const req = api
      .get(`${resourceBase}/${targetId}/preview`, { responseType: 'arraybuffer' })
      .then((res) => res.data as ArrayBuffer)
      .finally(() => {
        inFlightBytesRef.current.delete(cacheKey);
      });
    inFlightBytesRef.current.set(cacheKey, req);
    return req;
  }, [resourceBase]);

  const loadDocumentPreview = useCallback(async (targetId: number) => {
    setLoading(true);
    setError(null);
    setActionMsg(null);
    setPdfDoc(null);
    setPageNum(1);
    setNumPages(1);
    setActiveSheetIdx(0);
    setProcessingStatus(null);
    setProcessError(null);
    setEditMode(false);
    setDocxBuffer(null);

    setImageUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });

    try {
      const res = await api.get<PreviewDataResponse>(`${resourceBase}/${targetId}/preview-data`);
      const payload = res.data;
      setData(payload);

      if (payload.preview.kind === 'pdf') {
        const cacheKey = `${targetId}:${payload.redaction_version || 0}`;
        // Evict any other cached version of this document so a rebuilt copy
        // (legacy cleanup / new manual save) can never render stale bytes.
        for (const key of [...pdfCacheRef.current.keys()]) {
          if (key.startsWith(`${targetId}:`) && key !== cacheKey) {
            const stale = pdfCacheRef.current.get(key);
            pdfCacheRef.current.delete(key);
            stale?.task?.destroy?.()?.catch(() => {});
          }
        }
        const cachedEntry = pdfCacheRef.current.get(cacheKey);
        if (cachedEntry) {
          setPdfDoc(cachedEntry.proxy);
          setNumPages(cachedEntry.proxy.numPages || 1);
        } else {
          // DOCX previews carry the faithful PDF derivative inline; native
          // PDFs (and derivative-less payloads) fetch /preview as before.
          const pdfData = payload.preview.derivative === 'docx-pdf' && payload.preview.pdfBase64
            ? base64ToUint8Array(payload.preview.pdfBase64)
            : new Uint8Array(await fetchPreviewBytesDeduped(targetId, cacheKey));
          const loadingTask = pdfjsLib.getDocument({ data: pdfData });
          const loadedPdf = await loadingTask.promise;
          if (pdfCacheRef.current.size >= 15) {
            const oldestKey = pdfCacheRef.current.keys().next().value;
            if (oldestKey) {
              const oldest = pdfCacheRef.current.get(oldestKey);
              pdfCacheRef.current.delete(oldestKey);
              oldest?.task?.destroy?.()?.catch(() => {});
            }
          }
          pdfCacheRef.current.set(cacheKey, { proxy: loadedPdf, task: loadingTask });
          setPdfDoc(loadedPdf);
          setNumPages(loadedPdf.numPages || 1);
        }
      } else if (payload.preview.kind === 'image') {
        const cacheKey = `${targetId}:${payload.redaction_version || 0}`;
        let blob = imageCacheRef.current.get(cacheKey);
        if (!blob) {
          const imgBuf = await fetchPreviewBytesDeduped(targetId, cacheKey);
          blob = new Blob([imgBuf], { type: payload.mime_type || 'image/png' });
          if (imageCacheRef.current.size >= 15) {
            const oldestKey = imageCacheRef.current.keys().next().value;
            if (oldestKey) imageCacheRef.current.delete(oldestKey);
          }
          imageCacheRef.current.set(cacheKey, blob);
        }
        const blobUrl = URL.createObjectURL(blob);
        setImageUrl(blobUrl);
      } else if (payload.preview.kind === 'docx') {
        const cacheKey = `${targetId}:${payload.redaction_version || 0}`;
        let buf = docxCacheRef.current.get(cacheKey);
        if (!buf) {
          buf = await fetchPreviewBytesDeduped(targetId, cacheKey);
          if (docxCacheRef.current.size >= 15) {
            const oldestKey = docxCacheRef.current.keys().next().value;
            if (oldestKey) docxCacheRef.current.delete(oldestKey);
          }
          docxCacheRef.current.set(cacheKey, buf);
        }
        setDocxBuffer(buf);
      }
    } catch (err: any) {
      const statusCode = err?.response?.status;
      if (statusCode === 423) {
        // Still processing (or failed): poll status until Ready/Failed, then auto-load.
        setError(null);
        setProcessingStatus('processing');
        abortRef.current?.abort();
        const ctrl = new AbortController();
        abortRef.current = ctrl;
        try {
          const final = await pollDocumentStatus(targetId, {
            signal: ctrl.signal,
            intervalMs: 3000,
            onUpdate: (s) => setProcessingStatus(s.process_status),
          });
          if (ctrl.signal.aborted) return;
          setProcessingStatus(null);
          if (final.process_status === 'failed') {
            setProcessError(final.process_error || 'This document could not be prepared for preview.');
            setError(final.process_error || 'This document could not be prepared for preview.');
          } else if (final.process_status === 'completed') {
            await loadDocumentPreview(targetId);
          }
        } catch {
          if (!ctrl.signal.aborted) setError('Still processing. Please reopen the preview shortly.');
        }
      } else {
        const msg = err?.response?.data?.message || err?.message || 'Unable to load document preview.';
        setError(msg);
      }
    } finally {
      setLoading(false);
    }
  }, [fetchPreviewBytesDeduped]);

  useEffect(() => {
    if (!docId) return;
    loadDocumentPreview(docId);
    return () => {
      abortRef.current?.abort();
      setImageUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
    };
  }, [docId, loadDocumentPreview]);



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

  useEffect(() => {
    let cancelled = false;
    const renderDocx = async () => {
      if (!docxBuffer || !docxContainerRef.current) return;
      try {
        const { renderAsync } = await import('docx-preview');
        if (cancelled || !docxContainerRef.current) return;
        docxContainerRef.current.innerHTML = '';
        await renderAsync(docxBuffer, docxContainerRef.current, undefined, {
          inWrapper: true,
          ignoreWidth: false,
          ignoreHeight: false,
          breakPages: true
        });
      } catch (err) {
        if (!cancelled) {
          console.error('DOCX client render error:', err);
          setError('Unable to render DOCX preview in browser. Please download the file to view it.');
        }
      }
    };
    renderDocx();
    return () => { cancelled = true; };
  }, [docxBuffer]);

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

  const handleRedactionsSaved = async () => {
    // A new verified copy was stored: evict every cached version of this
    // document so preview/download always serve the LATEST version, then reload.
    if (data) {
      for (const key of [...pdfCacheRef.current.keys()]) {
        if (key.startsWith(`${data.id}:`)) {
          const stale = pdfCacheRef.current.get(key);
          pdfCacheRef.current.delete(key);
          stale?.task?.destroy?.()?.catch(() => {});
        }
      }
      for (const key of [...docxCacheRef.current.keys()]) {
        if (key.startsWith(`${data.id}:`)) docxCacheRef.current.delete(key);
      }
      for (const key of [...imageCacheRef.current.keys()]) {
        if (key.startsWith(`${data.id}:`)) imageCacheRef.current.delete(key);
      }
    }
    setImageUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setEditMode(false);
    setActionMsg({ type: 'success', text: 'Redactions saved and burned permanently into the document.' });
    if (data) await loadDocumentPreview(data.id);
    onUpdated?.();
  };

  const handleDownload = async () => {
    if (!data) return;
    setDownloading(true);
    try {
      await downloadAuthenticatedDocument({
        docId: data.id,
        title: data.original_filename || data.title,
        filePath: data.file_path,
        resourceBase
      });
    } catch (err: any) {
      setActionMsg({ type: 'error', text: err?.message || 'Failed to download document.' });
    } finally {
      setDownloading(false);
    }
  };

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
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {data?.can_edit_redaction &&
              (data.preview.kind === 'pdf' || data.preview.kind === 'image') &&
              data.preview.derivative !== 'docx-pdf' &&
              !editMode && (
              <button
                type="button"
                onClick={() => setEditMode(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-amber-500 text-white text-xs font-bold rounded-lg hover:bg-amber-600 disabled:opacity-50"
                title="Place black redaction boxes manually"
              >
                <PenTool size={14} />
                <span className="hidden sm:inline">Edit Redaction</span>
              </button>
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
        </div>

        {actionMsg && (
          <div className={`px-4 py-2 text-xs font-semibold border-b ${
            actionMsg.type === 'success' ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-red-50 text-red-700 border-red-200'
          }`}>
            {actionMsg.text}
          </div>
        )}

        {/* Main Content + Optional Redaction Inspector */}
        {editMode && data && (data.preview.kind === 'pdf' || data.preview.kind === 'image') ? (
          <div className="flex-1 flex flex-col overflow-hidden bg-gray-100 min-h-0">
            <RedactionEditor
              docId={data.id}
              kind={data.preview.kind}
              initialBoxes={(data.redaction_boxes || [])
                // STRICT MANUAL-ONLY (defense in depth): only verifiably
                // user-placed boxes may ever render as editable rectangles.
                .filter((b) => b.category === 'manual')
                .map((b, i): ManualBox => ({
                  id: b.id || `saved-${i}`,
                  page: b.page || 1,
                  x: b.x, y: b.y, width: b.width, height: b.height,
                }))}
              onSaved={handleRedactionsSaved}
              onCancel={() => setEditMode(false)}
            />
          </div>
        ) : (
        <div className="flex-1 flex flex-col lg:flex-row overflow-hidden bg-gray-100">
          <div ref={containerRef} className="flex-1 overflow-auto p-4 flex justify-center items-start">
            {loading ? (
              <div className="flex flex-col items-center justify-center py-20 text-gray-500 gap-3">
                <RefreshCw size={28} className="animate-spin text-brand-primary" />
                <p className="text-sm font-semibold">Loading document preview...</p>
              </div>
            ) : processingStatus !== null ? (
              <div className="flex flex-col items-center justify-center py-20 text-gray-600 gap-3">
                <RefreshCw size={28} className="animate-spin text-brand-primary" />
                <p className="text-sm font-semibold">Preparing document…</p>
                <p className="text-xs text-gray-400">The document preview will appear automatically. No refresh needed.</p>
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
            ) : data?.preview.kind === 'docx' ? (
              <div className="w-full max-w-5xl bg-white rounded-xl shadow border border-gray-200 overflow-auto p-2 sm:p-4">
                <div ref={docxContainerRef} className="docx-preview-host" />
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
        </div>
        )}
      </div>
    </div>
  );
};

export default DocumentPreviewModal;
