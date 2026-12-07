import React, { useState, useRef, useEffect } from 'react';
import { Menu, Bell, Check, BellOff } from 'lucide-react';
import { useNotifications } from '../hooks/useNotifications';
import { formatDateTimePH, PH_TIMEZONE } from '../utils/formatters';

interface HeaderProps {
  title: string;
  onMenuToggle: () => void;
}

export const Header: React.FC<HeaderProps> = ({ title, onMenuToggle }) => {
  const { notifications, unreadCount, markAsRead, markAllAsRead } = useNotifications();
  const [showDropdown, setShowDropdown] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Close notification dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setShowDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const today = new Date().toLocaleDateString('en-US', {
    timeZone: PH_TIMEZONE,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  return (
    <header className="sticky top-0 z-30 flex items-center justify-between px-3 sm:px-6 py-2.5 sm:py-4 bg-white border-b border-gray-200 shadow-sm">
      {/* Title & Mobile Toggle */}
      <div className="flex items-center gap-2 sm:gap-4 min-w-0">
        <button
          onClick={onMenuToggle}
          aria-label="Open Navigation Menu"
          className="p-2 -ml-1 rounded-lg text-gray-600 hover:bg-gray-100 lg:hidden focus:outline-none min-h-[44px] min-w-[44px] flex items-center justify-center"
        >
          <Menu size={24} />
        </button>
        <h2 className="text-base sm:text-xl font-bold text-gray-800 tracking-tight truncate max-w-[220px] sm:max-w-none">{title}</h2>
      </div>

      {/* Right widgets: Date and Notification Bell */}
      <div className="flex items-center gap-2 sm:gap-6 flex-shrink-0">
        <span className="hidden md:inline text-sm font-medium text-gray-500">{today}</span>
        
        {/* Notification Bell with Floating Dropdown */}
        <div className="relative" ref={dropdownRef}>
          <button
            onClick={() => setShowDropdown(!showDropdown)}
            aria-label="Notifications"
            className="relative p-2.5 text-gray-600 hover:bg-gray-100 rounded-full transition-all duration-200 focus:outline-none min-h-[44px] min-w-[44px] flex items-center justify-center"
          >
            <Bell size={20} />
            {unreadCount > 0 && (
              <span className="absolute top-1 right-1 flex items-center justify-center min-w-[18px] h-[18px] px-1 text-[10px] font-bold text-white bg-red-500 rounded-full border-2 border-white">
                {unreadCount}
              </span>
            )}
          </button>

          {showDropdown && (
            <div className="fixed sm:absolute left-4 right-4 sm:left-auto sm:right-0 mt-2 sm:mt-3 sm:w-80 bg-white rounded-xl shadow-2xl border border-gray-200 overflow-hidden z-50 max-h-[80vh] flex flex-col">
              {/* Dropdown Header */}
              <div className="flex items-center justify-between px-4 py-3 bg-emerald-550 border-b border-gray-150">
                <span className="font-bold text-sm text-brand-secondary">Notifications</span>
                {unreadCount > 0 && (
                  <button
                    onClick={markAllAsRead}
                    className="text-xs font-semibold text-brand-primary hover:underline focus:outline-none"
                  >
                    Mark all read
                  </button>
                )}
              </div>

              {/* Notification List */}
              <div className="max-h-72 overflow-y-auto">
                {notifications.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-8 text-gray-400">
                    <BellOff size={28} className="mb-2" />
                    <p className="text-xs">No notifications yet</p>
                  </div>
                ) : (
                  <div className="divide-y divide-gray-100">
                    {notifications.map((n) => (
                      <div
                        key={n.id}
                        className={`flex gap-3 p-4 hover:bg-gray-50 transition-colors ${
                          !n.is_read ? 'bg-emerald-50/40' : ''
                        }`}
                      >
                        <div className="flex-1">
                          <p className={`text-xs text-gray-700 ${!n.is_read ? 'font-semibold' : ''}`}>
                            {n.message}
                          </p>
                          <span className="text-[10px] text-gray-400 block mt-1">
                            {formatDateTimePH(n.created_at)}
                          </span>
                        </div>
                        {!n.is_read && (
                          <button
                            onClick={() => markAsRead(n.id)}
                            className="self-center p-1 hover:bg-emerald-100 rounded-full text-brand-primary transition-colors focus:outline-none"
                            title="Mark as read"
                          >
                            <Check size={14} />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
export default Header;
