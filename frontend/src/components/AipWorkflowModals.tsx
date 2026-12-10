import React, { useState, useEffect } from 'react';
import api from '../api';
import { AipSubmission, AipBudgetRevision } from '../utils/financeTypes';
import { BudgetItemWithSDGs } from '../utils/sdgs';
import { formatCurrency, formatDate, parseMoneyInput } from '../utils/formatters';
import { invalidateYear } from '../utils/aipCache';
import Modal from './Modal';
import Badge from './Badge';
import AttachmentPanel from './AttachmentPanel';
import { CheckCircle2, AlertCircle, Clock, Send, RotateCcw, Upload, FileEdit, History } from 'lucide-react';

const REVISION_DOC_CATEGORIES = [
  'Updated Price Quotation',
  'Price Canvass Document',
  'Updated Cost Estimate / POW',
  'Market Survey / Justification',
  'Other Supporting Document'
];

function getAipStatusVariant(status: string): 'gray' | 'blue' | 'yellow' | 'green' | 'red' | 'purple' | 'teal' {
  switch (status) {
    case 'Approved': return 'green';
    case 'Submitted': return 'blue';
    case 'Resubmitted': return 'teal';
    case 'Under Review': return 'purple';
    case 'In Progress': return 'blue';
    case 'Return for Compliance': return 'yellow';
    default: return 'gray';
  }
}

interface AipApprovalModalProps {
  isOpen: boolean;
  onClose: () => void;
  userRole: string;
  initialYear?: number | null;
  onUpdated: () => void;
}

