import React, { useState, useEffect, useMemo } from 'react';
import { useForm } from 'react-hook-form';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { FundStatus } from '../types';
import { formatCurrency, formatDate, parseMoneyInput, validateMoneyInput } from '../utils/formatters';
import { buildCacheKey, getCachedEntry, setCachedEntry, invalidateYear, invalidateModule } from '../utils/aipCache';
import { DEFAULT_FISCAL_YEAR, FALLBACK_FISCAL_YEARS, normalizeFiscalYears } from '../utils/fiscalYears';
import Modal from '../components/Modal';
import Badge from '../components/Badge';
import {
  Edit2,
  Trash2,
  ShieldAlert,
  Calendar,
  ArrowLeft,
  ChevronRight,
  FolderOpen,
  PlusCircle
} from 'lucide-react';

const FUND_TYPES = [
  'General Fund',
  '20% BDF',
  'BDRRMF 5%',
  'SK Fund 10%',
  'IRA',
  'SEF',
  'Special Fund',
  'National Program',
  'Local Fund'
];

type EnrichedFund = Omit<FundStatus, 'funding_type'> & {
  funding_type: string;
  opening_balance?: number;
  received_amount?: number;
  released_amount?: number;
  pending_obligated?: number;
  unobligated_cash?: number;
  proposed_aip_allocated?: number;
  approved_aip_allocated?: number;
  aip_allocated?: number;
  aip_project_count?: number;
  unallocated_balance?: number;
  unfunded_aip_gap?: number;
  is_over_allocated?: boolean;
};

interface YearBoxSummary {
  year: number;
  funds: EnrichedFund[];
  totalFundAmount: number;
  totalReceived: number;
  totalReleased: number;
  totalAvailable: number;
  totalUsed: number;
  totalAipAllocated: number;
  totalAipProjects: number;
  totalUnallocated: number;
  hasOverAllocation: boolean;
}

