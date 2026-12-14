export type UserRole =
  | 'creator'
  | 'barangay_captain'
  | 'barangay_treasurer'
  | 'barangay_secretary'
  | 'resident';

export interface User {
  id: number;
  username: string;
  full_name: string;
  role: UserRole;
  status: 'pending' | 'active' | 'suspended' | 'replaced' | 'deleted';
  address?: string;
  contact?: string;
  email?: string;
  is_locked?: boolean | number;
  valid_id_path?: string;
  created_at: string;
}

export interface AdminInvitation {
  id: number;
  role: 'barangay_captain' | 'barangay_treasurer' | 'barangay_secretary';
  email: string;
  full_name?: string | null;
  status: 'Pending' | 'Accepted' | 'Expired' | 'Revoked' | 'pending' | 'accepted' | 'expired' | 'revoked';
  invited_by: number;
  invited_by_name?: string;
  accepted_user_id?: number | null;
  accepted_user_name?: string | null;
  expires_at: string;
  accepted_at?: string | null;
  revoked_at?: string | null;
  revoke_reason?: string | null;
  created_at: string;
}

export interface ChecklistItem {
  label: string;
  checked: boolean;
  checklist_only?: boolean;
  attached_document?: Document | null;
}

export interface BudgetItem {
  id: number;
  aip_reference_code?: string | null;
  title: string;
  department: string;
  category: 'Capital Outlay' | 'MOOE' | 'Personal Services';
  allocated_amount: number;
  used_amount: number;
  status: 'pending_documents' | 'planned' | 'ongoing' | 'completed' | 'cancelled';
  funding_source: string;
  aip_year: number;
  description?: string;
  required_documents?: string[];
  checklist?: ChecklistItem[];
  checklist_only_mode?: boolean;
  attached_documents?: Document[];
  required_count?: number;
  checked_count?: number;
  uploaded_count?: number;
  missing_documents?: string[];
  documents_complete?: boolean;
  created_by?: number;
  created_by_name?: string;
  created_at: string;
  updated_at: string;
}

export interface IncomeRecord {
  id: number;
  source: string;
  amount: number;
  date: string;
  category: string;
  description?: string;
  reference_number?: string;
  department: string;
  recorded_by?: number;
  recorded_by_name?: string;
  created_at: string;
}

export interface ExpenditureRecord {
  id: number;
  budget_item_id: number;
  budget_item_title?: string;
  funding_source?: string;
  description: string;
  amount: number;
  date: string;
  department: 'Health' | 'Education' | 'Infrastructure' | 'Social Services' | 'Agriculture' | 'Technology' | 'Sports';
  payee?: string;
  voucher_number?: string;
  status: 'pending' | 'approved' | 'rejected';
  approved_by?: number;
  approved_by_name?: string;
  recorded_by?: number;
  recorded_by_name?: string;
  created_at: string;
}

// Internal processing state (not rendered as a user-facing status feature).
export type ProcessStatus = 'pending' | 'processing' | 'redacting' | 'verifying' | 'completed' | 'failed';

export interface Document {
  id: number;
  title: string;
  type: 'Ordinance' | 'Resolution' | 'Budget Report' | 'Transparency Report' | 'AIP' | 'Other';
  file_path: string;
  file_size?: number;
  is_public: boolean | number;
  department?: string;
  budget_item_id?: number | null;
  budget_item_title?: string;
  budget_item_year?: number;
  requirement_label?: string;
  uploaded_by?: number;
  uploaded_by_name?: string;
  created_at: string;
  redaction_status?: string;
  process_status?: ProcessStatus | string;
  process_error?: string | null;
  security_blocked?: boolean;
  redacted_file_path?: string | null;
}

export interface BudgetReport {
  id: number;
  title: string;
  category?: string;
  report_source?: 'generated' | 'uploaded';
  period: string;
  year: number;
  quarter?: number | null;
  total_income?: number;
  total_expenditure?: number;
  total_budget?: number;
  total_released?: number;
  available_balance?: number;
  pending_expenditure?: number;
  status: 'draft' | 'published';
  description?: string;
  content?: string;
  file_name?: string;
  file_path?: string;
  mime_type?: string;
  file_size?: number;
  uploaded_by?: number;
  uploaded_by_name?: string;
  published_by?: number;
  published_by_name?: string;
  published_at?: string;
  created_at: string;
  updated_at?: string;
}

export interface FundStatus {
  id: number;
  fund_name: string;
  total_amount: number;
  available_amount: number;
  used_amount: number;
  funding_type: 'IRA' | 'SEF' | 'Special Fund' | 'National Program' | 'Local Fund';
  fiscal_year: number;
  updated_by?: number;
  updated_by_name?: string;
  updated_at: string;
}

export interface Notification {
  id: number;
  user_id: number;
  message: string;
  type?: string;
  is_read: boolean;
  created_at: string;
}

export interface AuditLog {
  id: number;
  user_id: number;
  username?: string;
  full_name?: string;
  role?: string;
  action: string;
  table_name?: string;
  record_id?: number;
  details?: string;
  ip_address?: string;
  created_at: string;
}

export interface DashboardStats {
  totalBudget: number;
  totalIncome: number;
  totalExpenditure: number;
  availableFunds: number;
  pendingApprovals: number;
  activeProjects: number;
}

export interface DashboardCharts {
  monthlyComparison: {
    month: string;
    Income: number;
    Expenditure: number;
  }[];
  budgetByDepartment: {
    name: string;
    value: number;
  }[];
  expenditureBreakdown: {
    category: string;
    value: number;
  }[];
  recentActivity: {
    tx_type: 'income' | 'expenditure';
    description: string;
    amount: number;
    date: string;
    department: string;
    reference_number: string;
    id: number;
    created_at: string;
  }[];
}
