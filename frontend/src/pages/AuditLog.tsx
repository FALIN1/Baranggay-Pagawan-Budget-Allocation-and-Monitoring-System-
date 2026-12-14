import React, { useState, useEffect, useRef } from 'react';
import api from '../api';
import { AuditLog as AuditLogType } from '../types';
import { useAuth } from '../context/AuthContext';
import { formatRoleLabel, formatDateTimePH } from '../utils/formatters';
import { buildCacheKey, getCachedEntry, setCachedEntry } from '../utils/aipCache';
import Table from '../components/Table';

const BASE_ACTIONS = [
  'USER_LOGIN', 'USER_REGISTER', 'USER_APPROVE', 'USER_SUSPEND', 'USER_ACTIVE', 'USER_DELETE', 'USER_UPDATE',
  'BUDGET_CREATE', 'BUDGET_UPDATE', 'BUDGET_DELETE', 'BUDGET_UTILIZE',
  'INCOME_CREATE', 'INCOME_UPDATE', 'INCOME_DELETE',
  'EXPENDITURE_CREATE', 'EXPENDITURE_APPROVE', 'EXPENDITURE_REJECT', 'EXPENDITURE_UPDATE', 'EXPENDITURE_DELETE',
  'FUND_CREATE', 'FUND_UPDATE', 'FUND_DELETE', 'FUND_DECREASE',
  'DOCUMENT_UPLOAD', 'DOCUMENT_PUBLISHED', 'DOCUMENT_UNPUBLISHED', 'DOCUMENT_DELETE',
  'REPORT_CREATE', 'REPORT_PUBLISH', 'REPORT_DELETE'
];

const CREATOR_ACTIONS = [
  'CREATOR_INITIALIZED', 'CREATOR_SECURITY_UPDATED',
  'ADMIN_INVITATION_CREATED', 'ADMIN_INVITATION_ACCEPTED', 'ADMIN_INVITATION_REVOKED',
  'ADMIN_INVITATION_EXPIRED', 'ADMIN_ACCOUNT_REPLACED',
  'PASSWORD_RECOVERY_REQUESTED', 'OTP_VERIFICATION_SUCCESS', 'OTP_VERIFICATION_FAILED', 'PASSWORD_RESET_SUCCESS'
];

export const AuditLog: React.FC = () => {
  const { user } = useAuth();
  const ACTIONS = user?.role === 'creator' ? [...BASE_ACTIONS, ...CREATOR_ACTIONS] : BASE_ACTIONS;
  const [logs, setLogs] = useState<AuditLogType[]>([]);
  const [loading, setLoading] = useState(true);

  // Filters
  const [actionFilter, setActionFilter] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const fetchAbortRef = useRef<AbortController | null>(null);
  const fetchSeqRef = useRef(0);

  const fetchLogs = async () => {
    const cacheKey = buildCacheKey('audit', 'all', `${actionFilter}|${startDate}|${endDate}`);
    const cached = getCachedEntry<AuditLogType[]>(cacheKey);
    if (cached) {
      setLogs(cached.data);
      setLoading(false);
      if (cached.isFresh) return;
    } else {
      setLoading(true);
    }

    if (fetchAbortRef.current) {
      fetchAbortRef.current.abort();
    }
    const controller = new AbortController();
    fetchAbortRef.current = controller;
    const seq = ++fetchSeqRef.current;

    try {
      const res = await api.get(
        `/audit?action=${encodeURIComponent(actionFilter)}&startDate=${encodeURIComponent(startDate)}&endDate=${encodeURIComponent(endDate)}`,
        { signal: controller.signal }
      );
      if (seq !== fetchSeqRef.current) return;
      const rows: AuditLogType[] = res.data || [];
      setLogs(rows);
      setCachedEntry(cacheKey, rows, 'audit', 'all');
    } catch (err: any) {
      if (err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED') return;
      console.error('Failed to fetch audit trail:', err);
    } finally {
      if (seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    fetchLogs();
    return () => {
      if (fetchAbortRef.current) fetchAbortRef.current.abort();
    };
  }, [actionFilter, startDate, endDate]);

  const columns = [
    { header: 'Timestamp (PHT)', accessor: 'created_at', render: (row: AuditLogType) => (
      <span className="text-xs text-gray-500 font-medium whitespace-nowrap">
        {formatDateTimePH(row.created_at)}
      </span>
    )},
    { header: 'User', accessor: 'full_name', render: (row: AuditLogType) => (
      <div>
        <p className="font-bold text-gray-800">{row.full_name || 'System'}</p>
        <span className="text-[9px] text-gray-400 font-bold block uppercase tracking-wider">({formatRoleLabel(row.role)})</span>
      </div>
    )},
    { header: 'Action Event', accessor: 'action', render: (row: AuditLogType) => (
      <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-gray-100 text-gray-800 border border-gray-250">
        {row.action}
      </span>
    )},
    { header: 'Table Module', accessor: 'table_name', render: (row: AuditLogType) => (
      <span className="text-xs text-gray-500 font-bold capitalize">{row.table_name || 'N/A'}</span>
    )},
    { header: 'Details Description', accessor: 'details', render: (row: AuditLogType) => (
      <p className="max-w-[450px] truncate text-xs text-gray-600" title={row.details}>
        {row.details}
      </p>
    )}
  ];

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div>
        <h1 className="text-xl sm:text-2xl font-bold text-gray-800">Security Audit Trail Logs</h1>
        <p className="text-xs sm:text-sm text-gray-500">Read-only logging of user logins, registry approvals, budget allocations, and fund disbursements.</p>
      </div>

      {/* Filters Row */}
      <div className="bg-white p-3 sm:p-4 rounded-xl border border-gray-200 shadow-sm grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4">
        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Action Event</label>
          <select
            value={actionFilter}
            onChange={(e) => setActionFilter(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none"
          >
            <option value="">All Action Events</option>
            {ACTIONS.map(act => <option key={act} value={act}>{act}</option>)}
          </select>
        </div>

        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Date Range</label>
          <div className="flex gap-2 items-center">
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="px-2 py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs focus:outline-none w-full"
            />
            <span className="text-gray-400 text-xs">to</span>
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="px-2 py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs focus:outline-none w-full"
            />
          </div>
        </div>

        <div className="flex flex-col sm:col-span-2 lg:col-span-1">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Keywords</label>
          <input
            type="text"
            placeholder="Search details description, operator name..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs focus:outline-none"
          />
        </div>
      </div>

      {/* Main Table */}
      <Table
        columns={columns}
        data={logs}
        loading={loading}
        searchPlaceholder="Search audit ledger..."
        searchKeys={['details', 'full_name', 'table_name', 'action']}
        searchValue={searchQuery}
        onSearchChange={setSearchQuery}
        resetPageKey={`${actionFilter}|${startDate}|${endDate}|${searchQuery}`}
      />
    </div>
  );
};

export default AuditLog;
