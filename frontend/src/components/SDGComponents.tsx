import React, { useState } from 'react';
import { Check, Search, Target } from 'lucide-react';
import { UN_SDGS, getSdgMeta, BudgetItemWithSDGs } from '../utils/sdgs';
import { formatCurrency, formatImplementationStatus, getImplementationBadgeVariant } from '../utils/formatters';
import Modal from './Modal';
import Badge from './Badge';

interface SDGBadgesProps {
  sdgIds?: number[];
  sdgs?: Array<{ id: number; number: number; name: string; color: string }>;
  compact?: boolean;
  onSelectSdg?: (sdgId: number) => void;
  emptyText?: string;
}

export const SDGBadges: React.FC<SDGBadgesProps> = ({
  sdgIds,
  sdgs,
  compact = true,
  onSelectSdg,
  emptyText = 'No SDG aligned'
}) => {
  const resolvedIds = (sdgs && sdgs.length > 0 ? sdgs.map(s => s.id) : sdgIds || []).slice().sort((a, b) => a - b);

  if (resolvedIds.length === 0) {
    return <span className="text-[11px] text-gray-400 italic">{emptyText}</span>;
  }

  return (
    <div className="flex flex-wrap gap-1.5">
      {resolvedIds.map(id => {
        const meta = getSdgMeta(id);
        if (!meta) return null;
        const Icon = meta.icon;
        const textColor = meta.textColor || '#FFFFFF';

        const content = (
          <>
            <Icon size={compact ? 11 : 13} className="flex-shrink-0" />
            <span>
              {compact ? `SDG ${meta.number}` : `SDG ${meta.number} – ${meta.name}`}
            </span>
          </>
        );

        const commonStyle = {
          backgroundColor: meta.color,
          color: textColor
        };

        if (onSelectSdg) {
          return (
            <button
              key={meta.id}
              type="button"
              onClick={() => onSelectSdg(meta.id)}
              title={`Filter by SDG ${meta.number} – ${meta.name}`}
              style={commonStyle}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold shadow-xs hover:opacity-90 transition-opacity focus:outline-none"
            >
              {content}
            </button>
          );
        }

        return (
          <span
            key={meta.id}
            title={`SDG ${meta.number} – ${meta.name}`}
            style={commonStyle}
            className={`inline-flex items-center gap-1 rounded-full font-bold shadow-xs ${
              compact ? 'px-2 py-0.5 text-[10px]' : 'px-2.5 py-1 text-xs'
            }`}
          >
            {content}
          </span>
        );
      })}
    </div>
  );
};

interface SDGPickerProps {
  selectedIds: number[];
  onChange: (nextIds: number[]) => void;
  compact?: boolean;
}