export const AipApprovalModal: React.FC<AipApprovalModalProps> = ({
  isOpen,
  onClose,
  userRole,
  initialYear,
  onUpdated
}) => {
  const [submissions, setSubmissions] = useState<AipSubmission[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedYear, setSelectedYear] = useState<number | null>(initialYear || null);
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const isCaptain = ['creator', 'barangay_captain'].includes(userRole);
  const canSubmit = ['creator', 'barangay_captain', 'barangay_treasurer'].includes(userRole);

  const fetchSubmissions = async () => {
    setLoading(true);
    try {
      const res = await api.get('/budget/aip-submissions');
      const list: AipSubmission[] = res.data || [];
      setSubmissions(list);
      if (list.length > 0 && (!selectedYear || !list.some(s => s.aip_year === selectedYear))) {
        setSelectedYear(initialYear && list.some(s => s.aip_year === initialYear) ? initialYear : list[0].aip_year);
      }
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      setMsg(null);
      setRemarks('');
      fetchSubmissions();
    }
  }, [isOpen]);

  const active = submissions.find(s => s.aip_year === selectedYear) || submissions[0] || null;

  const handleSubmitOrResubmit = async (yr: number) => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.post(`/budget/aip/${yr}/submit`, { remarks });
      setRemarks('');
      setMsg({ type: 'success', text: res.data.message });
      invalidateYear(yr);
      await fetchSubmissions();
      onUpdated();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.response?.data?.message || 'Error submitting AIP.' });
    } finally {
      setBusy(false);
    }
  };

  const handleReviewAction = async (yr: number, action: 'under_review' | 'in_progress' | 'return' | 'approve') => {
    if (action === 'return' && !remarks.trim()) {
      setMsg({ type: 'error', text: `Please enter remarks explaining why the FY ${yr} AIP is being returned for compliance.` });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.post(`/budget/aip/${yr}/review`, { action, remarks });
      setRemarks('');
      setMsg({ type: 'success', text: res.data.message });
      invalidateYear(yr);
      await fetchSubmissions();
      onUpdated();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.response?.data?.message || 'Error processing AIP review.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="AIP Status" size="xl">
      <div className="space-y-4">
        <div className="p-3 bg-blue-50/70 border border-blue-200 rounded-lg text-xs text-blue-900">
          <strong>Financial Rule:</strong> Approving an Annual Investment Program authorizes project allocations only — it does <strong>not</strong> record received income or release cash automatically.
        </div>

        {msg && (
          <div className={`p-3 rounded-lg border text-xs font-semibold flex items-center gap-2 ${
            msg.type === 'success' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-700'
          }`}>
            {msg.type === 'success' ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
            <span>{msg.text}</span>
          </div>
        )}

        {loading ? (
          <p className="text-xs text-gray-500 py-6 text-center">Loading AIP submissions...</p>
        ) : submissions.length === 0 ? (
          <p className="text-xs text-gray-500 py-6 text-center">No Fiscal Year AIP created yet.</p>
        ) : (
          <>
            {/* Year selector tabs */}
            <div className="flex flex-wrap gap-2">
              {submissions.map(sub => (
                <button
                  key={sub.aip_year}
                  type="button"
                  onClick={() => setSelectedYear(sub.aip_year)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold border flex items-center gap-2 ${
                    active?.aip_year === sub.aip_year
                      ? 'bg-brand-primary text-white border-brand-primary'
                      : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                  }`}
                >
                  <span>FY {sub.aip_year}</span>
                  <span className="text-[10px] opacity-90">({sub.status})</span>
                </button>
              ))}
            </div>

            {active && (
              <div className="space-y-4">
                {/* Summary Header */}
                <div className="bg-gray-50 p-4 rounded-xl border border-gray-200 grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
                  <div>
                    <p className="text-[10px] font-bold uppercase text-gray-400">AIP Approval Status</p>
                    <div className="mt-1"><Badge text={active.status} variant={getAipStatusVariant(active.status)} /></div>
                    {active.status === 'Approved' && active.funding_status && (
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <span className="text-[10px] font-bold uppercase text-gray-400">Funding:</span>
                        <Badge
                          text={active.funding_status}
                          variant={active.funding_status === 'Released' ? 'green' : 'yellow'}
                        />
                      </div>
                    )}
                    {active.revision_count > 0 && (
                      <p className="text-[10px] text-gray-500 mt-1">Resubmissions: {active.revision_count}</p>
                    )}
                  </div>
                  <div>
                    <p className="text-[10px] font-bold uppercase text-gray-400">Projects / Original Total</p>
                    <p className="font-bold text-gray-800 mt-1">{active.project_count} Projects</p>
                    <p className="text-[11px] text-gray-500">{formatCurrency(active.total_original_allocated)}</p>
                  </div>
                  <div>
                    <p className="text-[10px] font-bold uppercase text-gray-400">Current Total Allocation</p>
                    <p className="text-sm font-extrabold text-brand-primary mt-1">{formatCurrency(active.total_allocated)}</p>
                  </div>
                  <div>
                    <p className="text-[10px] font-bold uppercase text-gray-400">Approval / Review Record</p>
                    {active.approved_at ? (
                      <p className="text-[11px] text-emerald-700 font-semibold mt-1">
                        Approved {formatDate(active.approved_at)} by {active.approved_by_name || 'Barangay Captain'}
                      </p>
                    ) : active.submitted_at ? (
                      <p className="text-[11px] text-blue-700 font-semibold mt-1">
                        Submitted {formatDate(active.submitted_at)} by {active.submitted_by_name || 'Barangay Treasurer'}
                      </p>
                    ) : (
                      <p className="text-[11px] text-gray-500 mt-1">Not yet submitted</p>
                    )}
                  </div>
                </div>

                {active.remarks && (
                  <div className="p-3 bg-white border border-gray-200 rounded-lg text-xs">
                    <span className="font-bold uppercase text-[10px] text-gray-400 block">Latest Remarks / Findings</span>
                    <p className="text-gray-800 mt-0.5">{active.remarks}</p>
                  </div>
                )}

                {/* Missing Requirements Indicator */}
                {active.incomplete_projects_count > 0 && (
                  <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 space-y-2">
                    <p className="text-xs font-bold text-amber-900">
                      Incomplete Supporting Requirements ({active.incomplete_projects_count} project(s) still missing checklist files):
                    </p>
                    <div className="max-h-36 overflow-y-auto space-y-1 text-[11px] text-amber-800">
                      {active.live_missing_requirements.map(m => (
                        <div key={m.budget_item_id} className="bg-white/80 px-2.5 py-1.5 rounded border border-amber-100">
                          <strong>{m.title}</strong> ({m.department}) — Missing: {m.missing_documents.join(', ')}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Workflow Action Controls */}
                {active.status !== 'Approved' && (canSubmit || isCaptain) && (
                  <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
                    <label className="block text-xs font-bold uppercase tracking-wider text-gray-600">
                      Submission / Reviewer Remarks
                    </label>
                    <textarea
                      rows={2}
                      value={remarks}
                      onChange={(e) => setRemarks(e.target.value)}
                      placeholder="Enter submission notes, corrections made, missing items, or return/rejection reason..."
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg text-xs focus:outline-none"
                    />
                    <div className="flex flex-wrap gap-2">
                      {canSubmit && ['Draft', 'Return for Compliance'].includes(active.status) && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleSubmitOrResubmit(active.aip_year)}
                          className="inline-flex items-center gap-1.5 px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 disabled:opacity-50"
                        >
                          <Send size={13} />
                          <span>{active.status === 'Draft' ? 'Submit AIP for Review' : 'Resubmit Corrected AIP'}</span>
                        </button>
                      )}
                      {isCaptain && ['Submitted', 'Resubmitted'].includes(active.status) && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleReviewAction(active.aip_year, 'under_review')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-indigo-600 text-white text-xs font-bold rounded-lg hover:bg-indigo-700 disabled:opacity-50"
                        >
                          <Clock size={13} />
                          <span>Mark Under Review</span>
                        </button>
                      )}
                      {isCaptain && ['Submitted', 'Resubmitted', 'Under Review'].includes(active.status) && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleReviewAction(active.aip_year, 'in_progress')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-sky-600 text-white text-xs font-bold rounded-lg hover:bg-sky-700 disabled:opacity-50"
                        >
                          <Clock size={13} />
                          <span>Mark In Progress</span>
                        </button>
                      )}
                      {isCaptain && ['Submitted', 'Resubmitted', 'Under Review', 'In Progress'].includes(active.status) && (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleReviewAction(active.aip_year, 'return')}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-amber-600 text-white text-xs font-bold rounded-lg hover:bg-amber-700 disabled:opacity-50"
                          >
                            <RotateCcw size={13} />
                            <span>Return for Compliance</span>
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleReviewAction(active.aip_year, 'approve')}
                            className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 text-white text-xs font-bold rounded-lg hover:bg-emerald-700 disabled:opacity-50"
                          >
                            <CheckCircle2 size={13} />
                            <span>Approve Official FY {active.aip_year} AIP</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                )}

                {/* Complete Approval History */}
                <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-2">
                  <div className="flex items-center gap-1.5">
                    <History size={14} className="text-brand-secondary" />
                    <h4 className="text-xs font-bold uppercase tracking-wider text-gray-600">
                      Approval &amp; Submission History ({active.history.length})
                    </h4>
                  </div>
                  <div className="max-h-44 overflow-y-auto divide-y divide-gray-100 text-xs">
                    {active.history.map(h => (
                      <div key={h.id} className="py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                        <div>
                          <span className="font-bold text-gray-800">{h.action}</span>
                          {h.from_status && (
                            <span className="text-[11px] text-gray-500"> ({h.from_status} → {h.to_status})</span>
                          )}
                          <p className="text-[11px] text-gray-600">{h.remarks}</p>
                        </div>
                        <div className="text-left sm:text-right text-[10px] text-gray-500 flex-shrink-0">
                          <p className="font-semibold">{h.acted_by_name || 'System'}</p>
                          <p>{formatDate(h.acted_at)} • {h.project_count} proj • {formatCurrency(h.total_allocated)}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
};

interface BudgetRevisionsModalProps {
  isOpen: boolean;
  onClose: () => void;
  userRole: string;
  projects: BudgetItemWithSDGs[];
  initialProjectId?: number | null;
  onUpdated: () => void;
}

export const BudgetRevisionsModal: React.FC<BudgetRevisionsModalProps> = ({
  isOpen,
  onClose,
  userRole,
  projects,
  initialProjectId,
  onUpdated
}) => {
  const [revisions, setRevisions] = useState<AipBudgetRevision[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedYear, setSelectedYear] = useState<string>('');
  const [selectedProjectId, setSelectedProjectId] = useState<string>(initialProjectId ? String(initialProjectId) : '');
  const [requestedAmount, setRequestedAmount] = useState<string>('');
  const [reason, setReason] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [fileCategory, setFileCategory] = useState(REVISION_DOC_CATEGORIES[0]);
  const [submitting, setSubmitting] = useState(false);
  const [msg, setMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [actionRemarks, setActionRemarks] = useState<Record<number, string>>({});
  const [expandedRev, setExpandedRev] = useState<number | null>(null);

  const isCaptain = ['creator', 'barangay_captain'].includes(userRole);
  const canRequest = ['creator', 'barangay_captain', 'barangay_treasurer'].includes(userRole);

  const fetchRevisions = async () => {
    setLoading(true);
    try {
      const res = await api.get('/budget/revisions');
      setRevisions(res.data || []);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      setMsg(null);
      if (initialProjectId) {
        const p = projects.find(pr => pr.id === initialProjectId);
        setSelectedProjectId(String(initialProjectId));
        if (p) setSelectedYear(String(p.aip_year));
      }
      fetchRevisions();
    }
  }, [isOpen, initialProjectId]);

  const years = Array.from(new Set(projects.map(p => p.aip_year))).sort((a, b) => b - a);
  const filteredProjects = selectedYear
    ? projects.filter(p => String(p.aip_year) === selectedYear && p.status !== 'cancelled')
    : projects.filter(p => p.status !== 'cancelled');
  const chosenProject = projects.find(p => String(p.id) === selectedProjectId) || null;
  const origAmt = Number((chosenProject as any)?.original_allocated_amount ?? chosenProject?.allocated_amount ?? 0);
  const currAmt = Number(chosenProject?.allocated_amount ?? 0);
  const parsedReq = parseMoneyInput(requestedAmount);
  const diffAmt = chosenProject && !isNaN(parsedReq) ? parsedReq - currAmt : 0;

  const handleCreateRevision = async (submitNow: boolean) => {
    if (!chosenProject || !requestedAmount || isNaN(parsedReq) || parsedReq <= 0 || !reason.trim()) {
      setMsg({ type: 'error', text: 'Select a project, enter a valid revised amount (> 0), and explain the price/cost reason.' });
      return;
    }
    setSubmitting(true);
    setMsg(null);
    try {
      const fd = new FormData();
      fd.append('budget_item_id', String(chosenProject.id));
      fd.append('requested_amount', String(parsedReq));
      fd.append('reason', reason.trim());
      fd.append('submit_now', String(submitNow));
      fd.append('attachment_category', fileCategory);
      files.forEach(f => fd.append('files', f));

      const res = await api.post('/budget/revisions', fd, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      setMsg({ type: 'success', text: res.data.message });
      setRequestedAmount('');
      setReason('');
      setFiles([]);
      await fetchRevisions();
    } catch (err: any) {
      setMsg({ type: 'error', text: err.response?.data?.message || 'Error creating budget revision.' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevisionAction = async (rev: AipBudgetRevision, action: 'submit' | 'under_review' | 'return' | 'reject' | 'approve', forceFundingVerified = false) => {
    const rem = actionRemarks[rev.id] || '';
    if (['return', 'reject'].includes(action) && !rem.trim()) {
      setMsg({ type: 'error', text: `Remarks are required when returning or rejecting revision #${rev.id}.` });
      return;
    }
    setMsg(null);
    try {
      const res = await api.post(`/budget/revisions/${rev.id}/action`, {
        action,
        remarks: rem.trim(),
        funding_verified: forceFundingVerified
      });
      setMsg({ type: 'success', text: res.data.message });
      await fetchRevisions();
      onUpdated();
    } catch (err: any) {
      const errMsg = err.response?.data?.message || 'Failed to process revision action.';
      if (action === 'approve' && errMsg.includes('Funding availability check warning') && window.confirm(`${errMsg}\n\nProceed with verified funding source override?`)) {
        await handleRevisionAction(rev, action, true);
        return;
      }
      setMsg({ type: 'error', text: errMsg });
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="AIP Budget Revisions & Price Adjustments" size="2xl">
      <div className="space-y-5">
        <div className="p-3 bg-amber-50/70 border border-amber-200 rounded-lg text-xs text-amber-900">
          <strong>Price Adjustment Protection:</strong> Material, labor, or equipment cost changes never alter official project allocations automatically. Original proposed/approved amounts are permanently preserved while approved revisions adjust active allocations separately.
        </div>

        {msg && (
          <div className={`p-3 rounded-lg border text-xs font-semibold flex items-center gap-2 ${
            msg.type === 'success' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-700'
          }`}>
            {msg.type === 'success' ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
            <span>{msg.text}</span>
          </div>
        )}

        {/* Request Form */}
        {canRequest && (
          <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
            <div className="flex items-center gap-1.5">
              <FileEdit size={15} className="text-brand-primary" />
              <h4 className="text-xs font-bold uppercase tracking-wider text-gray-700">Request Budget Revision / Price Adjustment</h4>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-[10px] font-bold uppercase text-gray-500 mb-1">Affected AIP Year</label>
                <select
                  value={selectedYear}
                  onChange={(e) => { setSelectedYear(e.target.value); setSelectedProjectId(''); }}
                  className="w-full px-2.5 py-2 border border-gray-300 rounded-lg text-xs bg-white"
                >
                  <option value="">All AIP Years</option>
                  {years.map(y => <option key={y} value={String(y)}>FY {y}</option>)}
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className="block text-[10px] font-bold uppercase text-gray-500 mb-1">Affected AIP Project</label>
                <select
                  value={selectedProjectId}
                  onChange={(e) => setSelectedProjectId(e.target.value)}
                  className="w-full px-2.5 py-2 border border-gray-300 rounded-lg text-xs bg-white"
                >
                  <option value="">Select Project...</option>
                  {filteredProjects.map(p => (
                    <option key={p.id} value={String(p.id)}>
                      [FY {p.aip_year}] {p.title} (Current: {formatCurrency(p.allocated_amount)})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {chosenProject && (
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 bg-gray-50 p-3 rounded-lg border border-gray-200 text-xs">
                <div>
                  <span className="text-[10px] font-bold uppercase text-gray-400 block">Original Amount</span>
                  <span className="font-bold text-gray-800">{formatCurrency(origAmt)}</span>
                </div>
                <div>
                  <span className="text-[10px] font-bold uppercase text-gray-400 block">Current Allocation</span>
                  <span className="font-bold text-brand-secondary">{formatCurrency(currAmt)}</span>
                </div>
                <div>
                  <span className="text-[10px] font-bold uppercase text-gray-400 block">Requested Revised Amount</span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={requestedAmount}
                    onChange={(e) => setRequestedAmount(e.target.value)}
                    placeholder="Ex. 550,000.00"
                    className="mt-0.5 w-full px-2.5 py-1 border border-gray-300 rounded text-xs bg-white font-bold"
                  />
                </div>
                <div>
                  <span className="text-[10px] font-bold uppercase text-gray-400 block">Increase / Decrease</span>
                  <span className={`font-extrabold ${diffAmt > 0 ? 'text-amber-700' : diffAmt < 0 ? 'text-blue-700' : 'text-gray-500'}`}>
                    {diffAmt >= 0 ? '+' : ''}{formatCurrency(diffAmt)}
                  </span>
                </div>
              </div>
            )}

            <div>
              <label className="block text-[10px] font-bold uppercase text-gray-500 mb-1">Explanation for Price / Scope Revision (Required)</label>
              <textarea
                rows={2}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Explain construction material / equipment / supply / labor price changes or scope adjustments..."
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-xs focus:outline-none"
              />
            </div>

            <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-center">
              <select
                value={fileCategory}
                onChange={(e) => setFileCategory(e.target.value)}
                className="px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs bg-white"
              >
                {REVISION_DOC_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
              <label className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 border border-dashed border-gray-300 rounded-lg text-xs font-semibold text-gray-700 cursor-pointer hover:border-brand-primary">
                <Upload size={13} />
                <span className="truncate">
                  {files.length > 0 ? `${files.length} file(s): ${files.map(f => f.name).join(', ')}` : 'Attach Quotations / Price Canvass / Cost Estimates (PDF, JPG, PNG)'}
                </span>
                <input
                  type="file"
                  multiple
                  accept=".pdf,.jpg,.jpeg,.png"
                  className="hidden"
                  onChange={(e) => { if (e.target.files) setFiles(Array.from(e.target.files)); }}
                />
              </label>
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleCreateRevision(false)}
                className="px-3 py-1.5 border border-gray-300 text-gray-700 text-xs font-bold rounded-lg hover:bg-gray-50 disabled:opacity-50"
              >
                Save Draft
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleCreateRevision(true)}
                className="px-3.5 py-1.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 disabled:opacity-50"
              >
                {submitting ? 'Submitting...' : 'Submit Revision'}
              </button>
            </div>
          </div>
        )}

        {/* Revisions History & Review List */}
        <div className="space-y-3">
          <h4 className="text-xs font-bold uppercase tracking-wider text-gray-600">
            Submitted &amp; Historical Revision Requests ({revisions.length})
          </h4>
          {loading ? (
            <p className="text-xs text-gray-500">Loading revisions...</p>
          ) : revisions.length === 0 ? (
            <p className="text-xs text-gray-500 italic bg-gray-50 p-4 rounded-xl border border-gray-200 text-center">
              No budget revision requests recorded yet.
            </p>
          ) : (
            <div className="space-y-3 max-h-[45vh] overflow-y-auto pr-1">
              {revisions.map(rev => (
                <div key={rev.id} className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div>
                      <p className="text-sm font-bold text-gray-850">
                        {rev.project_title} <span className="text-xs text-gray-500">(FY {rev.aip_year} • {rev.funding_source})</span>
                      </p>
                      <p className="text-[11px] text-gray-500">
                        Requested by {rev.requested_by_name || 'Barangay Treasurer'} on {formatDate(rev.requested_at)}
                      </p>
                    </div>
                    <Badge text={rev.status} variant={getAipStatusVariant(rev.status)} />
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 bg-gray-50 p-2.5 rounded-lg text-xs">
                    <div>
                      <span className="text-[10px] text-gray-400 font-bold uppercase block">Original</span>
                      <span className="font-bold text-gray-800">{formatCurrency(rev.original_amount)}</span>
                    </div>
                    <div>
                      <span className="text-[10px] text-gray-400 font-bold uppercase block">Before Revision</span>
                      <span className="font-bold text-gray-700">{formatCurrency(rev.previous_amount)}</span>
                    </div>
                    <div>
                      <span className="text-[10px] text-gray-400 font-bold uppercase block">Requested</span>
                      <span className="font-bold text-brand-primary">{formatCurrency(rev.requested_amount)}</span>
                    </div>
                    <div>
                      <span className="text-[10px] text-gray-400 font-bold uppercase block">Difference</span>
                      <span className={`font-extrabold ${rev.difference_amount >= 0 ? 'text-amber-700' : 'text-blue-700'}`}>
                        {rev.difference_amount >= 0 ? '+' : ''}{formatCurrency(rev.difference_amount)}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] text-gray-400 font-bold uppercase block">Fund Cash Avail.</span>
                      <span className="font-semibold text-emerald-700">{formatCurrency(rev.fund_available_cash)}</span>
                    </div>
                  </div>

                  <div className="text-xs text-gray-700">
                    <strong>Justification:</strong> {rev.reason}
                    {rev.reviewer_remarks && (
                      <p className="text-amber-800 mt-1 font-semibold">Reviewer Remarks: {rev.reviewer_remarks}</p>
                    )}
                    {rev.status === 'Approved' && rev.approved_at && (
                      <p className="text-emerald-700 mt-1 font-semibold">
                        Approved {formatDate(rev.approved_at)} by {rev.approved_by_name || 'Barangay Captain'} — Final Allocation: {formatCurrency(rev.final_approved_amount ?? rev.requested_amount)}
                      </p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setExpandedRev(expandedRev === rev.id ? null : rev.id)}
                      className="text-xs font-bold text-brand-primary hover:underline"
                    >
                      {expandedRev === rev.id ? 'Hide Attachments & History' : `Attachments (${rev.attachments.length}) & History (${rev.history.length})`}
                    </button>

                    {!['Approved', 'Rejected'].includes(rev.status) && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {canRequest && ['Draft', 'Returned for Correction'].includes(rev.status) && (
                          <button
                            type="button"
                            onClick={() => handleRevisionAction(rev, 'submit')}
                            className="px-2.5 py-1 bg-brand-primary text-white rounded text-[11px] font-bold"
                          >
                            Submit
                          </button>
                        )}
                        {isCaptain && ['Submitted', 'Under Review'].includes(rev.status) && (
                          <>
                            <input
                              type="text"
                              placeholder="Remarks (required to return/reject)..."
                              value={actionRemarks[rev.id] || ''}
                              onChange={(e) => setActionRemarks(p => ({ ...p, [rev.id]: e.target.value }))}
                              className="px-2 py-1 border border-gray-300 rounded text-[11px] w-48"
                            />
                            {rev.status === 'Submitted' && (
                              <button
                                type="button"
                                onClick={() => handleRevisionAction(rev, 'under_review')}
                                className="px-2.5 py-1 bg-indigo-600 text-white rounded text-[11px] font-bold"
                              >
                                Under Review
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleRevisionAction(rev, 'return')}
                              className="px-2.5 py-1 bg-amber-600 text-white rounded text-[11px] font-bold"
                            >
                              Return
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRevisionAction(rev, 'reject')}
                              className="px-2.5 py-1 bg-red-600 text-white rounded text-[11px] font-bold"
                            >
                              Reject
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRevisionAction(rev, 'approve')}
                              className="px-2.5 py-1 bg-emerald-600 text-white rounded text-[11px] font-bold"
                            >
                              Approve Revision
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>

                  {expandedRev === rev.id && (
                    <div className="space-y-3 pt-2 border-t border-gray-100">
                      <AttachmentPanel
                        targetType="revision_id"
                        targetId={rev.id}
                        attachments={rev.attachments || []}
                        categories={REVISION_DOC_CATEGORIES}
                        canEdit={canRequest && !['Approved', 'Rejected'].includes(rev.status)}
                        onChanged={fetchRevisions}
                      />
                      <div className="bg-gray-50 p-3 rounded-lg border border-gray-200 text-[11px] space-y-1">
                        <p className="font-bold uppercase text-gray-500">Revision Timeline</p>
                        {rev.history.map(h => (
                          <div key={h.id} className="flex justify-between gap-2">
                            <span><strong>{h.action}</strong> ({formatCurrency(h.requested_amount)}): {h.remarks}</span>
                            <span className="text-gray-500 flex-shrink-0">{h.acted_by_name || 'System'} • {formatDate(h.acted_at)}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
};
