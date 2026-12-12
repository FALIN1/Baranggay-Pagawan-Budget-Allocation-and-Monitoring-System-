import api from '../api';

export type ProcessStatus = 'pending' | 'processing' | 'redacting' | 'verifying' | 'completed' | 'failed';
export const PROCESSING_STATUSES: ProcessStatus[] = ['pending', 'processing', 'redacting', 'verifying'];

export interface DocumentStatusResponse {
  id: number;
  title: string;
  process_status: ProcessStatus | string;
  process_error?: string | null;
  redaction_status?: string;
  ready: boolean;
  has_redacted_copy: boolean;
}

export function isProcessingStatus(s?: string | null): boolean {
  return PROCESSING_STATUSES.includes((s || '').toLowerCase() as ProcessStatus);
}

export async function fetchDocumentStatus(id: number): Promise<DocumentStatusResponse> {
  const res = await api.get<DocumentStatusResponse>(`/documents/${id}/status`);
  return res.data;
}

export async function triggerDocumentProcessing(id: number): Promise<DocumentStatusResponse> {
  const res = await api.post(`/documents/${id}/process`, {});
  return res.data;
}

export async function retryDocumentProcessing(id: number): Promise<void> {
  await api.post(`/documents/${id}/retry-processing`, {});
}

export interface SaveRedactionsResult {
  redaction_version: number;
  redaction_boxes: unknown[];
  redaction_status: string;
}

/** Saves user-placed manual boxes; backend burns them permanently + verifies. */
export async function saveManualRedactions(
  id: number,
  boxes: { page: number; x: number; y: number; width: number; height: number }[]
): Promise<SaveRedactionsResult> {
  const res = await api.put<SaveRedactionsResult>(`/documents/${id}/redactions`, { boxes }, { timeout: 120000 });
  return res.data;
}

/** Fetches the staff-only editor rendition (original-quality source). */
export async function fetchEditorSource(id: number): Promise<ArrayBuffer> {
  const res = await api.get(`/documents/${id}/editor-source`, {
    responseType: 'arraybuffer',
    timeout: 120000,
  });
  return res.data;
}

/**
 * Polls a document's processing status until Ready/Failed or timeout.
 * Stops on unmount abort, on terminal status, and backs off on network errors.
 */
export function pollDocumentStatus(
  id: number,
  {
    intervalMs = 3000,
    maxWaitMs = 5 * 60 * 1000,
    onUpdate,
    signal,
  }: {
    intervalMs?: number;
    maxWaitMs?: number;
    onUpdate?: (s: DocumentStatusResponse) => void;
    signal?: AbortSignal;
  } = {}
): Promise<DocumentStatusResponse> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let stopped = false;
    const finish = (fn: (v: any) => void, v: any) => {
      if (stopped) return;
      stopped = true;
      window.clearTimeout(timer);
      fn(v);
    };
    let timer: number;
    const tick = async () => {
      if (stopped || signal?.aborted) return finish(reject, new DOMException('Aborted', 'AbortError'));
      try {
        const status = await fetchDocumentStatus(id);
        onUpdate?.(status);
        const ps = (status.process_status || '').toLowerCase();
        if (ps === 'completed' || ps === 'failed') return finish(resolve, status);
        if (Date.now() - started > maxWaitMs) return finish(resolve, status);
      } catch (e) {
        if (Date.now() - started > maxWaitMs) return finish(reject, e);
      }
      if (!stopped) timer = window.setTimeout(tick, intervalMs);
    };
    timer = window.setTimeout(tick, 0);
    signal?.addEventListener('abort', () => finish(reject, new DOMException('Aborted', 'AbortError')), { once: true });
  });
}