export const SDGPicker: React.FC<SDGPickerProps> = ({
  selectedIds,
  onChange,
  compact = false
}) => {
  const [searchTerm, setSearchTerm] = useState('');

  const toggleId = (id: number) => {
    if (selectedIds.includes(id)) {
      onChange(selectedIds.filter(item => item !== id));
    } else {
      onChange([...selectedIds, id].sort((a, b) => a - b));
    }
  };

  const filtered = UN_SDGS.filter(sdg => {
    if (!searchTerm.trim()) return true;
    const q = searchTerm.toLowerCase();
    return sdg.name.toLowerCase().includes(q) || `sdg ${sdg.number}`.includes(q) || String(sdg.number) === q.trim();
  });

  return (
    <div className="space-y-2.5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="relative flex-1">
          <Search size={14} className="absolute left-2.5 top-2.5 text-gray-400" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search 17 UN SDGs (e.g. Health, Education, 9)..."
            className="w-full pl-8 pr-3 py-1.5 border border-gray-300 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-brand-primary bg-white"
          />
        </div>
        <div className="flex items-center gap-2 text-[11px]">
          <span className="font-semibold text-gray-500">
            {selectedIds.length} selected (optional)
          </span>
          {selectedIds.length > 0 && (
            <button
              type="button"
              onClick={() => onChange([])}
              className="px-2 py-1 text-red-600 hover:bg-red-50 rounded font-bold border border-red-200"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      <div className={`grid grid-cols-1 ${compact ? 'sm:grid-cols-2' : 'sm:grid-cols-2 lg:grid-cols-3'} gap-2 max-h-72 overflow-y-auto p-1`}>
        {filtered.map(sdg => {
          const isSelected = selectedIds.includes(sdg.id);
          const Icon = sdg.icon;
          const badgeTextColor = sdg.textColor || '#FFFFFF';

          return (
            <button
              key={sdg.id}
              type="button"
              onClick={() => toggleId(sdg.id)}
              className={`flex items-center gap-2.5 p-2 rounded-lg border text-left transition-all focus:outline-none ${
                isSelected
                  ? 'border-brand-primary bg-emerald-50/70 ring-1 ring-brand-primary shadow-xs'
                  : 'border-gray-200 bg-white hover:bg-gray-50'
              }`}
            >
              <span
                style={{ backgroundColor: sdg.color, color: badgeTextColor }}
                className="w-8 h-8 rounded-md flex items-center justify-center flex-shrink-0 shadow-xs"
              >
                <Icon size={16} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[10px] font-extrabold uppercase tracking-wider text-gray-500">
                  SDG {sdg.number}
                </p>
                <p className="text-xs font-bold text-gray-800 leading-tight truncate" title={sdg.name}>
                  {sdg.name}
                </p>
              </div>
              <span
                className={`w-4 h-4 rounded flex items-center justify-center border flex-shrink-0 ${
                  isSelected ? 'bg-brand-primary border-brand-primary text-white' : 'border-gray-300 bg-white'
                }`}
              >
                {isSelected && <Check size={11} strokeWidth={3} />}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

interface ProjectDetailsModalProps {
  project: BudgetItemWithSDGs | null;
  onClose: () => void;
}

export const ProjectDetailsModal: React.FC<ProjectDetailsModalProps> = ({ project, onClose }) => {
  const statusVariantMap: Record<string, 'blue' | 'yellow' | 'green' | 'gray'> = {
    pending_documents: 'yellow',
    planned: 'blue',
    ongoing: 'yellow',
    completed: 'green'
  };

  return (
    <Modal
      isOpen={project !== null}
      onClose={onClose}
      title={project ? `Project Details — ${project.title}` : 'Project Details'}
      size="lg"
    >
      {project && (
        <div className="space-y-5">
          <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2 border-b border-gray-100 pb-3">
              <div>
                <span className="text-[10px] font-bold uppercase tracking-wider text-gray-400">
                  Fiscal Year {project.aip_year} • {project.funding_source || 'General Fund'}
                </span>
              </div>
              <Badge
                text={formatImplementationStatus(project.status)}
                variant={getImplementationBadgeVariant(project.status)}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="p-3 bg-gray-50 rounded-lg border border-gray-100">
                <span className="block text-[10px] font-bold uppercase text-gray-400">AIP Reference Code</span>
                <span className="font-mono font-bold text-gray-800 mt-0.5 block">
                  {project.aip_reference_code || '—'}
                </span>
              </div>
              <div className="p-3 bg-gray-50 rounded-lg border border-gray-100">
                <span className="block text-[10px] font-bold uppercase text-gray-400">Project Title</span>
                <span className="font-bold text-gray-900 mt-0.5 block">{project.title}</span>
              </div>
              <div className="p-3 bg-gray-50 rounded-lg border border-gray-100">
                <span className="block text-[10px] font-bold uppercase text-gray-400">Department</span>
                <span className="font-bold text-gray-800 mt-0.5 block">{project.department}</span>
              </div>
              <div className="p-3 bg-gray-50 rounded-lg border border-gray-100">
                <span className="block text-[10px] font-bold uppercase text-gray-400">Category</span>
                <span className="font-bold text-gray-800 mt-0.5 block">{project.category}</span>
              </div>
              <div className="p-3 bg-emerald-50/70 rounded-lg border border-emerald-200">
                <span className="block text-[10px] font-bold uppercase text-emerald-700">Allocated Budget</span>
                <span className="text-base font-extrabold text-brand-primary mt-0.5 block">
                  {formatCurrency(project.allocated_amount)}
                </span>
              </div>
              <div className="p-3 bg-gray-50 rounded-lg border border-gray-100">
                <span className="block text-[10px] font-bold uppercase text-gray-400">Funding Source</span>
                <span className="font-bold text-gray-800 mt-0.5 block">{project.funding_source || 'General Fund'}</span>
              </div>
            </div>
          </div>

          {/* Aligned SDGs Section */}
          <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 space-y-3">
            <div className="flex items-center gap-2">
              <Target size={16} className="text-brand-primary" />
              <h4 className="text-xs font-bold uppercase tracking-wider text-gray-700">
                Aligned SDG
              </h4>
            </div>

            {(!project.sdgs || project.sdgs.length === 0) && (!project.sdg_ids || project.sdg_ids.length === 0) ? (
              <p className="text-xs text-gray-500 italic bg-gray-50 p-3 rounded-lg border border-dashed border-gray-200">
                No specific Sustainable Development Goal aligned (optional).
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {(project.sdgs && project.sdgs.length > 0
                  ? project.sdgs.map(s => s.id)
                  : project.sdg_ids || []
                )
                  .slice()
                  .sort((a, b) => a - b)
                  .map(id => {
                    const meta = getSdgMeta(id);
                    if (!meta) return null;
                    const Icon = meta.icon;
                    const badgeTextColor = meta.textColor || '#FFFFFF';

                    return (
                      <div
                        key={meta.id}
                        className="flex items-center gap-3 p-2.5 rounded-xl border border-gray-200 bg-gray-50/70"
                      >
                        <span
                          style={{ backgroundColor: meta.color, color: badgeTextColor }}
                          className="w-10 h-10 rounded-lg flex items-center justify-center flex-shrink-0 shadow-xs"
                        >
                          <Icon size={20} />
                        </span>
                        <div className="min-w-0">
                          <p className="text-xs font-extrabold text-gray-900">
                            SDG {meta.number} – {meta.name}
                          </p>
                          <p className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider">
                            United Nations Global Goal {meta.number}
                          </p>
                        </div>
                      </div>
                    );
                  })}
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
};
