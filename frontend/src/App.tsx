import React, { useState } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, Outlet } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import Login from './pages/Login';
import Register from './pages/Register';
import CreatorSetup from './pages/CreatorSetup';
import AcceptInvitation from './pages/AcceptInvitation';
import Dashboard from './pages/Dashboard';
import Budget from './pages/Budget';
import Income from './pages/Income';
import Expenditures from './pages/Expenditures';
import Funds from './pages/Funds';
import Documents from './pages/Documents';
import Reports from './pages/Reports';
import Accounts from './pages/Accounts';
import AuditLog from './pages/AuditLog';
import ResidentPortal from './pages/ResidentPortal';
import Sidebar from './components/Sidebar';
import Header from './components/Header';

// Protected Route for Citizens
const CitizenRoute: React.FC = () => {
  const { isAuthenticated, user, isLoading } = useAuth();

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-brand-bg">
        <div className="w-10 h-10 border-4 border-brand-primary border-t-transparent rounded-full animate-spin"></div>
      </div>
    );
  }

  if (!isAuthenticated || !user) {
    return <Navigate to="/login" replace />;
  }

  if (user.role !== 'resident') {
    return <Navigate to="/admin/dashboard" replace />;
  }

  return <Outlet />;
};

// Protected Layout Route for Admin roles
const AdminLayout: React.FC = () => {
  const { isAuthenticated, user, isLoading } = useAuth();
  const [sidebarOpen, setSidebarOpen] = useState(false);

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-brand-bg">
        <div className="w-10 h-10 border-4 border-brand-primary border-t-transparent rounded-full animate-spin"></div>
      </div>
    );
  }

  if (!isAuthenticated || !user) {
    return <Navigate to="/login" replace />;
  }

  if (user.role === 'resident') {
    return <Navigate to="/portal" replace />;
  }

  // Set header page title based on URL pathname
  const getPageTitle = () => {
    const path = window.location.pathname;
    if (path.includes('/dashboard')) return 'Dashboard Analytics';
    if (path.includes('/budget')) return 'Annual Investment Program (AIP)';
    if (path.includes('/income')) return 'Income & Receipts Ledger';
    if (path.includes('/expenditures')) return 'Disbursement Management';
    if (path.includes('/funds')) return 'Fund Balance Status';
    if (path.includes('/documents')) return 'Document Repository';
    if (path.includes('/reports')) return 'Financial Reports';
    if (path.includes('/accounts')) return 'Account Management';
    if (path.includes('/audit')) return 'Security Audit Log';
    return 'Barangay Budget System';
  };

  return (
    <div className="flex h-screen bg-brand-bg overflow-hidden">
      {/* Sidebar Component */}
      <Sidebar isOpen={sidebarOpen} onClose={() => setSidebarOpen(false)} />

      {/* Main Container */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        {/* Header Component */}
        <Header title={getPageTitle()} onMenuToggle={() => setSidebarOpen(true)} />
        
        {/* Screen Scrollable View */}
        <main className="flex-1 overflow-y-auto px-3 py-4 sm:px-6 sm:py-8 scroll-touch">
          <div className="max-w-7xl mx-auto">
            <Outlet />
          </div>
        </main>
      </div>
    </div>
  );
};

// Role Access Control Gate inside Admin Layout
interface RoleRouteProps {
  allowedRoles: string[];
}

const RoleGate: React.FC<RoleRouteProps> = ({ allowedRoles }) => {
  const { user } = useAuth();

  if (!user || !allowedRoles.includes(user.role)) {
    return (
      <div className="bg-white p-8 rounded-xl border border-gray-200 text-center max-w-md mx-auto mt-12 shadow-sm">
        <h2 className="text-lg font-bold text-red-655 text-red-600 mb-2">Access Restrained</h2>
        <p className="text-sm text-gray-500 mb-4">You do not possess the required government role credentials to access this administrative system module.</p>
        <Navigate to="/admin/dashboard" replace />
      </div>
    );
  }

  return <Outlet />;
};

export const App: React.FC = () => {
  return (
    <Router>
      <AuthProvider>
        <Routes>
          {/* Public Authentication Screens */}
          <Route path="/login" element={<Login />} />
          <Route path="/register" element={<Register />} />
          <Route path="/creator-setup" element={<CreatorSetup />} />
          <Route path="/accept-invitation" element={<AcceptInvitation />} />

          {/* Citizen Resident Portal */}
          <Route element={<CitizenRoute />}>
            <Route path="/portal" element={<ResidentPortal />} />
          </Route>

          {/* Admin Dashboard Protected Routes */}
          <Route element={<AdminLayout />}>
            {/* General admin access */}
            <Route path="/admin/dashboard" element={<Dashboard />} />
            <Route path="/admin/budget" element={<Budget />} />
            <Route path="/admin/income" element={<Income />} />
            <Route path="/admin/expenditures" element={<Expenditures />} />
            <Route path="/admin/funds" element={<Funds />} />
            <Route path="/admin/documents" element={<Documents />} />
            <Route path="/admin/reports" element={<Reports />} />

            {/* Admin account management (Creator, Barangay Captain, Barangay Treasurer, Barangay Secretary) */}
            <Route element={<RoleGate allowedRoles={['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary']} />}>
              <Route path="/admin/accounts" element={<Accounts />} />
            </Route>

            {/* Creator & Barangay Captain audit logs */}
            <Route element={<RoleGate allowedRoles={['creator', 'barangay_captain']} />}>
              <Route path="/admin/audit" element={<AuditLog />} />
            </Route>
          </Route>

          {/* Redirect rule */}
          <Route path="*" element={<Navigate to="/login" replace />} />
        </Routes>
      </AuthProvider>
    </Router>
  );
};

export default App;
