import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import {
  Plus, Undo2, Redo2, Trash2, ChevronLeft, ChevronRight,
  ZoomIn, ZoomOut, Save, X, Eraser, MousePointer2, Square,
} from 'lucide-react';
import { fetchEditorSource, saveManualRedactions } from '../utils/documentProcessing';

export interface ManualBox {
  id: string;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface RedactionEditorProps {
  docId: number;
  kind: 'pdf' | 'image';
  initialBoxes: ManualBox[];
  onSaved: (version: number) => void;
  onCancel: () => void;
}

const HISTORY_LIMIT = 60;
const MIN_SIZE = 0.004;

function clamp01(v: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, v));
}

function normalizeBox(b: ManualBox): ManualBox {
  const x = clamp01(b.x);
  const y = clamp01(b.y);
  return {
    ...b,
    x,
    y,
    width: clamp01(b.width, MIN_SIZE, Math.max(MIN_SIZE, 1 - x)),
    height: clamp01(b.height, MIN_SIZE, Math.max(MIN_SIZE, 1 - y)),
  };
}

type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';
const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

export const RedactionEditor: React.FC<RedactionEditorProps> = ({
  docId, kind, initialBoxes, onSaved, onCancel,
}) => {
  const [boxes, setBoxes] = useState<ManualBox[]>(() => initialBoxes.map(normalizeBox));
  const [past, setPast] = useState<ManualBox[][]>([]);
  const [future, setFuture] = useState<ManualBox[][]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [drawMode, setDrawMode] = useState(false);
  const [pageNum, setPageNum] = useState(1);
  const [numPages, setNumPages] = useState(1);
  const [zoomPct, setZoomPct] = useState(100);
  const [fitWidth, setFitWidth] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pdfProxy, setPdfProxy] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageNatural, setImageNatural] = useState<{ w: number; h: number } | null>(null);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    mode: 'draw' | 'move' | 'resize';
    id?: string;
    handle?: Handle;
    startX: number;
    startY: number;
    orig?: ManualBox;
    moved: boolean;
  } | null>(null);

  const historyCommit = useCallback((prev: ManualBox[]) => {
    setPast((p) => [...p.slice(-(HISTORY_LIMIT - 1)), prev]);
    setFuture([]);
  }, []);

  // ---------- Load editor source ----------
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setLoading(true);
        setLoadError(null);
        const buf = await fetchEditorSource(docId);
        if (cancelled) return;
        if (kind === 'pdf') {
          const task = pdfjsLib.getDocument({ data: new Uint8Array(buf) });
          const proxy = await task.promise;
          if (cancelled) return;
          setPdfProxy(proxy);
          setNumPages(proxy.numPages || 1);
        } else {
          const url = URL.createObjectURL(new Blob([buf], { type: 'image/png' }));
          setImageUrl(url);
        }
      } catch (e: any) {
        if (!cancelled) setLoadError(e?.response?.data?.message || e?.message || 'Could not load the document for editing.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      setImageUrl((prev) => { if (prev) URL.revokeObjectURL(prev); return null; });
    };
  }, [docId, kind]);

  useEffect(() => () => {
    // pdfjs v6: destroy lives on the loading task; proxies are GC'd with the component.
  }, [pdfProxy]);

  // ---------- PDF page rendering ----------
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!pdfProxy || !canvasRef.current || !scrollRef.current) return;
      try {
        const page = await pdfProxy.getPage(pageNum);
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        const availW = Math.max(280, scrollRef.current.clientWidth - 32);
        const viewport = page.getViewport({ scale: fitWidth ? availW / base.width : zoomPct / 100 });
        const canvas = canvasRef.current;
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
        if (!cancelled) setStageSize({ w: canvas.width, h: canvas.height });
      } catch (e) {
        if (!cancelled) console.error('Editor render error:', e);
      }
    })();
    return () => { cancelled = true; };
  }, [pdfProxy, pageNum, zoomPct, fitWidth]);

  const imageStageSize = (() => {
    if (kind !== 'image' || !imageNatural) return { w: 0, h: 0 };
    if (fitWidth && scrollRef.current) {
      const availW = Math.max(280, scrollRef.current.clientWidth - 32);
      const s = availW / imageNatural.w;
      return { w: Math.floor(imageNatural.w * s), h: Math.floor(imageNatural.h * s) };
    }
    const s = zoomPct / 100;
    return { w: Math.floor(imageNatural.w * s), h: Math.floor(imageNatural.h * s) };
  })();

  const effectiveStage = kind === 'pdf' ? stageSize : imageStageSize;
  const pageBoxes = boxes.filter((b) => b.page === pageNum);

  // ---------- Geometry ----------
  const toFraction = useCallback((clientX: number, clientY: number) => {
    const el = stageRef.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    return {
      x: clamp01((clientX - r.left) / Math.max(1, r.width)),
      y: clamp01((clientY - r.top) / Math.max(1, r.height)),
    };
  }, []);

  const undo = useCallback(() => {
    if (!past.length) return;
    const prev = past[past.length - 1];
    setFuture((f) => [boxes, ...f]);
    setPast((p) => p.slice(0, -1));
    setBoxes(prev.map(normalizeBox));
  }, [past, boxes]);

  const redo = useCallback(() => {
    if (!future.length) return;
    const [next, ...rest] = future;
    setPast((p) => [...p, boxes]);
    setFuture(rest);
    setBoxes(next.map(normalizeBox));
  }, [future, boxes]);

  const deleteSelected = useCallback(() => {
    if (!selectedId) return;
    historyCommit(boxes);
    setBoxes(boxes.filter((b) => b.id !== selectedId));
    setSelectedId(null);
  }, [selectedId, boxes, historyCommit]);

  const clearPage = useCallback(() => {
    const remaining = boxes.filter((b) => b.page !== pageNum);
    if (remaining.length === boxes.length) return;
    historyCommit(boxes);
    setBoxes(remaining);
    setSelectedId(null);
  }, [boxes, pageNum, historyCommit]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) {
        const tag = (e.target as HTMLElement)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        e.preventDefault();
        deleteSelected();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedId, deleteSelected, undo, redo]);


  // ---------- Pointer interactions ----------
  const onStagePointerDown = (e: React.PointerEvent) => {
    if (loading || loadError) return;
    (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
    const f = toFraction(e.clientX, e.clientY);
    if (drawMode) {
      const id = `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const box: ManualBox = { id, page: pageNum, x: f.x, y: f.y, width: MIN_SIZE, height: MIN_SIZE };
      dragRef.current = { mode: 'draw', id, startX: f.x, startY: f.y, orig: box, moved: false };
      setBoxes((prev) => [...prev, box]);
      setSelectedId(id);
    } else {
      setSelectedId(null);
    }
  };

  const onStagePointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    const f = toFraction(e.clientX, e.clientY);
    const dx = f.x - drag.startX;
    const dy = f.y - drag.startY;
    if (Math.abs(dx) > 0.002 || Math.abs(dy) > 0.002) drag.moved = true;

    if (drag.mode === 'draw' && drag.id) {
      setBoxes((prev) => prev.map((b) => b.id === drag.id ? normalizeBox({
        ...b,
        x: Math.min(drag.startX, f.x),
        y: Math.min(drag.startY, f.y),
        width: Math.abs(f.x - drag.startX),
        height: Math.abs(f.y - drag.startY),
      }) : b));
    } else if (drag.mode === 'move' && drag.id && drag.orig) {
      const o = drag.orig;
      const nx = clamp01(o.x + dx, 0, Math.max(0, 1 - o.width));
      const ny = clamp01(o.y + dy, 0, Math.max(0, 1 - o.height));
      setBoxes((prev) => prev.map((b) => b.id === drag.id ? { ...b, x: nx, y: ny } : b));
    } else if (drag.mode === 'resize' && drag.id && drag.orig && drag.handle) {
      const o = drag.orig;
      let { x, y, width, height } = o;
      const h = drag.handle;
      if (h.includes('e')) width = clamp01(o.width + dx, MIN_SIZE, Math.max(MIN_SIZE, 1 - o.x));
      if (h.includes('s')) height = clamp01(o.height + dy, MIN_SIZE, Math.max(MIN_SIZE, 1 - o.y));
      if (h.includes('w')) {
        const nx = clamp01(o.x + dx, 0, Math.max(0, o.x + o.width - MIN_SIZE));
        width = o.x + o.width - nx;
        x = nx;
      }
      if (h.includes('n')) {
        const ny = clamp01(o.y + dy, 0, Math.max(0, o.y + o.height - MIN_SIZE));
        height = o.y + o.height - ny;
        y = ny;
      }
      setBoxes((prev) => prev.map((b) => b.id === drag.id ? normalizeBox({ ...b, x, y, width, height }) : b));
    }
  };

  const onStagePointerUp = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    if (drag.mode === 'draw' && !drag.moved && drag.id) {
      setBoxes((prev) => prev.filter((b) => b.id !== drag.id));
      setSelectedId(null);
      return;
    }
    if (drag.moved) historyCommit(boxes);
    if (drag.mode === 'draw') setDrawMode(false);
  };

  const onBoxPointerDown = (e: React.PointerEvent, box: ManualBox) => {
    if (drawMode) return;
    e.stopPropagation();
    setSelectedId(box.id);
    const f = toFraction(e.clientX, e.clientY);
    dragRef.current = { mode: 'move', id: box.id, startX: f.x, startY: f.y, orig: box, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onHandlePointerDown = (e: React.PointerEvent, box: ManualBox, handle: Handle) => {
    e.stopPropagation();
    e.preventDefault();
    setSelectedId(box.id);
    const f = toFraction(e.clientX, e.clientY);
    dragRef.current = { mode: 'resize', id: box.id, handle, startX: f.x, startY: f.y, orig: box, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  // ---------- Save ----------
  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const payload = boxes.map((b) => ({
        page: b.page,
        x: Number(b.x.toFixed(6)),
        y: Number(b.y.toFixed(6)),
        width: Number(b.width.toFixed(6)),
        height: Number(b.height.toFixed(6)),
      }));
      const result = await saveManualRedactions(docId, payload);
      onSaved(result.redaction_version || 0);
    } catch (e: any) {
      setError(e?.response?.data?.message || e?.message || 'Failed to save redactions. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  const handlePos = (handle: Handle) => {
    const stageW = Math.max(1, effectiveStage.w);
    const stageH = Math.max(1, effectiveStage.h);
    const s = 12;
    const hw = s / 2;
    let left = stageW / 2 - hw;
    let top = stageH / 2 - hw;
    if (handle.includes('w')) left = -hw;
    if (handle.includes('e')) left = stageW - hw;
    if (handle.includes('n')) top = -hw;
    if (handle.includes('s')) top = stageH - hw;
    return { left: left - 1, top: top - 1 };
  };

  const toolbarBtn = "inline-flex items-center gap-1.5 px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-100 disabled:opacity-40 min-h-[36px]";


  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Editor toolbar */}
      <div className="px-3 py-2 border-b border-gray-200 bg-amber-50 flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-bold text-amber-800 mr-1">Edit Redaction</span>
        <button type="button" className={`${toolbarBtn} ${drawMode ? 'bg-gray-900 text-white border-gray-900 hover:bg-gray-800' : ''}`} onClick={() => setDrawMode((d) => !d)} title="Click then drag on the document to draw a box">
          <Plus size={14} /> Add Redaction Box
        </button>
        <button type="button" className={toolbarBtn} onClick={undo} disabled={!past.length} title="Undo (Ctrl+Z)"><Undo2 size={14} /> Undo</button>
        <button type="button" className={toolbarBtn} onClick={redo} disabled={!future.length} title="Redo (Ctrl+Shift+Z)"><Redo2 size={14} /> Redo</button>
        <button type="button" className={toolbarBtn} onClick={deleteSelected} disabled={!selectedId} title="Remove the selected box"><Trash2 size={14} /> Remove Selected</button>
        <button type="button" className={toolbarBtn} onClick={clearPage} disabled={!pageBoxes.length} title="Remove all boxes on this page"><Eraser size={14} /> Clear Page</button>
        <span className="mx-1 text-gray-300">|</span>
        <button type="button" className={toolbarBtn} onClick={() => setPageNum((p) => Math.max(1, p - 1))} disabled={pageNum <= 1 || kind !== 'pdf'} title="Previous Page"><ChevronLeft size={14} /> Prev</button>
        <span className="text-xs font-bold text-gray-700 px-1">{kind === 'pdf' ? `Page ${pageNum} / ${numPages}` : 'Page 1 / 1'}</span>
        <button type="button" className={toolbarBtn} onClick={() => setPageNum((p) => Math.min(numPages, p + 1))} disabled={pageNum >= numPages || kind !== 'pdf'} title="Next Page"><ChevronRight size={14} /> Next</button>
        <span className="mx-1 text-gray-300">|</span>
        <button type="button" className={toolbarBtn} onClick={() => { setFitWidth(false); setZoomPct((z) => Math.max(25, z - 15)); }} title="Zoom Out"><ZoomOut size={14} /></button>
        <button type="button" className={`${toolbarBtn} ${fitWidth ? 'bg-gray-200 border-gray-400' : ''}`} onClick={() => setFitWidth(true)} title="Fit to width">Fit</button>
        <span className="text-xs font-semibold text-gray-700 px-1 w-12 text-center">{fitWidth ? 'Fit' : `${zoomPct}%`}</span>
        <button type="button" className={toolbarBtn} onClick={() => { setFitWidth(false); setZoomPct((z) => Math.min(300, z + 15)); }} title="Zoom In"><ZoomIn size={14} /></button>
        <span className="flex-1" />
        <button type="button" className={toolbarBtn} onClick={onCancel} disabled={saving} title="Discard changes"><X size={14} /> Cancel</button>
        <button type="button" className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 disabled:opacity-50 min-h-[36px]" onClick={handleSave} disabled={saving || loading || !!loadError} title="Burn boxes permanently into the document">
          <Save size={14} /> {saving ? 'Saving…' : 'Save Redactions'}
        </button>
      </div>

      <div className="px-3 py-1.5 bg-white border-b border-gray-100 text-[11px] text-gray-500 flex flex-wrap items-center gap-x-3 gap-y-1">
        {drawMode ? (
          <span className="inline-flex items-center gap-1 text-gray-800 font-semibold"><Square size={12} className="text-gray-900" /> Drag on the document to draw a rectangle, then drag its edges/corners to adjust.</span>
        ) : (
          <span className="inline-flex items-center gap-1"><MousePointer2 size={12} /> Drag a box to move it, drag handles to resize. Existing boxes stay editable until you save.</span>
        )}
        <span className="font-semibold text-gray-700">{boxes.length} box(es) total · {pageBoxes.length} on this page</span>
        {error && <span className="text-red-600 font-semibold">{error}</span>}
      </div>


      {/* Stage */}
      <div ref={scrollRef} className="flex-1 overflow-auto bg-gray-200/70 p-4 min-h-0">
        {loading ? (
          <div className="flex items-center justify-center py-24 text-sm font-semibold text-gray-600">Loading document for editing…</div>
        ) : loadError ? (
          <div className="max-w-md mx-auto mt-16 bg-white border border-red-200 rounded-xl p-6 text-center shadow-sm">
            <p className="font-bold text-gray-800 mb-1">Could not open editor</p>
            <p className="text-xs text-gray-600">{loadError}</p>
          </div>
        ) : (
          <div className="flex justify-center items-start min-h-full">
            <div
              ref={stageRef}
              className="relative bg-white shadow-lg select-none touch-none"
              style={{
                width: effectiveStage.w > 0 ? effectiveStage.w : undefined,
                height: effectiveStage.h > 0 ? effectiveStage.h : undefined,
                cursor: drawMode ? 'crosshair' : 'default',
              }}
              onPointerDown={onStagePointerDown}
              onPointerMove={onStagePointerMove}
              onPointerUp={onStagePointerUp}
              onPointerCancel={onStagePointerUp}
            >
              {kind === 'pdf' ? (
                <canvas ref={canvasRef} className="block" />
              ) : imageUrl ? (
                <img
                  src={imageUrl}
                  alt="Document for redaction editing"
                  className="block"
                  draggable={false}
                  style={{ width: effectiveStage.w || '100%', height: effectiveStage.h || 'auto' }}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    setImageNatural({ w: img.naturalWidth, h: img.naturalHeight });
                  }}
                />
              ) : null}

              {pageBoxes.map((box) => {
                const selected = box.id === selectedId;
                return (
                  <div
                    key={box.id}
                    className={`absolute ${selected ? 'outline outline-2 outline-red-500' : 'outline outline-1 outline-red-300/70'}`}
                    style={{
                      left: `${box.x * 100}%`,
                      top: `${box.y * 100}%`,
                      width: `${box.width * 100}%`,
                      height: `${box.height * 100}%`,
                      backgroundColor: 'rgba(0,0,0,0.82)',
                      cursor: drawMode ? 'crosshair' : 'move',
                      touchAction: 'none',
                    }}
                    onPointerDown={(e) => onBoxPointerDown(e, box)}
                    onPointerMove={onStagePointerMove}
                    onPointerUp={onStagePointerUp}
                    onPointerCancel={onStagePointerUp}
                  >
                    {selected && !drawMode && HANDLES.map((h) => {
                      const pos = handlePos(h);
                      return (
                        <span
                          key={h}
                          className="absolute bg-white border border-red-500 rounded-full shadow"
                          style={{
                            width: 12, height: 12,
                            left: pos.left, top: pos.top,
                            cursor: h === 'n' || h === 's' ? 'ns-resize' : h === 'e' || h === 'w' ? 'ew-resize' : 'nwse-resize',
                            touchAction: 'none',
                          }}
                          onPointerDown={(e) => onHandlePointerDown(e, box, h)}
                          onPointerMove={onStagePointerMove}
                          onPointerUp={onStagePointerUp}
                          onPointerCancel={onStagePointerUp}
                        />
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default RedactionEditor;

