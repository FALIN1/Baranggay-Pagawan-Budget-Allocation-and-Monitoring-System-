export interface TransactionAttachment {
  id: number;
  title: string;
  type: string;
  file_path: string;
  file_size?: number;
  is_public: number | boolean;
  visibility?: string;
  department?: string;
  income_record_id?: number | null;
  expenditure_record_id?: number | null;
  revision_id?: number | null;
  budget_item_id?: number | null;
  attachment_category?: string;
  original_filename?: string;
  mime_type?: string;
  is_archived?: number | boolean;
  replaced_by_doc_id?: number | null;
  archived_at?: string | null;
  archived_by_name?: string | null;
  uploaded_by_name?: string;
  created_at: string;
  process_status?: string;
  process_error?: string | null;
  redaction_status?: string;
}

export interface AipApprovalHistoryEntry {
  id: number;
  aip_submission_id: number;
  aip_year: number;
  action: string;
  from_status?: string | null;
  to_status: string;
  remarks?: string | null;
  missing_requirements?: string;
  project_count: number;
  total_allocated: number;
  acted_by_name?: string;
  acted_at: string;
}

export interface AipMissingRequirement {
  budget_item_id: number;
  title: string;
  department: string;
  missing_documents: string[];
}

export type AipApprovalStatus =
  | 'Draft'
  | 'Submitted'
  | 'Under Review'
  | 'In Progress'
  | 'Return for Compliance'
  | 'Resubmitted'
  | 'Approved';

export type AipFundingStatus = 'Pending Release' | 'Released';

export interface AipSubmission {
  id: number;
  aip_year: number;
  title: string;
  status: AipApprovalStatus;
  funding_status?: AipFundingStatus | null;
  submitted_by_name?: string;
  submitted_at?: string;
  reviewed_by_name?: string;
  reviewed_at?: string;
  approved_by_name?: string;
  approved_at?: string;
  rejected_by_name?: string;
  rejected_at?: string;
  remarks?: string;
  revision_count: number;
  project_count: number;
  total_original_allocated: number;
  total_allocated: number;
  incomplete_projects_count: number;
  live_missing_requirements: AipMissingRequirement[];
  history: AipApprovalHistoryEntry[];
}

export interface AipRevisionHistoryEntry {
  id: number;
  revision_id: number;
  action: string;
  from_status?: string | null;
  to_status: string;
  remarks?: string | null;
  requested_amount: number;
  acted_by_name?: string;
  acted_at: string;
}

export interface AipBudgetRevision {
  id: number;
  budget_item_id: number;
  project_title: string;
  department: string;
  funding_source: string;
  aip_year: number;
  original_amount: number;
  previous_amount: number;
  requested_amount: number;
  difference_amount: number;
  project_used_amount: number;
  fund_available_cash: number;
  fund_total_cash: number;
  reason: string;
  status: 'Draft' | 'Submitted' | 'Under Review' | 'Returned for Correction' | 'Approved' | 'Rejected';
  reviewer_remarks?: string;
  funding_verified: number | boolean;
  requested_by_name?: string;
  requested_at: string;
  reviewed_by_name?: string;
  reviewed_at?: string;
  approved_by_name?: string;
  approved_at?: string;
  rejected_by_name?: string;
  rejected_at?: string;
  final_approved_amount?: number | null;
  attachments: TransactionAttachment[];
  history: AipRevisionHistoryEntry[];
}

export interface FundReleaseRecord {
  id: number;
  fund_id?: number | null;
  funding_source: string;
  fiscal_year: number;
  amount: number;
  release_date: string;
  reference_number?: string;
  remarks?: string;
  recorded_by_name?: string;
  created_at: string;
}
