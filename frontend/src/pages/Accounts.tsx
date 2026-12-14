import React, { useState, useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { useSearchParams } from 'react-router-dom';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { User, AdminInvitation } from '../types';
import { formatDate, formatRoleLabel } from '../utils/formatters';
import { buildCacheKey, getCachedEntry, setCachedEntry, invalidateModule } from '../utils/aipCache';
import Table from '../components/Table';
import Modal from '../components/Modal';
import Badge from '../components/Badge';
import { Check, X, ShieldAlert, Edit2, Trash2, Eye, EyeOff, ShieldCheck, UserCheck, AlertCircle, MailPlus, RefreshCw, Ban, Crown } from 'lucide-react';

const ADMIN_SLOTS: { role: 'barangay_captain' | 'barangay_treasurer' | 'barangay_secretary'; label: string }[] = [
  { role: 'barangay_captain', label: 'Barangay Captain' },
  { role: 'barangay_treasurer', label: 'Barangay Treasurer' },
  { role: 'barangay_secretary', label: 'Barangay Secretary' },
];

export const Accounts: React.FC = () => {
  const { user: currentUser } = useAuth();
  const [searchParams] = useSearchParams();
  const isCreator = currentUser?.role === 'creator';
  const [users, setUsers] = useState<User[]>([]);
  const [invitations, setInvitations] = useState<AdminInvitation[]>([]);
  const [loading, setLoading] = useState(true);

  // Tab State
  const [activeTab, setActiveTab] = useState<'pending' | 'residents' | 'admins' | 'invitations'>('pending');

  // Admin Invitation / Replace Modal State (Creator-only)
  const [inviteModal, setInviteModal] = useState<{
    mode: 'invite' | 'replace';
    role: 'barangay_captain' | 'barangay_treasurer' | 'barangay_secretary';
    roleLabel: string;
  } | null>(null);
  const [inviteFullName, setInviteFullName] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteExpiresHours, setInviteExpiresHours] = useState(24);
  const [inviteSubmitting, setInviteSubmitting] = useState(false);

  // Modals & Feedback
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [rejectingUser, setRejectingUser] = useState<User | null>(null);
  const [suspendTargetUser, setSuspendTargetUser] = useState<User | null>(null);
  const [restoreTargetUser, setRestoreTargetUser] = useState<User | null>(null);
  const [deleteTargetUser, setDeleteTargetUser] = useState<User | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [viewingIdDoc, setViewingIdDoc] = useState<{ url: string; isPdf: boolean; name: string } | null>(null);
  const [showEditPassword, setShowEditPassword] = useState(false);

  const openValidIdViewer = async (targetUser: User) => {
    try {
      const res = await api.get(`/users/${targetUser.id}/valid-id`, { responseType: 'blob' });
      const blobUrl = URL.createObjectURL(res.data);
      const isPdf = (targetUser.valid_id_path || '').toLowerCase().endsWith('.pdf') || res.data?.type === 'application/pdf';
      setViewingIdDoc({ url: blobUrl, isPdf, name: targetUser.full_name });
    } catch (err: any) {
      setStatusMessage({ type: 'error', text: err.response?.data?.message || 'Unable to load Valid ID document.' });
    }
  };

  const closeValidIdViewer = () => {
    if (viewingIdDoc?.url) {
      URL.revokeObjectURL(viewingIdDoc.url);
    }
    setViewingIdDoc(null);
  };
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const { register, handleSubmit, reset, setValue, formState: { errors } } = useForm({
    defaultValues: {
      full_name: '',
      address: '',
      contact: '',
      email: '',
      password: ''
    }
  });

  const fetchUsers = async (options?: { useCache?: boolean }) => {
    const useCache = options?.useCache ?? false;
    const usersKey = buildCacheKey('accounts', 'all', `users|${isCreator ? 'creator' : 'staff'}`);
    const invKey = buildCacheKey('accounts', 'all', 'invitations');

    if (useCache) {
      const cachedUsers = getCachedEntry<User[]>(usersKey);
      const cachedInv = isCreator ? getCachedEntry<AdminInvitation[]>(invKey) : null;
      if (cachedUsers) {
        setUsers(cachedUsers.data);
        if (cachedInv) setInvitations(cachedInv.data);
        setLoading(false);
        if (cachedUsers.isFresh && (!isCreator || cachedInv?.isFresh)) {
          return;
        }
      } else {
        setLoading(true);
      }
    } else {
      invalidateModule('accounts');
      setLoading(true);
    }

    try {
      const [usersRes, invRes] = await Promise.all([
        api.get('/users'),
        isCreator ? api.get('/invitations') : Promise.resolve(null)
      ]);
      const nextUsers: User[] = usersRes.data || [];
      setUsers(nextUsers);
      setCachedEntry(usersKey, nextUsers, 'accounts', 'all');
      if (isCreator && invRes) {
        const nextInv: AdminInvitation[] = invRes.data?.invitations || [];
        setInvitations(nextInv);
        setCachedEntry(invKey, nextInv, 'accounts', 'all');
      }
    } catch (err) {
      console.error('Failed to load accounts:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchUsers({ useCache: true });
  }, [isCreator]);

  // Counts
  const pendingCount = users.filter(u => u.status === 'pending').length;
  const residentsCount = users.filter(u => u.role === 'resident' && u.status !== 'pending').length;
  const adminsCount = users.filter(u => ['barangay_captain', 'barangay_treasurer', 'barangay_secretary'].includes(u.role) && u.status === 'active').length;
  const pendingInvitesCount = invitations.filter(i => i.status.toLowerCase() === 'pending').length;

  // Set default active tab based on URL query or pending accounts
  useEffect(() => {
    const tabParam = searchParams.get('tab');
    if (tabParam === 'invitations' && isCreator) {
      setActiveTab('invitations');
      return;
    }
    if (!loading && users.length > 0) {
      if (pendingCount > 0) {
        setActiveTab('pending');
      } else if (isCreator) {
        setActiveTab('invitations');
      } else {
        setActiveTab('admins');
      }
    }
  }, [loading, isCreator, searchParams]);

  // Strictly segregated accounts based on active tab
  const filteredUsers = React.useMemo(() => {
    switch (activeTab) {
      case 'pending':
        return users.filter(u => u.status === 'pending');
      case 'residents':
        return users.filter(u => u.role === 'resident' && u.status !== 'pending');
      case 'admins':
        return users.filter(u => ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'].includes(u.role) && u.status === 'active');
      default:
        return [];
    }
  }, [users, activeTab]);

  const openInviteModal = (
    mode: 'invite' | 'replace',
    role: 'barangay_captain' | 'barangay_treasurer' | 'barangay_secretary',
    roleLabel: string
  ) => {
    setInviteModal({ mode, role, roleLabel });
    setInviteFullName('');
    setInviteEmail('');
    setInviteExpiresHours(24);
  };

  const handleInviteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteModal) return;
    setInviteSubmitting(true);
    try {
      const endpoint = inviteModal.mode === 'replace' ? '/invitations/replace' : '/invitations';
      const res = await api.post(endpoint, {
        role: inviteModal.role,
        full_name: inviteFullName.trim(),
        email: inviteEmail.trim(),
        expires_hours: inviteExpiresHours,
      });
      setStatusMessage({ type: 'success', text: res.data?.message || 'Invitation sent successfully.' });
      setInviteModal(null);
      fetchUsers();
      setTimeout(() => setStatusMessage(null), 5000);
    } catch (err: any) {
      setStatusMessage({ type: 'error', text: err.response?.data?.message || 'Failed to send invitation.' });
    } finally {
      setInviteSubmitting(false);
    }
  };

  const handleRevokeInvitation = async (id: number) => {
    try {
      const res = await api.post(`/invitations/${id}/revoke`);
      setStatusMessage({ type: 'success', text: res.data?.message || 'Invitation revoked.' });
      fetchUsers();
      setTimeout(() => setStatusMessage(null), 5000);
    } catch (err: any) {
      setStatusMessage({ type: 'error', text: err.response?.data?.message || 'Failed to revoke invitation.' });
    }
  };

  // Approve resident registration
  const handleApprove = async (targetUser: User) => {
    try {
      const res = await api.put(`/users/${targetUser.id}/approve`);
      setStatusMessage({ type: 'success', text: res.data?.message || `Approved account for ${targetUser.full_name}.` });
      fetchUsers();
      setTimeout(() => setStatusMessage(null), 5000);
    } catch (err: any) {
      setStatusMessage({ type: 'error', text: err.response?.data?.message || 'Failed to approve account.' });
    }
  };

  // Reject resident registration
  const handleConfirmReject = async () => {
    if (!rejectingUser) return;
    try {
      const res = await api.put(`/users/${rejectingUser.id}/reject`);
      setStatusMessage({ type: 'success', text: res.data?.message || `Rejected registration for ${rejectingUser.full_name}.` });
      setRejectingUser(null);
      fetchUsers();
      setTimeout(() => setStatusMessage(null), 5000);
    } catch (err: any) {
      setStatusMessage({ type: 'error', text: err.response?.data?.message || 'Failed to reject registration.' });
      setRejectingUser(null);
    }
  };

  // Suspend active resident account
  const handleConfirmSuspend = async () => {
    if (!suspendTargetUser || actionBusy) return;
    setActionBusy(true);
    try {
      const res = await api.put(`/users/${suspendTargetUser.id}/suspend`);
      setStatusMessage({ type: 'success', text: res.data?.message || `Suspended account for ${suspendTargetUser.full_name}.` });
      setSuspendTargetUser(null);
      fetchUsers();
      setTimeout(() => setStatusMessage(null), 5000);
    } catch (err: any) {
      setStatusMessage({ type: 'error', text: err.response?.data?.message || 'Failed to suspend resident account.' });
      setSuspendTargetUser(null);
    } finally {
      setActionBusy(false);
    }
  };

  // Restore suspended resident account
  const handleConfirmRestore = async () => {
    if (!restoreTargetUser || actionBusy) return;
    setActionBusy(true);
    try {
      const res = await api.put(`/users/${restoreTargetUser.id}/restore`);
      setStatusMessage({ type: 'success', text: res.data?.message || `Restored account for ${restoreTargetUser.full_name}.` });
      setRestoreTargetUser(null);
      fetchUsers();
      setTimeout(() => setStatusMessage(null), 5000);
    } catch (err: any) {
      setStatusMessage({ type: 'error', text: err.response?.data?.message || 'Failed to restore resident account.' });
      setRestoreTargetUser(null);
    } finally {
      setActionBusy(false);
    }
  };

  // Permanently delete resident account
  const handleDeleteResident = async () => {
    if (!deleteTargetUser || actionBusy) return;
    setActionBusy(true);
    try {
      const res = await api.delete(`/users/${deleteTargetUser.id}`);
      setStatusMessage({ type: 'success', text: res.data?.message || `Account for ${deleteTargetUser.full_name} has been permanently deleted.` });
      setDeleteTargetUser(null);
      fetchUsers();
      setTimeout(() => setStatusMessage(null), 5000);
    } catch (err: any) {
      setStatusMessage({ type: 'error', text: err.response?.data?.message || 'Failed to delete resident.' });
      setDeleteTargetUser(null);
    } finally {
      setActionBusy(false);
    }
  };

  const handleEditClick = (user: User) => {
    setEditingUser(user);
    setShowEditPassword(false);
    setValue('full_name', user.full_name);
    setValue('address', user.address || '');
    setValue('contact', user.contact || '');
    setValue('email', user.email || '');
    setValue('password', '');
    reset({
      full_name: user.full_name,
      address: user.address || '',
      contact: user.contact || '',
      email: user.email || '',
      password: ''
    });
  };

  const onEditSubmit = async (data: any) => {
    if (!editingUser) return;
    try {
      await api.put(`/users/${editingUser.id}`, data);
      setStatusMessage({ type: 'success', text: `Updated details for ${editingUser.full_name}.` });
      setEditingUser(null);
      fetchUsers();
      setTimeout(() => setStatusMessage(null), 5000);
    } catch (err: any) {
      setStatusMessage({ type: 'error', text: err.response?.data?.message || 'Error updating user.' });
    }
  };

  const getRoleVariant = (role: string): 'purple' | 'blue' | 'teal' | 'gray' => {
    switch (role) {
      case 'creator': return 'purple';
      case 'barangay_captain': return 'purple';
      case 'barangay_treasurer': return 'blue';
      case 'barangay_secretary': return 'teal';
      default: return 'gray';
    }
  };

  const getStatusVariant = (status: string): 'green' | 'yellow' | 'red' => {
    switch (status) {
      case 'active': return 'green';
      case 'pending': return 'yellow';
      default: return 'red';
    }
  };

  // Columns for Pending Approvals Tab
  const pendingColumns = [
    {
      header: 'Resident Name',
      accessor: 'full_name',
      render: (row: User) => (
        <div>
          <p className="font-bold text-gray-900">{row.full_name}</p>
          <span className="text-xs text-gray-400 font-mono">@{row.username}</span>
        </div>
      )
    },
    {
      header: 'Contact',
      accessor: 'contact',
      render: (row: User) => (
        <span className="text-xs text-gray-700 font-medium">{row.contact || 'None provided'}</span>
      )
    },
    {
      header: 'Address',
      accessor: 'address',
      render: (row: User) => (
        <span className="text-xs text-gray-700 truncate max-w-[180px] block" title={row.address}>
          {row.address || 'Barangay Pagawan'}
        </span>
      )
    },
    {
      header: 'Registered On',
      accessor: 'created_at',
      render: (row: User) => (
        <span className="text-xs text-gray-500">{formatDate(row.created_at)}</span>
      )
    },
    {
      header: 'Valid ID Document',
      render: (row: User) => (
        <div>
          {row.valid_id_path ? (
            <button
              onClick={() => openValidIdViewer(row)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-50 border border-indigo-200 text-indigo-700 hover:bg-indigo-100 rounded-lg text-xs font-bold transition-all shadow-sm focus:outline-none"
              title="Click to view attached valid ID"
            >
              <Eye size={14} />
              <span>View ID</span>
            </button>
          ) : (
            <span className="text-xs text-gray-400 italic">No document</span>
          )}
        </div>
      )
    },
    {
      header: 'Approval Actions',
      render: (row: User) => (
        <div className="flex items-center gap-2">
          {/* Prominent Approve Button */}
          <button
            onClick={() => handleApprove(row)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold transition-all shadow-sm focus:outline-none min-h-[34px]"
            title="Approve this resident registration"
          >
            <Check size={16} />
            <span>Approve</span>
          </button>

          {/* Prominent Reject Button */}
          <button
            onClick={() => setRejectingUser(row)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-lg text-xs font-bold transition-all shadow-sm focus:outline-none min-h-[34px]"
            title="Reject and decline this registration"
          >
            <X size={16} />
            <span>Reject</span>
          </button>
        </div>
      )
    }
  ];

  // Columns for Administrators Tab
  const adminColumns = [
    {
      header: 'Official Name',
      accessor: 'full_name',
      render: (row: User) => (
        <div>
          <p className="font-bold text-gray-900">{row.full_name}</p>
          <span className="text-xs text-gray-400 font-mono">@{row.username}</span>
        </div>
      )
    },
    {
      header: 'Administrative Role',
      accessor: 'role',
      render: (row: User) => (
        <Badge text={formatRoleLabel(row.role)} variant={getRoleVariant(row.role)} />
      )
    },
    {
      header: 'Account Status',
      accessor: 'status',
      render: (row: User) => (
        <div className="flex flex-wrap items-center gap-1">
          <Badge text="PERMANENT / ACTIVE" variant="green" />
          {row.is_locked === 1 || row.is_locked === true ? <Badge text="LOCKED" variant="red" /> : null}
        </div>
      )
    },
    {
      header: 'Contact & Email',
      accessor: 'contact',
      render: (row: User) => (
        <div className="text-xs">
          <p className="font-medium text-gray-800">{row.contact || 'No phone'}</p>
          <p className="text-[11px] text-gray-500">{row.email || 'No email set'}</p>
        </div>
      )
    },
    {
      header: 'Office / Address',
      accessor: 'address',
      render: (row: User) => row.address || 'Barangay Hall, Pagawan'
    },
    {
      header: 'Actions',
      render: (row: User) => {
        const canEditRow = row.role === 'creator'
          ? isCreator && currentUser?.id === row.id
          : isCreator || currentUser?.id === row.id;

        if (!canEditRow) {
          return <span className="text-[11px] text-gray-400 italic">Protected</span>;
        }

        return (
          <div className="flex items-center gap-2">
            <button
              onClick={() => handleEditClick(row)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-blue-50 border border-blue-200 text-blue-700 hover:bg-blue-100 rounded-lg text-xs font-bold transition-all focus:outline-none"
              title="Edit profile information"
            >
              <Edit2 size={13} />
              <span>Edit Profile</span>
            </button>
          </div>
        );
      }
    }
  ];

  // Columns for Residents Tab (Strict View-Only for Resident Personal Info & Credentials)
  const residentColumns = [
    {
      header: 'Full Name',
      accessor: 'full_name',
      render: (row: User) => (
        <p className="font-bold text-gray-900">{row.full_name}</p>
      )
    },
    {
      header: 'Status',
      accessor: 'status',
      render: (row: User) => (
        <Badge text={row.status.toUpperCase()} variant={getStatusVariant(row.status)} />
      )
    },
    {
      header: 'Contact Number',
      accessor: 'contact',
      render: (row: User) => row.contact || 'None'
    },
    {
      header: 'Address',
      accessor: 'address',
      render: (row: User) => (
        <span className="truncate max-w-[180px] block" title={row.address}>
          {row.address || 'Barangay Pagawan'}
        </span>
      )
    },
    {
      header: 'Uploaded Valid ID',
      render: (row: User) => (
        <div>
          {row.valid_id_path ? (
            <button
              type="button"
              onClick={() => openValidIdViewer(row)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-indigo-50 border border-indigo-200 text-indigo-700 hover:bg-indigo-100 rounded-lg text-xs font-bold transition-all shadow-sm focus:outline-none"
              title="Preview uploaded Valid ID"
            >
              <Eye size={14} />
              <span>View ID</span>
            </button>
          ) : (
            <span className="text-xs text-gray-400 italic">No document</span>
          )}
        </div>
      )
    },
    {
      header: 'Actions',
      render: (row: User) => {
        if (row.status === 'deleted') {
          return (
            <span className="text-[11px] font-semibold text-gray-400 italic">
              Permanently Deleted
            </span>
          );
        }

        return (
          <div className="flex items-center gap-2">
            {row.status === 'active' && (
              <button
                type="button"
                onClick={() => setSuspendTargetUser(row)}
                className="px-2.5 py-1 text-xs font-bold rounded-lg border transition-colors focus:outline-none bg-amber-50 text-amber-700 border-amber-300 hover:bg-amber-100"
                title="Suspend resident access"
              >
                Suspend
              </button>
            )}

            {row.status === 'suspended' && (
              <button
                type="button"
                onClick={() => setRestoreTargetUser(row)}
                className="px-2.5 py-1 text-xs font-bold rounded-lg border transition-colors focus:outline-none bg-emerald-50 text-emerald-700 border-emerald-300 hover:bg-emerald-100"
                title="Restore resident access"
              >
                Restore
              </button>
            )}

            <button
              type="button"
              onClick={() => setDeleteTargetUser(row)}
              className="inline-flex items-center gap-1 px-2.5 py-1 bg-red-50 border border-red-200 text-red-700 hover:bg-red-100 rounded-lg text-xs font-bold focus:outline-none"
              title="Permanently delete resident account"
            >
              <Trash2 size={13} />
              <span>Delete</span>
            </button>
          </div>
        );
      }
    }
  ];

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div>
        <h1 className="text-xl sm:text-2xl font-bold text-gray-800">Account Management</h1>
        <p className="text-xs sm:text-sm text-gray-500">
          Manage administrator credentials, verify and approve resident registration applications, and oversee accounts.
        </p>
      </div>

      {/* Global Status Notification */}
      {statusMessage && (
        <div className={`p-4 rounded-xl flex items-center gap-3 border shadow-sm ${
          statusMessage.type === 'success'
            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
            : 'bg-red-50 border-red-200 text-red-800'
        }`}>
          {statusMessage.type === 'success' ? <UserCheck size={20} className="text-emerald-600 flex-shrink-0" /> : <AlertCircle size={20} className="text-red-600 flex-shrink-0" />}
          <p className="text-sm font-semibold">{statusMessage.text}</p>
        </div>
      )}

      {/* Segregated Category Tabs */}
      <div className="flex overflow-x-auto no-scrollbar scroll-touch border-b border-gray-200 bg-white rounded-t-xl px-2 sm:px-4 pt-2 gap-2">
        {/* Pending Approvals Tab */}
        <button
          onClick={() => setActiveTab('pending')}
          className={`flex items-center gap-2 px-4 py-3 font-bold text-xs uppercase tracking-wider border-b-2 transition-all focus:outline-none min-h-[44px] ${
            activeTab === 'pending'
              ? 'border-brand-primary text-brand-primary bg-emerald-50/50'
              : 'border-transparent text-gray-500 hover:text-gray-850'
          }`}
        >
          <AlertCircle size={16} />
          <span>Pending Approvals</span>
          {pendingCount > 0 && (
            <span className="px-2 py-0.5 text-[10px] font-extrabold bg-amber-500 text-white rounded-full">
              {pendingCount}
            </span>
          )}
        </button>

        {/* Administrators Tab */}
        <button
          onClick={() => setActiveTab('admins')}
          className={`flex items-center gap-2 px-4 py-3 font-bold text-xs uppercase tracking-wider border-b-2 transition-all focus:outline-none min-h-[44px] ${
            activeTab === 'admins'
              ? 'border-brand-primary text-brand-primary bg-emerald-50/50'
              : 'border-transparent text-gray-500 hover:text-gray-850'
          }`}
        >
          <ShieldCheck size={16} />
          <span>Administrators</span>
          <span className="px-2 py-0.5 text-[10px] font-extrabold bg-emerald-100 text-emerald-800 rounded-full">
            {adminsCount}/3
          </span>
        </button>

        {/* Creator-only Admin Invitations Tab */}
        {isCreator && (
          <button
            onClick={() => setActiveTab('invitations')}
            className={`flex items-center gap-2 px-4 py-3 font-bold text-xs uppercase tracking-wider border-b-2 transition-all focus:outline-none min-h-[44px] ${
              activeTab === 'invitations'
                ? 'border-brand-primary text-brand-primary bg-emerald-50/50'
                : 'border-transparent text-gray-500 hover:text-gray-850'
            }`}
          >
            <Crown size={16} />
            <span>Creator &amp; Invitations</span>
            {pendingInvitesCount > 0 && (
              <span className="px-2 py-0.5 text-[10px] font-extrabold bg-blue-600 text-white rounded-full">
                {pendingInvitesCount}
              </span>
            )}
          </button>
        )}

        {/* Residents Tab */}
        <button
          onClick={() => setActiveTab('residents')}
          className={`flex items-center gap-2 px-4 py-3 font-bold text-xs uppercase tracking-wider border-b-2 transition-all focus:outline-none min-h-[44px] ${
            activeTab === 'residents'
              ? 'border-brand-primary text-brand-primary bg-emerald-50/50'
              : 'border-transparent text-gray-500 hover:text-gray-850'
          }`}
        >
          <UserCheck size={16} />
          <span>Residents</span>
          <span className="px-2 py-0.5 text-[10px] font-extrabold bg-gray-100 text-gray-700 rounded-full">
            {residentsCount}
          </span>
        </button>
      </div>

      {/* Main Table for Active Tab */}
      <div className="bg-white rounded-b-xl shadow-sm border border-t-0 border-gray-200 p-2 sm:p-4">
        {activeTab === 'pending' && (
          <div>
            <div className="mb-3 px-2 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-gray-800">Pending Resident Applications</h3>
                <p className="text-xs text-gray-500">Review submitted personal details and valid ID documents before granting access.</p>
              </div>
            </div>
            <Table
              columns={pendingColumns}
              data={filteredUsers}
              loading={loading}
              searchPlaceholder="Search pending registrations by name or username..."
              searchKeys={['full_name', 'username', 'contact', 'address']}
            />
          </div>
        )}

        {activeTab === 'admins' && (
          <div>
            <div className="mb-3 px-2">
              <h3 className="text-sm font-bold text-gray-800">Authorized Officials &amp; Administrators</h3>
              <p className="text-xs text-gray-500">Official administrative positions for Barangay Pagawan (Barangay Captain, Barangay Treasurer, Barangay Secretary).</p>
            </div>
            <Table
              columns={adminColumns}
              data={filteredUsers}
              loading={loading}
              searchPlaceholder="Search administrators..."
              searchKeys={['full_name', 'username', 'role', 'contact']}
            />
          </div>
        )}

        {isCreator && activeTab === 'invitations' && (
          <div className="space-y-6 p-2">
            <div>
              <h3 className="text-sm font-bold text-gray-800">Official Administrative Positions (Max 3 Active Accounts)</h3>
              <p className="text-xs text-gray-500">
                Invite or replace the Barangay Captain, Barangay Treasurer, and Barangay Secretary via secure single-use email links.
              </p>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-4">
                {ADMIN_SLOTS.map((slot) => {
                  const holder = users.find((u) => u.role === slot.role && u.status === 'active');
                  const pendingInvite = invitations.find((i) => i.role === slot.role && i.status.toLowerCase() === 'pending');

                  return (
                    <div key={slot.role} className="border border-gray-200 rounded-xl p-4 bg-gray-50/70 flex flex-col justify-between gap-3">
                      <div>
                        <div className="flex items-center justify-between gap-2 mb-2">
                          <span className="text-xs font-bold uppercase tracking-wider text-gray-700">{slot.label}</span>
                          <Badge text={holder ? 'ACTIVE' : pendingInvite ? 'INVITED' : 'VACANT'} variant={holder ? 'green' : pendingInvite ? 'blue' : 'yellow'} />
                        </div>
                        {holder ? (
                          <div className="text-xs space-y-0.5">
                            <p className="font-bold text-gray-900">{holder.full_name}</p>
                            <p className="text-gray-500 font-mono">@{holder.username}</p>
                            <p className="text-gray-600">{holder.email}</p>
                          </div>
                        ) : pendingInvite ? (
                          <div className="text-xs space-y-0.5 text-blue-800">
                            <p className="font-semibold">Pending: {pendingInvite.full_name}</p>
                            <p>{pendingInvite.email}</p>
                            <p className="text-[11px] text-blue-600">Expires {formatDate(pendingInvite.expires_at)}</p>
                          </div>
                        ) : (
                          <p className="text-xs text-gray-500 italic">No active official assigned.</p>
                        )}
                      </div>

                      <div className="pt-2 border-t border-gray-200 flex gap-2">
                        {holder ? (
                          <button
                            type="button"
                            onClick={() => openInviteModal('replace', slot.role, slot.label)}
                            className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-lg"
                          >
                            <RefreshCw size={13} />
                            <span>Replace Official</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => openInviteModal('invite', slot.role, slot.label)}
                            className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-brand-primary hover:bg-brand-primary/95 text-white text-xs font-bold rounded-lg"
                          >
                            <MailPlus size={13} />
                            <span>{pendingInvite ? 'Re-send Invitation' : 'Send Invitation'}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div>
              <h3 className="text-sm font-bold text-gray-800 mb-2">Invitation Audit History</h3>
              {invitations.length === 0 ? (
                <p className="text-xs text-gray-500 italic py-4">No administrative invitations sent yet.</p>
              ) : (
                <div className="overflow-x-auto border border-gray-200 rounded-xl">
                  <table className="min-w-full divide-y divide-gray-200 text-xs">
                    <thead className="bg-gray-50">
                      <tr>
                        <th className="px-4 py-2.5 text-left font-bold text-gray-600 uppercase">Position</th>
                        <th className="px-4 py-2.5 text-left font-bold text-gray-600 uppercase">Invitee</th>
                        <th className="px-4 py-2.5 text-left font-bold text-gray-600 uppercase">Status</th>
                        <th className="px-4 py-2.5 text-left font-bold text-gray-600 uppercase">Expires</th>
                        <th className="px-4 py-2.5 text-right font-bold text-gray-600 uppercase">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 bg-white">
                      {invitations.map((inv) => (
                        <tr key={inv.id}>
                          <td className="px-4 py-2.5 font-semibold text-gray-800">{formatRoleLabel(inv.role)}</td>
                          <td className="px-4 py-2.5">
                            <p className="font-semibold text-gray-900">{inv.full_name || '—'}</p>
                            <p className="text-[11px] text-gray-500">{inv.email}</p>
                          </td>
                          <td className="px-4 py-2.5">
                            <Badge
                              text={inv.status.toUpperCase()}
                              variant={
                                inv.status.toLowerCase() === 'accepted'
                                  ? 'green'
                                  : inv.status.toLowerCase() === 'pending'
                                  ? 'blue'
                                  : inv.status.toLowerCase() === 'expired'
                                  ? 'yellow'
                                  : 'red'
                              }
                            />
                          </td>
                          <td className="px-4 py-2.5 text-gray-500">{formatDate(inv.expires_at)}</td>
                          <td className="px-4 py-2.5 text-right">
                            {inv.status.toLowerCase() === 'pending' ? (
                              <button
                                type="button"
                                onClick={() => handleRevokeInvitation(inv.id)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 bg-red-50 border border-red-200 text-red-700 hover:bg-red-100 rounded text-[11px] font-bold"
                              >
                                <Ban size={12} />
                                <span>Revoke</span>
                              </button>
                            ) : (
                              <span className="text-[11px] text-gray-400">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === 'residents' && (
          <div>
            <div className="mb-3 px-2">
              <h3 className="text-sm font-bold text-gray-800">Verified Barangay Residents</h3>
              <p className="text-xs text-gray-500">Approved citizen accounts with access to the public budget transparency portal.</p>
            </div>
            <Table
              columns={residentColumns}
              data={filteredUsers}
              loading={loading}
              searchPlaceholder="Search verified residents..."
              searchKeys={['full_name', 'username', 'contact', 'address']}
            />
          </div>
        )}
      </div>

      {/* Edit User Modal */}
      <Modal
        isOpen={editingUser !== null}
        onClose={() => setEditingUser(null)}
        title="Edit Account Details"
        size="md"
      >
        <form onSubmit={handleSubmit(onEditSubmit)} className="space-y-4">
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Full Name</label>
            <input
              type="text"
              {...register('full_name', { required: 'Name is required' })}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
            />
            {errors.full_name && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.full_name.message}</p>}
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Contact Number</label>
            <input
              type="text"
              {...register('contact')}
              placeholder="09XXXXXXXXX"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Email Address (for Email OTP)</label>
            <input
              type="email"
              {...register('email')}
              placeholder="official@pagawan.gov.ph"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Address</label>
            <input
              type="text"
              {...register('address')}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Change Password (leave blank to keep current)</label>
            <div className="relative">
              <input
                type={showEditPassword ? 'text' : 'password'}
                {...register('password')}
                placeholder="••••••"
                className="w-full pl-3 pr-10 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowEditPassword(p => !p)}
                className="absolute right-2.5 top-2 p-1 text-gray-400 hover:text-gray-700"
                title={showEditPassword ? 'Hide password' : 'Reveal password'}
              >
                {showEditPassword ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
          </div>

          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2.5 sm:gap-3 pt-4 border-t border-gray-150">
            <button
              type="button"
              onClick={() => setEditingUser(null)}
              className="w-full sm:w-auto px-4 py-2.5 border border-gray-300 rounded-lg text-xs font-bold text-gray-750 hover:bg-gray-50 focus:outline-none min-h-[40px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="w-full sm:w-auto px-4 py-2.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 focus:outline-none min-h-[40px]"
            >
              Save Changes
            </button>
          </div>
        </form>
      </Modal>

      {/* Reject Registration Confirmation Modal */}
      <Modal
        isOpen={rejectingUser !== null}
        onClose={() => setRejectingUser(null)}
        title="Reject Resident Registration"
        size="sm"
      >
        <div className="text-center p-2">
          <ShieldAlert className="w-12 h-12 text-red-500 mx-auto mb-3" />
          <h3 className="font-bold text-base text-gray-850 mb-1">Decline Registration?</h3>
          <p className="text-xs text-gray-600 mb-4 leading-relaxed">
            Are you sure you want to reject the application for <strong className="text-gray-900">{rejectingUser?.full_name}</strong> (@{rejectingUser?.username})?
            <br />
            Their application and uploaded valid ID will be permanently removed.
          </p>
          <div className="flex flex-col-reverse sm:flex-row justify-center gap-2.5">
            <button
              onClick={() => setRejectingUser(null)}
              className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 focus:outline-none min-h-[38px]"
            >
              No, Keep Pending
            </button>
            <button
              onClick={handleConfirmReject}
              className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-bold rounded-lg shadow-sm focus:outline-none min-h-[38px]"
            >
              Yes, Reject Registration
            </button>
          </div>
        </div>
      </Modal>

      {/* Suspend Resident Confirmation Modal */}
      <Modal
        isOpen={suspendTargetUser !== null}
        onClose={() => !actionBusy && setSuspendTargetUser(null)}
        title="Suspend Resident Account"
        size="sm"
      >
        <div className="text-center p-2">
          <AlertCircle className="w-12 h-12 text-amber-500 mx-auto mb-3" />
          <h3 className="font-bold text-base text-gray-850 mb-2">Suspend Resident Account?</h3>
          <p className="text-xs text-gray-700 mb-2">
            Resident Name: <strong className="text-gray-900">{suspendTargetUser?.full_name}</strong>
          </p>
          <p className="text-xs text-gray-600 mb-4 leading-relaxed">
            This will immediately log out the resident from all active sessions and temporarily block them from logging in until restored.
          </p>
          <div className="flex flex-col-reverse sm:flex-row justify-center gap-2.5">
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => setSuspendTargetUser(null)}
              className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 focus:outline-none min-h-[38px] disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={actionBusy}
              onClick={handleConfirmSuspend}
              className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-lg shadow-sm focus:outline-none min-h-[38px] disabled:opacity-50"
            >
              {actionBusy ? 'Suspending...' : 'Confirm Suspend'}
            </button>
          </div>
        </div>
      </Modal>

      {/* Restore Resident Confirmation Modal */}
      <Modal
        isOpen={restoreTargetUser !== null}
        onClose={() => !actionBusy && setRestoreTargetUser(null)}
        title="Restore Resident Account"
        size="sm"
      >
        <div className="text-center p-2">
          <UserCheck className="w-12 h-12 text-emerald-600 mx-auto mb-3" />
          <h3 className="font-bold text-base text-gray-850 mb-2">Restore Resident Account?</h3>
          <p className="text-xs text-gray-700 mb-2">
            Resident Name: <strong className="text-gray-900">{restoreTargetUser?.full_name}</strong>
          </p>
          <p className="text-xs text-gray-600 mb-4 leading-relaxed">
            This will restore the account status to Active. The resident will need to log in using their existing credentials.
          </p>
          <div className="flex flex-col-reverse sm:flex-row justify-center gap-2.5">
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => setRestoreTargetUser(null)}
              className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 focus:outline-none min-h-[38px] disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={actionBusy}
              onClick={handleConfirmRestore}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-lg shadow-sm focus:outline-none min-h-[38px] disabled:opacity-50"
            >
              {actionBusy ? 'Restoring...' : 'Confirm Restore'}
            </button>
          </div>
        </div>
      </Modal>

      {/* Delete Resident Confirmation Modal */}
      <Modal
        isOpen={deleteTargetUser !== null}
        onClose={() => !actionBusy && setDeleteTargetUser(null)}
        title="Delete Resident Account"
        size="sm"
      >
        <div className="text-center p-2">
          <Trash2 className="w-12 h-12 text-red-500 mx-auto mb-3" />
          <h3 className="font-bold text-base text-gray-850 mb-2">
            Are you sure you want to permanently delete this account?
          </h3>
          <p className="text-xs text-gray-700 mb-2">
            Resident Name: <strong className="text-gray-900">{deleteTargetUser?.full_name}</strong>
          </p>
          <p className="text-xs text-gray-600 mb-4 leading-relaxed">
            This action will permanently disable the account and prevent the Resident from logging in again.
          </p>
          <div className="flex flex-col-reverse sm:flex-row justify-center gap-2.5">
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => setDeleteTargetUser(null)}
              className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 focus:outline-none min-h-[38px] disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={actionBusy}
              onClick={handleDeleteResident}
              className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-bold rounded-lg shadow-sm focus:outline-none min-h-[38px] disabled:opacity-50"
            >
              {actionBusy ? 'Deleting...' : 'Confirm Delete'}
            </button>
          </div>
        </div>
      </Modal>

      {/* Creator Admin Invitation / Replacement Modal */}
      <Modal
        isOpen={inviteModal !== null}
        onClose={() => setInviteModal(null)}
        title={inviteModal ? `${inviteModal.mode === 'replace' ? 'Replace' : 'Invite'} ${inviteModal.roleLabel}` : 'Send Admin Invitation'}
        size="md"
      >
        <form onSubmit={handleInviteSubmit} className="space-y-4">
          {inviteModal?.mode === 'replace' && (
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900">
              Replacing an official will deactivate the current {inviteModal.roleLabel} account and invalidate its active sessions.
            </div>
          )}
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">
              Official Full Name
            </label>
            <input
              type="text"
              required
              value={inviteFullName}
              onChange={(e) => setInviteFullName(e.target.value)}
              placeholder="Enter official's full name"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
            />
          </div>
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">
              Official Email Address
            </label>
            <input
              type="email"
              required
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              placeholder="official@gmail.com"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
            />
          </div>
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">
              Invitation Expiration (Hours)
            </label>
            <input
              type="number"
              min={1}
              max={168}
              value={inviteExpiresHours}
              onChange={(e) => setInviteExpiresHours(Number(e.target.value) || 24)}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-primary"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setInviteModal(null)}
              className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={inviteSubmitting}
              className="px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 disabled:opacity-50"
            >
              {inviteSubmitting ? 'Sending...' : 'Send Invitation Email'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Valid ID Document Viewer Modal */}
      <Modal
        isOpen={viewingIdDoc !== null}
        onClose={closeValidIdViewer}
        title={viewingIdDoc ? `Uploaded Valid ID Document — ${viewingIdDoc.name}` : 'Uploaded Valid ID Document'}
        size="lg"
      >
        {viewingIdDoc && (
          <div className="flex flex-col items-center gap-4">
            {viewingIdDoc.isPdf ? (
              <iframe 
                src={viewingIdDoc.url} 
                title="Valid ID PDF" 
                className="w-full h-[60vh] border border-gray-300 rounded-lg"
              />
            ) : (
              <img 
                src={viewingIdDoc.url} 
                alt="Valid ID document" 
                className="w-full max-h-[70vh] object-contain rounded-lg border border-gray-200"
              />
            )}
            <a 
              href={viewingIdDoc.url} 
              target="_blank" 
              rel="noreferrer"
              className="text-xs font-bold text-brand-primary hover:underline"
            >
              Open ID in New Window
            </a>
          </div>
        )}
      </Modal>
    </div>
  );
};

export default Accounts;
