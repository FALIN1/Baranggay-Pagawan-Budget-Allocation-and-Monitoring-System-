import React from 'react';
import { NavLink } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { formatRoleLabel } from '../utils/formatters';
import pagawanSeal from '../assets/pagawan_seal.png';
import { 
  LayoutDashboard, 
  Wallet, 
  TrendingUp, 
  TrendingDown, 
  DollarSign, 
  FolderOpen, 
  ClipboardList, 
  Users, 
  ShieldAlert, 
  LogOut,
  X
} from 'lucide-react';

interface SidebarProps {
  isOpen: boolean;
  onClose: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({ isOpen, onClose }) => {
  const { user, logout } = useAuth();

  if (!user) return null;

  const isAdmin = ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'].includes(user.role);
  void isAdmin;

  // Define navigation items based on roles
  const navItems = [
    { to: '/admin/dashboard', label: 'Dashboard', icon: LayoutDashboard, roles: ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'] },
    { to: '/admin/budget', label: 'Budget Management', icon: Wallet, roles: ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'] },
    { to: '/admin/income', label: 'Income Records', icon: TrendingUp, roles: ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'] },
    { to: '/admin/expenditures', label: 'Expenditures', icon: TrendingDown, roles: ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'] },
    { to: '/admin/funds', label: 'Fund Status', icon: DollarSign, roles: ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'] },
    { to: '/admin/documents', label: 'Documents', icon: FolderOpen, roles: ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'] },
    { to: '/admin/reports', label: 'Reports', icon: ClipboardList, roles: ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'] },
    { to: '/admin/accounts', label: 'Account Management', icon: Users, roles: ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'] },
    { to: '/admin/audit', label: 'Audit Log', icon: ShieldAlert, roles: ['creator', 'barangay_captain'] },
  ];

  const allowedNavItems = navItems.filter(item => item.roles.includes(user.role));

  return (
    <>
      {/* Sidebar Overlay on mobile */}
      {isOpen && (
        <div 
          className="fixed inset-0 z-40 bg-black bg-opacity-50 lg:hidden"
          onClick={onClose}
        />
      )}

      <aside className={`
        fixed inset-y-0 left-0 z-50 flex flex-col w-72 bg-brand-secondary text-white transform transition-transform duration-300 ease-in-out
        lg:static lg:translate-x-0
        ${isOpen ? 'translate-x-0' : '-translate-x-full'}
      `}>
        {/* Sidebar Header with Barangay Seal */}
        <div className="flex flex-col items-center pt-5 pb-4 px-4 border-b border-emerald-950 relative">
          {/* Close button on mobile */}
          <button 
            onClick={onClose}
            className="absolute top-3 right-3 p-2 min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg text-emerald-300 hover:text-white hover:bg-emerald-900 lg:hidden"
            title="Close navigation menu"
          >
            <X size={22} />
          </button>

          <div className="w-40 h-40 lg:w-44 lg:h-44 rounded-full border-2 border-emerald-700 bg-black overflow-hidden mb-3 shadow-lg flex-shrink-0">
            <img 
              src={pagawanSeal} 
              alt="Barangay Pagawan Seal" 
              className="w-full h-full object-cover scale-[1.03] block"
            />
          </div>
          <div className="text-center">
            <h1 className="font-bold text-base leading-tight tracking-wider uppercase">PAGAWAN</h1>
            <p className="text-[10px] text-emerald-300 tracking-wider font-semibold uppercase mt-0.5">Budget Allocation & Monitoring</p>
          </div>
        </div>

        {/* Navigation Links */}
        <nav className="flex-1 px-4 py-6 space-y-1 overflow-y-auto">
          {allowedNavItems.map(item => (
            <NavLink
              key={item.to}
              to={item.to}
              onClick={() => {
                if (window.innerWidth < 1024) onClose();
              }}
              className={({ isActive }) => `
                flex items-center gap-4 px-4 py-3 rounded-lg text-sm font-medium transition-all duration-200
                ${isActive 
                  ? 'bg-brand-primary text-white shadow-md shadow-emerald-900' 
                  : 'text-emerald-100 hover:bg-emerald-900 hover:text-white'}
              `}
            >
              <item.icon size={20} />
              <span>{item.label}</span>
            </NavLink>
          ))}
        </nav>

        {/* User Info & Logout at bottom */}
        <div className="p-4 border-t border-emerald-950 bg-emerald-950/40">
          <div className="flex items-center gap-3 px-2 py-3 mb-3">
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold truncate text-white">{user.full_name}</p>
              <p className="text-xs text-emerald-300 truncate">{formatRoleLabel(user.role)}</p>
            </div>
          </div>
          <button
            onClick={logout}
            className="flex items-center justify-center gap-2 w-full px-4 py-2.5 bg-red-900 hover:bg-red-800 text-white text-sm font-medium rounded-lg transition-colors duration-200"
          >
            <LogOut size={16} />
            <span>Logout</span>
          </button>
        </div>
      </aside>
    </>
  );
};
export default Sidebar;
