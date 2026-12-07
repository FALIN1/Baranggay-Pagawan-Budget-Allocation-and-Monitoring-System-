import React, { useState, useEffect } from 'react';
import { useForm } from 'react-hook-form';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { User } from '../types';
import { formatDate, formatRoleLabel } from '../utils/formatters';
import Table from '../components/Table';
import Modal from '../components/Modal';
import Badge from '../components/Badge';
import { Check, X, ShieldAlert, Edit2, Trash2, Eye, EyeOff, ShieldCheck, UserCheck, AlertCircle } from 'lucide-react';

export const Accounts: React.FC = () => {
  const { user: currentUser } = useAuth();
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);

  // Tab State: Only 3 dedicated tabs (No "All Accounts")
  const [activeTab, setActiveTab] = useState<'pending' | 'residents' | 'admins'>('pending');

  // Modals & Feedback
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [rejectingUser, setRejectingUser] = useState<User | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);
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

  const fetchUsers = async () => {
    setLoading(true);
    try {
      const res = await api.get('/users');
      setUsers(res.data);
    } catch (err) {
      console.error('Failed to load accounts:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchUsers();
  }, []);

  // Counts
  const pendingCount = users.filter(u => u.status === 'pending').length;
  const residentsCount = users.filter(u => u.role === 'resident' && u.status !== 'pending').length;
  const adminsCount = users.filter(u => ['captain', 'treasurer', 'secretary'].includes(u.role)).length;

  // Set default active tab based on pending accounts
  useEffect(() => {
    if (!loading && users.length > 0) {
      if (pendingCount > 0) {
        setActiveTab('pending');
      } else {
        setActiveTab('admins');
      }
    }
  }, [loading]);

  // Strictly segregated accounts based on active tab
  const filteredUsers = React.useMemo(() => {
    switch (activeTab) {
      case 'pending':
        return users.filter(u => u.status === 'pending');
      case 'residents':
        return users.filter(u => u.role === 'resident' && u.status !== 'pending');
      case 'admins':
        return users.filter(u => ['captain', 'treasurer', 'secretary'].includes(u.role));
      default:
        return [];
    }
  }, [users, activeTab]);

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

  // Toggle resident suspension
  const handleToggleSuspend = async (id: number) => {
    try {
      const res = await api.put(`/users/${id}/suspend`);
      setStatusMessage({ type: 'success', text: res.data?.message || 'Updated account status.' });
      fetchUsers();
      setTimeout(() => setStatusMessage(null), 5000);
    } catch (err: any) {
      setStatusMessage({ type: 'error', text: err.response?.data?.message || 'Failed to change suspension state.' });
    }
  };

  // Delete resident account
  const handleDeleteResident = async () => {
    if (!deleteConfirmId) return;
    try {
      const res = await api.delete(`/users/${deleteConfirmId}`);
      setStatusMessage({ type: 'success', text: res.data?.message || 'Resident account deleted successfully.' });
      setDeleteConfirmId(null);
      fetchUsers();
      setTimeout(() => setStatusMessage(null), 5000);
    } catch (err: any) {
      setStatusMessage({ type: 'error', text: err.response?.data?.message || 'Failed to delete resident.' });
      setDeleteConfirmId(null);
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
      case 'captain': return 'purple';
      case 'treasurer': return 'blue';
      case 'secretary': return 'teal';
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
      render: (row: User) => (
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
      )
    }
  ];

  // Columns for Residents Tab
  const residentColumns = [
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
      header: 'Status',
      accessor: 'status',
      render: (row: User) => (
        <Badge text={row.status.toUpperCase()} variant={getStatusVariant(row.status)} />
      )
    },
    {
      header: 'Contact',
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
      header: 'Joined Date',
      accessor: 'created_at',
      render: (row: User) => formatDate(row.created_at)
    },
    {
      header: 'Actions',
      render: (row: User) => (
        <div className="flex items-center gap-2">
          {/* Edit */}
          <button
            onClick={() => handleEditClick(row)}
            className="p-1.5 bg-gray-50 border border-gray-250 text-blue-600 hover:bg-blue-50 rounded-lg focus:outline-none"
            title="Edit details"
          >
            <Edit2 size={15} />
          </button>

          {/* Suspend / Unsuspend */}
          <button
            onClick={() => handleToggleSuspend(row.id)}
            className={`px-2.5 py-1 text-xs font-bold rounded-lg border transition-colors focus:outline-none ${
              row.status === 'suspended'
                ? 'bg-emerald-50 text-emerald-700 border-emerald-300 hover:bg-emerald-100'
                : 'bg-amber-50 text-amber-700 border-amber-300 hover:bg-amber-100'
            }`}
            title={row.status === 'suspended' ? 'Unsuspend resident' : 'Suspend resident access'}
          >
            {row.status === 'suspended' ? 'UNSUSPEND' : 'SUSPEND'}
          </button>

          {/* Delete */}
          <button
            onClick={() => setDeleteConfirmId(row.id)}
            className="p-1.5 bg-gray-50 border border-gray-250 text-red-600 hover:bg-red-50 rounded-lg focus:outline-none"
            title="Permanently delete resident account"
          >
            <Trash2 size={15} />
          </button>
        </div>
      )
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
            {adminsCount}
          </span>
        </button>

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
              <h3 className="text-sm font-bold text-gray-800">Authorized Officials & Administrators</h3>
              <p className="text-xs text-gray-500">Permanent administrator accounts for Barangay Pagawan (Barangay Captain, Barangay Treasurer, Barangay Secretary).</p>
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

      {/* Delete Resident Confirmation Modal */}
      <Modal
        isOpen={deleteConfirmId !== null}
        onClose={() => setDeleteConfirmId(null)}
        title="Delete Resident Account"
        size="sm"
      >
        <div className="text-center p-2">
          <Trash2 className="w-12 h-12 text-red-500 mx-auto mb-3" />
          <h3 className="font-bold text-base text-gray-850 mb-1">Delete Account?</h3>
          <p className="text-xs text-gray-600 mb-4 leading-relaxed">
            Are you sure you want to permanently delete this resident account? The resident will immediately lose access to the portal.
          </p>
          <div className="flex flex-col-reverse sm:flex-row justify-center gap-2.5">
            <button
              onClick={() => setDeleteConfirmId(null)}
              className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 focus:outline-none min-h-[38px]"
            >
              Cancel
            </button>
            <button
              onClick={handleDeleteResident}
              className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-bold rounded-lg shadow-sm focus:outline-none min-h-[38px]"
            >
              Yes, Delete
            </button>
          </div>
        </div>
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
