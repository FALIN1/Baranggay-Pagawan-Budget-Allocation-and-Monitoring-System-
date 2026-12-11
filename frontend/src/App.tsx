import React, { useState, Suspense, lazy } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, Outlet } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import Sidebar from './components/Sidebar';
import Header from './components/Header';

const Login = lazy(() => import('./pages/Login'));
const Register = lazy(() => import('./pages/Register'));
const CreatorSetup = lazy(() => import('./pages/CreatorSetup'));
const AcceptInvitation = lazy(() => import('./pages/AcceptInvitation'));
const Dashboard = lazy(() => import('./pages/Dashboard'));
const Budget = lazy(() => import('./pages/Budget'));
const Income = lazy(() => import('./pages/Income'));
const Expenditures = lazy(() => import('./pages/Expenditures'));
const Funds = lazy(() => import('./pages/Funds'));
const Documents = lazy(() => import('./pages/Documents'));
const Reports = lazy(() => import('./pages/Reports'));
const Accounts = lazy(() => import('./pages/Accounts'));
const AuditLog = lazy(() => import('./pages/AuditLog'));
const ResidentPortal = lazy(() => import('./pages/ResidentPortal'));

const PageLoader: React.FC = () => (
  <div className="min-h-[60vh] flex items-center justify-center">
    <div className="w-9 h-9 border-4 border-brand-primary border-t-transparent rounded-full animate-spin" />
  </div>
);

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
        <Suspense fallback={<PageLoader />}>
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
            {/* General official access */}
            <Route path="/admin/dashboard" element={<Dashboard />} />
            <Route path="/admin/budget" element={<Budget />} />
            <Route path="/admin/documents" element={<Documents />} />
            <Route path="/admin/reports" element={<Reports />} />

            {/* Financial monitoring & operations (Creator, Barangay Captain, Barangay Treasurer) */}
            <Route element={<RoleGate allowedRoles={['creator', 'barangay_captain', 'barangay_treasurer']} />}>
              <Route path="/admin/income" element={<Income />} />
              <Route path="/admin/expenditures" element={<Expenditures />} />
              <Route path="/admin/funds" element={<Funds />} />
            </Route>

            {/* Account management (Creator, Barangay Captain, Barangay Secretary) */}
            <Route element={<RoleGate allowedRoles={['creator', 'barangay_captain', 'barangay_secretary']} />}>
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
        </Suspense>
      </AuthProvider>
    </Router>
  );
};

export default App;
