export type UserRole =
  | 'creator'
  | 'barangay_captain'
  | 'barangay_treasurer'
  | 'barangay_secretary'
  | 'resident';

export const OFFICIAL_ROLES: UserRole[] = [
  'creator',
  'barangay_captain',
  'barangay_treasurer',
  'barangay_secretary',
];

export const ALL_ROLES: UserRole[] = [...OFFICIAL_ROLES, 'resident'];

export const PERMISSIONS = {
  DASHBOARD_VIEW: ALL_ROLES,
  AIP_VIEW: ALL_ROLES,
  AIP_DRAFT_MANAGE: ['creator', 'barangay_treasurer'] as UserRole[],
  AIP_REVIEW_APPROVE: ['creator', 'barangay_captain'] as UserRole[],
  PROJECT_CHECKLIST_MANAGE: OFFICIAL_ROLES,

  INCOME_VIEW: ALL_ROLES,
  INCOME_MANAGE: ['creator', 'barangay_treasurer'] as UserRole[],
  FUNDS_VIEW: ALL_ROLES,
  FUNDS_MANAGE: ['creator', 'barangay_treasurer'] as UserRole[],

  EXPENDITURES_VIEW: ALL_ROLES,
  EXPENDITURES_RECORD: ['creator', 'barangay_treasurer'] as UserRole[],
  EXPENDITURES_APPROVE: ['creator', 'barangay_captain'] as UserRole[],

  DOCUMENTS_VIEW: ALL_ROLES,
  DOCUMENTS_LIBRARY_UPLOAD: ['creator', 'barangay_captain', 'barangay_secretary'] as UserRole[],
  DOCUMENTS_LIBRARY_PUBLISH: ['creator', 'barangay_captain', 'barangay_secretary'] as UserRole[],
  DOCUMENTS_FINANCIAL_ATTACH: ['creator', 'barangay_treasurer'] as UserRole[],
  DOCUMENTS_PROJECT_ATTACH: OFFICIAL_ROLES,

  REPORTS_VIEW: ALL_ROLES,
  REPORTS_CREATE: OFFICIAL_ROLES,
  REPORTS_PUBLISH: ['creator', 'barangay_captain'] as UserRole[],
  REPORTS_DELETE: ['creator', 'barangay_captain', 'barangay_treasurer'] as UserRole[],

  RESIDENT_ACCOUNTS_MANAGE: ['creator', 'barangay_captain', 'barangay_secretary'] as UserRole[],
  ADMIN_INVITATIONS_MANAGE: ['creator'] as UserRole[],
  AUDIT_LOG_VIEW: ['creator', 'barangay_captain'] as UserRole[],
  BACKUPS_MANAGE: ['creator', 'barangay_captain'] as UserRole[],
} as const;

export type PermissionKey = keyof typeof PERMISSIONS;

export function hasPermission(role: string | undefined | null, permission: PermissionKey): boolean {
  if (!role) return false;
  return (PERMISSIONS[permission] as readonly string[]).includes(role);
}
