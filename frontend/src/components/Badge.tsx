import React from 'react';

interface BadgeProps {
  text: string;
  variant?: 'green' | 'yellow' | 'red' | 'blue' | 'purple' | 'teal' | 'gray';
}

export const Badge: React.FC<BadgeProps> = ({ text, variant = 'gray' }) => {
  const baseClasses = 'inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold uppercase tracking-wider';
  
  const variantClasses = {
    green: 'bg-green-100 text-green-800 border border-green-200',
    yellow: 'bg-amber-100 text-amber-800 border border-amber-200',
    red: 'bg-red-100 text-red-800 border border-red-200',
    blue: 'bg-blue-100 text-blue-800 border border-blue-200',
    purple: 'bg-purple-100 text-purple-800 border border-purple-200',
    teal: 'bg-teal-100 text-teal-800 border border-teal-200',
    gray: 'bg-gray-100 text-gray-800 border border-gray-200'
  };

  return (
    <span className={`${baseClasses} ${variantClasses[variant]}`}>
      {text}
    </span>
  );
};

export default Badge;
