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

/**
 * Formats an ISO date string to MM/DD/YYYY.
 * Example: "2026-06-04" => "06/04/2026"
 */
export const formatDate = (dateString: string | undefined | null): string => {
  if (!dateString) return 'N/A';
  try {
    const date = new Date(dateString);
    if (isNaN(date.getTime())) return dateString;
    
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const year = date.getFullYear();
    
    return `${month}/${day}/${year}`;
  } catch (error) {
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
  captain: 'Barangay Captain',
  treasurer: 'Barangay Treasurer',
  secretary: 'Barangay Secretary',
  resident: 'Resident'
};

/**
 * Formats an account role identifier into its official Barangay title.
 */
export const formatRoleLabel = (role: string | undefined | null): string => {
  if (!role) return 'System';
  return ROLE_LABELS[role.toLowerCase()] || role;
};
