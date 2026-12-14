import api from '../api';

function extractFilenameFromHeader(headerValue: string | undefined, fallbackName: string): string {
  if (!headerValue) return fallbackName;

  // Prefer RFC 5987 filename*=UTF-8''...
  const utf8Match = headerValue.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (utf8Match && utf8Match[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      // fall through to ASCII filename
    }
  }

  const asciiMatch = headerValue.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i);
  const raw = (asciiMatch?.[1] || asciiMatch?.[2] || '').trim();
  return raw || fallbackName;
}

function buildFallbackFilename(title: string, filePath: string): string {
  const cleanTitle = (title || 'document').replace(/[/\\?%*:|"<>]/g, '_').trim() || 'document';
  const extMatch = (filePath || '').match(/(\.[a-zA-Z0-9]+)(?:\?|$)/);
  const ext = extMatch ? extMatch[1] : '';
  if (ext && !cleanTitle.toLowerCase().endsWith(ext.toLowerCase())) {
    return `${cleanTitle}${ext}`;
  }
  return cleanTitle;
}

export interface DownloadOptions {
  docId: number;
  title?: string;
  filePath?: string;
  variant?: 'original' | 'redacted';
  resourceBase?: string;
  onProgress?: (percent: number | null) => void;
}

/**
 * Downloads a private or public document through the authenticated backend endpoint,
 * preserving MIME type, UTF-8/Filipino filenames, and cross-browser/mobile compatibility.
 */
export async function downloadAuthenticatedDocument({
  docId,
  title = 'document',
  filePath = '',
  variant,
  resourceBase = '/documents',
  onProgress,
}: DownloadOptions): Promise<string> {
  let response;
  try {
    const query = variant ? `?variant=${variant}` : '';
    response = await api.get(`${resourceBase}/${docId}/download${query}`, {
      responseType: 'blob',
      timeout: 60000,
      onDownloadProgress: (evt) => {
        if (!onProgress) return;
        if (evt.total && evt.total > 0) {
          onProgress(Math.min(100, Math.round((evt.loaded / evt.total) * 100)));
        } else {
          onProgress(null);
        }
      },
    });
  } catch (err: any) {
    // Parse JSON error message out of Blob response when backend returns 401/403/404/500
    if (err?.response?.data instanceof Blob) {
      try {
        const text = await err.response.data.text();
        const parsed = JSON.parse(text);
        if (parsed?.message) {
          throw new Error(parsed.message);
        }
      } catch (parseErr: any) {
        if (parseErr?.message && !parseErr.message.includes('JSON')) {
          throw parseErr;
        }
      }
    }
    throw err;
  }

  const mimeType = response.headers?.['content-type'] || response.data?.type || 'application/octet-stream';
  const fallbackName = buildFallbackFilename(title, filePath);
  const filename = extractFilenameFromHeader(response.headers?.['content-disposition'], fallbackName);

  const blob = new Blob([response.data], { type: mimeType });

  // Legacy Edge / IE support
  const nav = window.navigator as any;
  if (typeof nav.msSaveOrOpenBlob === 'function') {
    nav.msSaveOrOpenBlob(blob, filename);
    return filename;
  }

  const blobUrl = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = filename;
  link.rel = 'noopener noreferrer';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();

  // Delay cleanup so Safari, Firefox, and mobile browsers finish initiating the download
  window.setTimeout(() => {
    try {
      if (link.parentNode) link.parentNode.removeChild(link);
      window.URL.revokeObjectURL(blobUrl);
    } catch {
      // ignore cleanup errors
    }
  }, 2000);

  return filename;
}