export const Funds: React.FC = () => {
  const { user } = useAuth();
  const [allFunds, setAllFunds] = useState<EnrichedFund[]>([]);
  const [loading, setLoading] = useState(true);

  // Selected Fiscal Year Box (defaults to 2025 when available; '' = all Fiscal Year Boxes)
  const [selectedYear, setSelectedYear] = useState(String(DEFAULT_FISCAL_YEAR));
  const [availableYears, setAvailableYears] = useState<number[]>(FALLBACK_FISCAL_YEARS);

  // Modals
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingFund, setEditingFund] = useState<EnrichedFund | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);
  const [isReleaseModalOpen, setIsReleaseModalOpen] = useState(false);
  const [releaseForm, setReleaseForm] = useState({
    funding_source: 'General Fund',
    fiscal_year: DEFAULT_FISCAL_YEAR,
    amount: '',
    release_date: new Date().toISOString().slice(0, 10),
    reference_number: '',
    remarks: ''
  });
  const [releaseBusy, setReleaseBusy] = useState(false);

  const isAdmin = ['creator', 'barangay_treasurer'].includes(user?.role || '');

  const { register, handleSubmit, setValue, formState: { errors } } = useForm({
    defaultValues: {
      fund_name: '',
      funding_type: 'General Fund',
      total_amount: 0,
      available_amount: 0,
      fiscal_year: DEFAULT_FISCAL_YEAR
    }
  });

  const fetchFunds = async (forceRefresh = false) => {
    const cacheKey = buildCacheKey('funds', 'all', 'list');
    const cached = !forceRefresh ? getCachedEntry<EnrichedFund[]>(cacheKey) : null;
    if (cached) {
      setAllFunds(cached.data);
      const boxYears = normalizeFiscalYears((cached.data || []).map((f: EnrichedFund) => Number(f.fiscal_year)).filter(Boolean));
      if (boxYears.length > 0) {
        setAvailableYears(boxYears);
        if (selectedYear === String(DEFAULT_FISCAL_YEAR) && !boxYears.includes(DEFAULT_FISCAL_YEAR)) {
          setSelectedYear('');
        }
      }
      setLoading(false);
      if (cached.isFresh) return;
    } else {
      setLoading(true);
    }

    try {
      const [res, yrsRes] = await Promise.all([
        api.get('/funds'),
        api.get('/income/eligible-years').catch(() => ({ data: [] }))
      ]);
      setAllFunds(res.data);
      setCachedEntry(cacheKey, res.data, 'funds', 'all');
      const boxYears = normalizeFiscalYears((res.data || []).map((f: EnrichedFund) => Number(f.fiscal_year)).filter(Boolean));
      if (Array.isArray(yrsRes.data) && yrsRes.data.length > 0) {
        setAvailableYears(normalizeFiscalYears(yrsRes.data));
      } else if (boxYears.length > 0) {
        setAvailableYears(boxYears);
      }
      if (boxYears.length > 0 && selectedYear === String(DEFAULT_FISCAL_YEAR) && !boxYears.includes(DEFAULT_FISCAL_YEAR)) {
        setSelectedYear('');
      }
    } catch (err) {
      console.error('Failed to fetch funds:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchFunds();
  }, []);

  // Group all funds cleanly by Fiscal Year (descending)
  const yearBoxes: YearBoxSummary[] = useMemo(() => {
    const map = new Map<number, EnrichedFund[]>();
    for (const f of allFunds) {
      const yr = Number(f.fiscal_year) || new Date().getFullYear();
      if (!map.has(yr)) map.set(yr, []);
      map.get(yr)!.push(f);
    }

    return Array.from(map.entries())
      .sort((a, b) => b[0] - a[0])
      .map(([year, yearFunds]) => {
        const totalFundAmount = Math.round(yearFunds.reduce((s, f) => s + Number(f.total_amount || 0), 0) * 100) / 100;
        const totalReceived = Math.round(yearFunds.reduce((s, f) => s + Number(f.received_amount || 0), 0) * 100) / 100;
        const totalReleased = Math.round(yearFunds.reduce((s, f) => s + Number(f.released_amount || 0), 0) * 100) / 100;
        const totalAvailable = Math.round(yearFunds.reduce((s, f) => s + Number(f.available_amount || 0), 0) * 100) / 100;
        const totalUsed = Math.round(yearFunds.reduce((s, f) => s + Number(f.used_amount || 0), 0) * 100) / 100;
        const totalAipAllocated = Math.round(yearFunds.reduce((s, f) => s + Number(f.aip_allocated || 0), 0) * 100) / 100;
        const totalAipProjects = yearFunds.reduce((s, f) => s + Number(f.aip_project_count || 0), 0);
        const rawUnallocated = Math.round((totalFundAmount - totalAipAllocated) * 100) / 100;
        const totalUnallocated = Object.is(rawUnallocated, -0) ? 0 : rawUnallocated;
        const hasOverAllocation = totalUnallocated < 0;

        return {
          year,
          funds: yearFunds,
          totalFundAmount,
          totalReceived,
          totalReleased,
          totalAvailable,
          totalUsed,
          totalAipAllocated,
          totalAipProjects,
          totalUnallocated,
          hasOverAllocation
        };
      });
  }, [allFunds]);

  const activeYearNumber = selectedYear ? parseInt(selectedYear, 10) : null;

  const visibleFunds = useMemo(() => {
    if (!activeYearNumber) return [];
    return allFunds.filter(f => Number(f.fiscal_year) === activeYearNumber);
  }, [allFunds, activeYearNumber]);

  const handleEditClick = (fund: EnrichedFund) => {
    setEditingFund(fund);
    setValue('fund_name', fund.fund_name);
    setValue('funding_type', fund.funding_type as any);
    setValue('total_amount', fund.total_amount);
    setValue('available_amount', fund.available_amount);
    setValue('fiscal_year', fund.fiscal_year);
    setIsModalOpen(true);
  };

  const onFormSubmit = async (data: any) => {
    try {
      const payload = {
        ...data,
        total_amount: parseMoneyInput(data.total_amount)
      };
      if (editingFund) {
        await api.put(`/funds/${editingFund.id}`, payload);
      } else {
        await api.post('/funds', payload);
      }
      if (data.fiscal_year) {
        setSelectedYear(String(data.fiscal_year));
      }
      setIsModalOpen(false);
      invalidateYear(data.fiscal_year || selectedYear || 'all');
      invalidateModule('funds');
      fetchFunds(true);
    } catch (err: any) {
      alert(err.response?.data?.message || 'Error saving fund.');
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleteConfirmId) return;
    try {
      await api.delete(`/funds/${deleteConfirmId}`);
      setDeleteConfirmId(null);
      invalidateYear(selectedYear || 'all');
      invalidateModule('funds');
      fetchFunds(true);
    } catch (err: any) {
      alert(err.response?.data?.message || 'Failed to delete fund.');
      setDeleteConfirmId(null);
    }
  };

  const handleReleaseSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedReleaseAmt = parseMoneyInput(releaseForm.amount);
    if (!Number.isFinite(parsedReleaseAmt) || parsedReleaseAmt <= 0) {
      alert('Please enter a valid positive release amount (commas and decimal centavos allowed).');
      return;
    }
    setReleaseBusy(true);
    try {
      await api.post('/funds/releases', {
        ...releaseForm,
        amount: parsedReleaseAmt
      });
      setIsReleaseModalOpen(false);
      setReleaseForm({
        funding_source: 'General Fund',
        fiscal_year: activeYearNumber || new Date().getFullYear(),
        amount: '',
        release_date: new Date().toISOString().slice(0, 10),
        reference_number: '',
        remarks: ''
      });
      invalidateYear(releaseForm.fiscal_year || selectedYear || 'all');
      invalidateModule('funds');
      fetchFunds(true);
    } catch (err: any) {
      alert(err.response?.data?.message || 'Error recording fund release.');
    } finally {
      setReleaseBusy(false);
    }
  };

  const getProgressColor = (percent: number) => {
    if (percent < 70) return 'bg-green-600';
    if (percent <= 90) return 'bg-yellow-500';
    return 'bg-red-600 animate-pulse';
  };

  const getTextColor = (percent: number) => {
    if (percent < 70) return 'text-green-700';
    if (percent <= 90) return 'text-yellow-600';
    return 'text-red-600 font-bold';
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[50vh]">
        <div className="inline-block animate-spin rounded-full h-8 w-8 border-4 border-brand-primary border-t-transparent"></div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <datalist id="funds-year-options">
        {availableYears.map(yr => <option key={yr} value={yr} />)}
      </datalist>

      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-800">
            {activeYearNumber
              ? `FY ${activeYearNumber} — Fund Status & Ledger Accounts`
              : 'Fund Status & Ledger Accounts (By Fiscal Year)'}
          </h1>
          <p className="text-xs sm:text-sm text-gray-500">
            {activeYearNumber
              ? `Viewing only fund accounts and AIP allocations for Fiscal Year ${activeYearNumber}.`
              : 'Select a Fiscal Year box below to open and manage its Fund Status & Ledger Accounts.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 sm:gap-3 w-full sm:w-auto">
          {isAdmin && (
            <button
              type="button"
              onClick={() => {
                setReleaseForm(f => ({
                  ...f,
                  fiscal_year: activeYearNumber || f.fiscal_year
                }));
                setIsReleaseModalOpen(true);
              }}
              className="flex items-center justify-center gap-1.5 px-3.5 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 transition-colors focus:outline-none shadow-sm min-h-[38px]"
            >
              <PlusCircle size={15} />
              <span>Record Fund Release</span>
            </button>
          )}
          {activeYearNumber !== null && (
            <button
              onClick={() => setSelectedYear('')}
              className="flex items-center justify-center gap-1.5 px-3.5 py-2 bg-white border border-gray-300 text-gray-700 text-xs font-bold rounded-lg hover:bg-gray-50 transition-colors focus:outline-none shadow-sm min-h-[38px]"
            >
              <ArrowLeft size={15} />
              <span>All Fiscal Years</span>
            </button>
          )}
        </div>
      </div>

      {/* VIEW 1: SEPARATED FISCAL YEAR BOXES */}
      {activeYearNumber === null ? (
        yearBoxes.length === 0 ? (
          <div className="bg-white p-8 sm:p-12 text-center rounded-xl border border-gray-250 flex flex-col items-center">
            <ShieldAlert className="w-12 h-12 text-gray-350 mb-3" />
            <p className="font-bold text-gray-600">No Fiscal Year Funds Found</p>
            <p className="text-xs text-gray-400 mt-1">
              Save a Full Year AIP in Budget Management to automatically create and organize Fund Status accounts by Fiscal Year.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
            {yearBoxes.map((box) => (
              <button
                key={box.year}
                type="button"
                onClick={() => setSelectedYear(String(box.year))}
                className="text-left bg-white rounded-2xl shadow-sm border border-gray-200 hover:border-brand-primary p-5 flex flex-col justify-between hover:shadow-md hover:-translate-y-0.5 transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-brand-primary"
              >
                <div>
                  <div className="flex items-center justify-between gap-2 mb-4">
                    <div className="flex items-center gap-3">
                      <div className="p-2.5 rounded-xl bg-emerald-50 text-brand-primary">
                        <Calendar size={22} />
                      </div>
                      <div>
                        <h2 className="text-lg font-extrabold text-gray-850">Fiscal Year {box.year}</h2>
                        <p className="text-[11px] font-bold text-gray-500 uppercase tracking-wider">
                          {box.funds.length} {box.funds.length === 1 ? 'Fund Account' : 'Fund Accounts'} • {box.totalAipProjects} AIP {box.totalAipProjects === 1 ? 'Project' : 'Projects'}
                        </p>
                      </div>
                    </div>
                    <ChevronRight size={20} className="text-gray-400 flex-shrink-0" />
                  </div>

                  <div className="space-y-2 text-xs border-t border-gray-100 pt-3">
                    <div className="flex justify-between">
                      <span className="text-gray-500 font-semibold uppercase">Actual Received &amp; Released</span>
                      <span className="font-bold text-gray-900">{formatCurrency(box.totalFundAmount)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-gray-500 font-semibold uppercase">Available Cash Balance</span>
                      <span className="font-bold text-brand-primary">{formatCurrency(box.totalAvailable)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-gray-500 font-semibold uppercase">AIP Allocated</span>
                      <span className="font-bold text-gray-800">{formatCurrency(box.totalAipAllocated)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-gray-500 font-semibold uppercase">Funding Variance</span>
                      <span className={`font-extrabold ${box.totalUnallocated < 0 ? 'text-amber-700' : 'text-emerald-700'}`}>
                        {formatCurrency(Math.abs(box.totalUnallocated) < 0.005 ? 0 : box.totalUnallocated)}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="mt-4 pt-3 border-t border-gray-100 flex items-center justify-between">
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-bold uppercase">
                    <FolderOpen size={11} />
                    FY {box.year} AIP
                  </span>
                  <span className="text-xs font-bold text-brand-primary">Open Year →</span>
                </div>
              </button>
            ))}
          </div>
        )
      ) : (
        /* VIEW 2: FUND ACCOUNTS FOR THE CLICKED FISCAL YEAR ONLY */
        <div className="space-y-5">
          {/* Quick Year Switcher Pills */}
          {yearBoxes.length > 1 && (
            <div className="flex flex-wrap items-center gap-2 bg-white p-3 rounded-xl border border-gray-200 shadow-sm">
              <span className="text-[11px] font-bold uppercase tracking-wider text-gray-400 mr-1">
                Switch Fiscal Year:
              </span>
              {yearBoxes.map(b => (
                <button
                  key={b.year}
                  type="button"
                  onClick={() => setSelectedYear(String(b.year))}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                    b.year === activeYearNumber
                      ? 'bg-brand-primary text-white shadow-sm'
                      : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                  }`}
                >
                  FY {b.year} ({b.funds.length})
                </button>
              ))}
            </div>
          )}

          {visibleFunds.length === 0 ? (
            <div className="bg-white p-8 sm:p-12 text-center rounded-xl border border-gray-250 flex flex-col items-center">
              <ShieldAlert className="w-12 h-12 text-gray-350 mb-3" />
              <p className="font-bold text-gray-600">No Fund Accounts for FY {activeYearNumber}</p>
              <p className="text-xs text-gray-400 mt-1">
                Save an AIP for FY {activeYearNumber} in Budget Management to create its fund accounts.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
              {visibleFunds.map((fund) => {
                const aipAllocated = Math.round((fund.aip_allocated ?? 0) * 100) / 100;
                const utilization = (fund as any).cash_utilization ?? (aipAllocated > 0 ? Math.round(((Number(fund.used_amount || 0) / aipAllocated) * 100) * 100) / 100 : 0);

                return (
                  <div
                    key={fund.id}
                    className="bg-white rounded-xl shadow-sm border border-gray-200 p-5 flex flex-col justify-between hover:shadow-md transition-shadow relative overflow-hidden"
                  >
                    {/* Badge for Fund Type */}
                    <div className="flex justify-between items-start mb-4">
                      <div>
                        <h3 className="font-bold text-gray-800 text-base leading-snug">{fund.fund_name}</h3>
                        <span className="text-[10px] text-gray-400 font-bold block uppercase tracking-wider mt-0.5">
                          FY {fund.fiscal_year} • {fund.funding_type}
                        </span>
                      </div>
                      {isAdmin && (
                        <div className="flex items-center gap-1">
                          <button
                            onClick={() => handleEditClick(fund)}
                            className="p-1 hover:bg-gray-100 rounded text-gray-500 hover:text-brand-primary transition-colors focus:outline-none"
                          >
                            <Edit2 size={13} />
                          </button>
                          <button
                            onClick={() => setDeleteConfirmId(fund.id)}
                            className="p-1 hover:bg-gray-100 rounded text-gray-500 hover:text-red-650 transition-colors focus:outline-none"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Ledger balances */}
                    <div className="space-y-2 mb-4">
                      <div className="flex justify-between text-xs">
                        <span className="text-gray-400 font-semibold uppercase">Actual Income Received</span>
                        <span className="font-bold text-green-700">{formatCurrency(fund.received_amount ?? 0)}</span>
                      </div>

                      <div className="flex justify-between text-xs">
                        <span className="text-gray-400 font-semibold uppercase">Documented Releases / Opening</span>
                        <span className="font-bold text-gray-700">
                          {formatCurrency((fund.released_amount ?? 0) + (fund.opening_balance ?? 0))}
                        </span>
                      </div>

                      <div className="flex justify-between text-xs">
                        <span className="text-gray-400 font-semibold uppercase">Total Fund Cash</span>
                        <span className="font-bold text-gray-900">{formatCurrency(fund.total_amount)}</span>
                      </div>

                      <div className="flex justify-between text-xs">
                        <span className="text-gray-400 font-semibold uppercase">Available Cash Balance</span>
                        <span className="font-bold text-brand-primary">{formatCurrency(fund.available_amount)}</span>
                      </div>

                      <div className="flex justify-between text-xs">
                        <span className="text-gray-400 font-semibold uppercase">Disbursed / Obligated</span>
                        <span className="font-bold text-red-600">
                          {formatCurrency(fund.used_amount)}
                          {(fund.pending_obligated ?? 0) > 0 ? ` (+${formatCurrency(fund.pending_obligated)} pend.)` : ''}
                        </span>
                      </div>

                      {/* Approved/Proposed AIP vs Actual Cash */}
                      <div className="mt-2 pt-2.5 border-t space-y-1.5 rounded-lg p-2.5 bg-emerald-50/50 border-emerald-100">
                        <div className="flex justify-between text-xs">
                          <span className="text-gray-600 font-bold uppercase">
                            AIP Allocated ({fund.aip_project_count ?? 0} {(fund.aip_project_count ?? 0) === 1 ? 'project' : 'projects'})
                          </span>
                          <span className="font-bold text-gray-900">{formatCurrency(aipAllocated)}</span>
                        </div>
                        <div className="flex justify-between text-xs">
                          <span className="text-gray-600 font-bold uppercase">Remaining Allocation</span>
                          <span className={`font-extrabold ${((fund as any).remaining_allocation ?? (aipAllocated - Number(fund.used_amount || 0))) < 0 ? 'text-red-600' : 'text-emerald-700'}`}>
                            {formatCurrency((fund as any).remaining_allocation ?? (aipAllocated - Number(fund.used_amount || 0)))}
                          </span>
                        </div>
                        {(fund as any).funding_status && (
                          <div className="flex justify-between text-xs items-center pt-1">
                            <span className="text-gray-600 font-bold uppercase">Funding Status</span>
                            <Badge
                              text={(fund as any).funding_status}
                              variant={(fund as any).funding_status === 'Released' ? 'green' : 'yellow'}
                            />
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Progress bar utilization */}
                    <div className="space-y-1.5 pt-3 border-t border-gray-100">
                      <div className="flex justify-between text-[11px] font-bold">
                        <span className="text-gray-500 uppercase tracking-wide">Cash Utilization</span>
                        <span className={getTextColor(utilization)}>{utilization.toFixed(2)}%</span>
                      </div>
                      <div className="w-full h-2.5 bg-gray-100 rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-500 ${getProgressColor(utilization)}`}
                          style={{ width: `${Math.min(100, Math.max(0, utilization))}%` }}
                        />
                      </div>
                      <p className="text-[10px] text-gray-400 text-right mt-1 font-semibold">
                        Last Updated: {formatDate(fund.updated_at)}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Form Modal */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        title={editingFund ? 'Edit Fund Account' : 'Create Fund Account'}
        size="md"
      >
        <form onSubmit={handleSubmit(onFormSubmit)} className="space-y-4">
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Fund Name</label>
            <input
              type="text"
              {...register('fund_name', { required: 'Fund name is required' })}
              placeholder="Ex. General Fund"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
            />
            {errors.fund_name && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.fund_name.message}</p>}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Funding Type</label>
              <select
                {...register('funding_type', { required: true })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
              >
                {Array.from(new Set(editingFund?.funding_type ? [...FUND_TYPES, editingFund.funding_type] : FUND_TYPES)).map(type => (
                  <option key={type} value={type}>{type}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Fiscal Year</label>
              <input
                type="number"
                min={1900}
                max={9999}
                list="funds-year-options"
                {...register('fiscal_year', { required: 'Fiscal year is required', valueAsNumber: true })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Opening Cash Balance (₱)</label>
              <input
                type="text"
                inputMode="decimal"
                {...register('total_amount', {
                  required: 'Opening balance is required',
                  validate: v => validateMoneyInput(v, true)
                })}
                placeholder="Ex. 100,000.00"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none"
              />
              {errors.total_amount && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.total_amount.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Computed Available Cash (₱)</label>
              <input
                type="number"
                step="0.01"
                readOnly
                {...register('available_amount', { valueAsNumber: true })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-gray-100 text-gray-600 focus:outline-none"
              />
              <p className="text-[9px] text-gray-400 mt-1 italic">Auto-calculated from Opening + Income + Releases − Approved Expenditures.</p>
            </div>
          </div>

          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2.5 sm:gap-3 pt-4 border-t border-gray-150">
            <button
              type="button"
              onClick={() => setIsModalOpen(false)}
              className="w-full sm:w-auto px-4 py-2.5 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 focus:outline-none min-h-[40px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="w-full sm:w-auto px-4 py-2.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 focus:outline-none min-h-[40px]"
            >
              Save Account
            </button>
          </div>
        </form>
      </Modal>

      {/* Record Fund Release Modal */}
      <Modal
        isOpen={isReleaseModalOpen}
        onClose={() => setIsReleaseModalOpen(false)}
        title="Record Documented Fund Release / Allotment"
        size="md"
      >
        <form onSubmit={handleReleaseSubmit} className="space-y-4">
          <p className="text-xs text-gray-600">
            Record actual cash releases or allotments credited to a barangay fund (distinct from AIP budget approval).
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">Funding Source</label>
              <select
                value={releaseForm.funding_source}
                onChange={(e) => setReleaseForm(f => ({ ...f, funding_source: e.target.value }))}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm bg-white"
              >
                {FUND_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">Fiscal Year</label>
              <input
                type="number"
                required
                min={1900}
                max={9999}
                value={releaseForm.fiscal_year}
                onChange={(e) => setReleaseForm(f => ({ ...f, fiscal_year: parseInt(e.target.value, 10) || new Date().getFullYear() }))}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
              />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">Released Amount (₱)</label>
              <input
                type="text"
                inputMode="decimal"
                required
                value={releaseForm.amount}
                onChange={(e) => setReleaseForm(f => ({ ...f, amount: e.target.value }))}
                placeholder="Ex. 100,000.00"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">Release Date</label>
              <input
                type="date"
                required
                value={releaseForm.release_date}
                onChange={(e) => setReleaseForm(f => ({ ...f, release_date: e.target.value }))}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">Reference / Allotment #</label>
            <input
              type="text"
              value={releaseForm.reference_number}
              onChange={(e) => setReleaseForm(f => ({ ...f, reference_number: e.target.value }))}
              placeholder="Ex. SARO-2025-001"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1">Remarks</label>
            <textarea
              rows={2}
              value={releaseForm.remarks}
              onChange={(e) => setReleaseForm(f => ({ ...f, remarks: e.target.value }))}
              placeholder="Details of fund release..."
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-gray-200">
            <button type="button" onClick={() => setIsReleaseModalOpen(false)} className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700">
              Cancel
            </button>
            <button type="submit" disabled={releaseBusy} className="px-4 py-2 bg-brand-primary text-white rounded-lg text-xs font-bold disabled:opacity-50">
              {releaseBusy ? 'Saving...' : 'Save Fund Release'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Delete confirmation */}
      <Modal
        isOpen={deleteConfirmId !== null}
        onClose={() => setDeleteConfirmId(null)}
        title="Delete Fund Account"
        size="sm"
      >
        <div className="text-center">
          <p className="text-sm text-gray-600 mb-6">Are you sure you want to permanently delete this fund account ledger? Check that no active budget item uses it.</p>
          <div className="flex justify-center gap-3">
            <button onClick={() => setDeleteConfirmId(null)} className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 focus:outline-none">Cancel</button>
            <button onClick={handleDeleteConfirm} className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-bold rounded-lg focus:outline-none">Delete</button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default Funds;
