/**
 * Formats a number to Philippine Peso (₱) string.
 * Example: 1234567.89 => ₱1,234,567.89
 */
export const formatCurrency = (amount: number | undefined | null): string => {
  if (amount === undefined || amount === null) return '₱0.00';
  return new Intl.NumberFormat('en-PH', {
    style: 'currency',
    currency: 'PHP',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(amount);
};

export const PH_TIMEZONE = 'Asia/Manila';

/**
 * Parses a date or SQLite UTC timestamp string safely.
 * SQLite CURRENT_TIMESTAMP produces "YYYY-MM-DD HH:MM:SS" in UTC without a Z suffix.
 */
export const parseServerTimestamp = (dateString: string | undefined | null): Date | null => {
  if (!dateString) return null;
  const raw = String(dateString).trim();
  if (!raw) return null;

  // Date-only (YYYY-MM-DD): treat as Manila local noon to prevent UTC midnight day-shift
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const d = new Date(`${raw}T12:00:00+08:00`);
    return isNaN(d.getTime()) ? null : d;
  }

  // SQLite UTC datetime ("YYYY-MM-DD HH:MM:SS" or ISO without timezone)
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;

  const parsed = new Date(normalized);
  return isNaN(parsed.getTime()) ? null : parsed;
};

/**
 * Formats an ISO date or timestamp string to MM/DD/YYYY in Philippine Time (Asia/Manila).
 * Example: "2026-06-04" => "06/04/2026"
 */
export const formatDate = (dateString: string | undefined | null): string => {
  if (!dateString) return 'N/A';
  const date = parseServerTimestamp(dateString);
  if (!date) return dateString;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: PH_TIMEZONE,
      month: '2-digit',
      day: '2-digit',
      year: 'numeric'
    }).format(date);
  } catch {
    return dateString;
  }
};

/**
 * Formats a timestamp to MM/DD/YYYY, hh:mm:ss AM/PM in Philippine Standard Time (Asia/Manila, UTC+8).
 */
export const formatDateTimePH = (dateString: string | undefined | null): string => {
  if (!dateString) return 'N/A';
  const date = parseServerTimestamp(dateString);
  if (!date) return dateString;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: PH_TIMEZONE,
      month: '2-digit',
      day: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    }).format(date);
  } catch {
    return dateString;
  }
};

/**
 * Formats a file size in bytes to a human-readable string (e.g. KB, MB).
 */
export const formatBytes = (bytes: number | undefined | null): string => {
  if (bytes === undefined || bytes === null || bytes === 0) return '0 Bytes';
  
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
};

const ROLE_LABELS: Record<string, string> = {
  creator: 'Creator',
  barangay_captain: 'Barangay Captain',
  barangay_treasurer: 'Barangay Treasurer',
  barangay_secretary: 'Barangay Secretary',
  resident: 'Resident'
};

/**
 * Formats an account role identifier into its official Barangay title.
 */
export const formatRoleLabel = (role: string | undefined | null): string => {
  if (!role) return 'System';
  return ROLE_LABELS[role.toLowerCase()] || role;
};

export type ImplementationStatusLabel = 'Not Yet Started' | 'Ongoing' | 'Completed';

/**
 * Maps internal project status values to the 3 official Project Implementation Status labels.
 */
export const formatImplementationStatus = (status: string | undefined | null): ImplementationStatusLabel => {
  const s = String(status || '').toLowerCase();
  if (s === 'ongoing') return 'Ongoing';
  if (s === 'completed') return 'Completed';
  return 'Not Yet Started';
};

export const getImplementationBadgeVariant = (status: string | undefined | null): 'blue' | 'yellow' | 'green' => {
  const label = formatImplementationStatus(status);
  if (label === 'Ongoing') return 'yellow';
  if (label === 'Completed') return 'green';
  return 'blue';
};

/**
 * Parses a money string that may optionally contain commas and decimal centavos (e.g. "24,000.50" or "24000.50").
 */
export const parseMoneyInput = (val: unknown): number => {
  if (typeof val === 'number') return val;
  const raw = String(val ?? '').trim();
  if (!/^[\d,]+(\.\d*)?$/.test(raw) || raw === '.') return NaN;
  const cleaned = raw.replace(/,/g, '');
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : NaN;
};

export const validateMoneyInput = (val: unknown, allowZero = false): true | string => {
  const raw = String(val ?? '').trim();
  if (!raw) return 'Amount is required';
  if (!/^[\d,]+(\.\d{1,2})?$/.test(raw)) {
    return 'Enter a valid amount (digits, optional commas, and up to 2 decimal places)';
  }
  const num = parseMoneyInput(raw);
  if (!Number.isFinite(num)) return 'Enter a valid amount';
  if (allowZero ? num < 0 : num <= 0) {
    return allowZero ? 'Amount cannot be negative' : 'Amount must be greater than 0';
  }
  return true;
};
