const { ROLES } = require('./security');

const ALL_ROLES = [
  ROLES.CREATOR,
  ROLES.CAPTAIN,
  ROLES.TREASURER,
  ROLES.SECRETARY,
  ROLES.RESIDENT
];

const OFFICIAL_ROLES = [
  ROLES.CREATOR,
  ROLES.CAPTAIN,
  ROLES.TREASURER,
  ROLES.SECRETARY
];

/**
 * Centralized Role-Based Access Control (RBAC) Permission Matrix for BPBAMS.
 * Every backend route and frontend module references these exact permission keys.
 */
const PERMISSIONS = {
  // Dashboard & Transparency
  DASHBOARD_VIEW: ALL_ROLES,

  // AIP & Projects
  AIP_VIEW: ALL_ROLES, // Resident sees Approved + non-cancelled only
  AIP_DRAFT_MANAGE: [ROLES.CREATOR, ROLES.TREASURER], // Create/edit/delete projects, bulk import, SDGs, submit AIP, propose/edit revisions
  AIP_REFERENCE_CODE_EDIT: OFFICIAL_ROLES, // Authorized barangay officials may add/correct AIP Reference Code even after approval
  AIP_REVIEW_APPROVE: [ROLES.CREATOR, ROLES.CAPTAIN], // Review, return for compliance, approve AIP & revisions
  PROJECT_CHECKLIST_MANAGE: OFFICIAL_ROLES,

  // Income, NTA & Fund Management (Treasurer-only operational recording; Creator full authority)
  INCOME_VIEW: ALL_ROLES,
  INCOME_MANAGE: [ROLES.CREATOR, ROLES.TREASURER],
  FUNDS_VIEW: ALL_ROLES,
  FUNDS_MANAGE: [ROLES.CREATOR, ROLES.TREASURER],

  // Expenditures & Disbursements (Treasurer records; Captain reviews/approves/reverses)
  EXPENDITURES_VIEW: ALL_ROLES,
  EXPENDITURES_RECORD: [ROLES.CREATOR, ROLES.TREASURER],
  EXPENDITURES_APPROVE: [ROLES.CREATOR, ROLES.CAPTAIN],

  // Documents & Attachments
  DOCUMENTS_VIEW: ALL_ROLES, // Enforced per-document in authorizeDocAccess()
  DOCUMENTS_LIBRARY_UPLOAD: OFFICIAL_ROLES, // Treasurer restricted to budget_item_id / financial attachments
  DOCUMENTS_LIBRARY_PUBLISH: [ROLES.CREATOR, ROLES.CAPTAIN, ROLES.SECRETARY],
  DOCUMENTS_FINANCIAL_ATTACH: [ROLES.CREATOR, ROLES.TREASURER],
  DOCUMENTS_PROJECT_ATTACH: [ROLES.CREATOR, ROLES.CAPTAIN, ROLES.TREASURER, ROLES.SECRETARY],
  DOCUMENTS_EXPORT_ZIP: OFFICIAL_ROLES,

  // Reports
  REPORTS_VIEW: ALL_ROLES, // Resident sees published only
  REPORTS_CREATE: OFFICIAL_ROLES,
  REPORTS_PUBLISH: [ROLES.CREATOR, ROLES.CAPTAIN],
  REPORTS_DELETE: [ROLES.CREATOR, ROLES.CAPTAIN, ROLES.TREASURER],

  // Accounts, Invitations, Audit & System
  RESIDENT_ACCOUNTS_MANAGE: [ROLES.CREATOR, ROLES.CAPTAIN, ROLES.SECRETARY],
  ADMIN_INVITATIONS_MANAGE: [ROLES.CREATOR],
  AUDIT_LOG_VIEW: [ROLES.CREATOR, ROLES.CAPTAIN],
  AUDIT_LOG_VIEW_CREATOR: [ROLES.CREATOR],
  BACKUPS_MANAGE: [ROLES.CREATOR],
  SYSTEM_SETTINGS_MANAGE: [ROLES.CREATOR]
};

function getAllowedRoles(permissionKey) {
  return PERMISSIONS[permissionKey] || [];
}

function hasPermission(role, permissionKey) {
  if (!role || !permissionKey) return false;
  return getAllowedRoles(permissionKey).includes(role);
}

function requirePermission(permissionKey) {
  const allowed = getAllowedRoles(permissionKey);
  return (req, res, next) => {
    if (!req.user || !req.user.role) {
      return res.status(401).json({ message: 'Unauthorized. Authentication required.' });
    }
    if (!allowed.includes(req.user.role)) {
      return res.status(403).json({
        message: `Access denied. Required permission: ${permissionKey}.`
      });
    }
    next();
  };
}

module.exports = {
  ALL_ROLES,
  OFFICIAL_ROLES,
  PERMISSIONS,
  getAllowedRoles,
  hasPermission,
  requirePermission
};
