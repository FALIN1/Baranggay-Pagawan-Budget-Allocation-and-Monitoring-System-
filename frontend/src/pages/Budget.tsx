import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useForm } from 'react-hook-form';
import { useSearchParams } from 'react-router-dom';
import api from '../api';
import { useAuth } from '../context/AuthContext';
import { formatCurrency, formatBytes, formatDate, formatImplementationStatus, getImplementationBadgeVariant, parseMoneyInput, validateMoneyInput } from '../utils/formatters';
import { downloadAuthenticatedDocument } from '../utils/fileDownload';
import { buildCacheKey, getCachedEntry, setCachedEntry, invalidateYear } from '../utils/aipCache';
import { DEFAULT_FISCAL_YEAR, FALLBACK_FISCAL_YEARS, normalizeFiscalYears } from '../utils/fiscalYears';
import { sortByAipPriority } from '../utils/aipPriority';
import {
  parseOfficialAIPFile,
  ParsedAIPItem
} from '../utils/aipImporter';
import { UN_SDGS, BudgetItemWithSDGs } from '../utils/sdgs';
import { SDGBadges, SDGPicker, ProjectDetailsModal } from '../components/SDGComponents';
import { AipApprovalModal, BudgetRevisionsModal } from '../components/AipWorkflowModals';
import DocumentPreviewModal from '../components/DocumentPreviewModal';
import Table from '../components/Table';
import Modal from '../components/Modal';
import Badge from '../components/Badge';
import {
  Plus,
  Download,
  Edit2,
  Trash2,
  AlertCircle,
  Layers,
  Paperclip,
  Upload,
  CheckCircle2,
  Clock,
  FileText,
  Square,
  ArrowUpCircle,
  FileSpreadsheet,
  Eye,
  Target,
  ShieldCheck,
  FileEdit,
  Hash
} from 'lucide-react';

const DEPARTMENTS = [
  'General Administration',
  'Infrastructure',
  'Social Services',
  'Health',
  'Education',
  'Agriculture',
  'Disaster Risk Reduction (BDRRMF)',
  'Sangguniang Kabataan (SK)',
  'Technology',
  'Sports'
];
const CATEGORIES: Array<'Capital Outlay' | 'MOOE' | 'Personal Services'> = [
  'Capital Outlay',
  'MOOE',
  'Personal Services'
];
const IMPLEMENTATION_STATUSES: Array<{ value: 'planned' | 'ongoing' | 'completed'; label: string }> = [
  { value: 'planned', label: 'Not Yet Started' },
  { value: 'ongoing', label: 'Ongoing' },
  { value: 'completed', label: 'Completed' }
];
const FUNDING_SUGGESTIONS = ['General Fund', '20% BDF', 'BDRRMF 5%', 'SK Fund 10%', 'IRA', 'SEF'];
const PRESET_REQUIRED_DOCS = [
  'Project Proposal',
  'Program of Works / Cost Estimate',
  'Barangay Resolution',
  'Purchase Request'
];

interface BulkRow {
  localId: string;
  aip_reference_code: string;
  title: string;
  department: string;
  category: 'Capital Outlay' | 'MOOE' | 'Personal Services';
  allocated_amount: string;
  funding_source: string;
  description: string;
  required_documents: string[];
  newDocInput: string;
  sdg_ids: number[];
}

function createEmptyBulkRow(defaultDocs: string[]): BulkRow {
  return {
    localId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    aip_reference_code: '',
    title: '',
    department: 'Infrastructure',
    category: 'Capital Outlay',
    allocated_amount: '',
    funding_source: 'General Fund',
    description: '',
    required_documents: [...defaultDocs],
    newDocInput: '',
    sdg_ids: []
  };
}

export const Budget: React.FC = () => {
  const { user } = useAuth();
  const [searchParams] = useSearchParams();
  const [budgetItems, setBudgetItems] = useState<BudgetItemWithSDGs[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Filters
  const [deptFilter, setDeptFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [yearFilter, setYearFilter] = useState(() => searchParams.get('year') || String(DEFAULT_FISCAL_YEAR));
  const [sdgFilter, setSdgFilter] = useState(() => searchParams.get('sdg_id') || '');
  const [searchQuery, setSearchQuery] = useState('');
  const [availableYears, setAvailableYears] = useState<number[]>(FALLBACK_FISCAL_YEARS);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const fetchSeqRef = useRef(0);

  // Project Details & Edit Item Modal states (no single-item creation)
  const [viewingItem, setViewingItem] = useState<BudgetItemWithSDGs | null>(null);
  const [editingItem, setEditingItem] = useState<BudgetItemWithSDGs | null>(null);
  const [refEditItem, setRefEditItem] = useState<BudgetItemWithSDGs | null>(null);
  const [refEditValue, setRefEditValue] = useState('');
  const [refEditSaving, setRefEditSaving] = useState(false);
  const [refEditError, setRefEditError] = useState<string | null>(null);
  const [editReqDocs, setEditReqDocs] = useState<string[]>([]);
  const [editSdgIds, setEditSdgIds] = useState<number[]>([]);
  const [customEditDoc, setCustomEditDoc] = useState('');
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);

  // Bulk AIP Modal states
  const [isBulkModalOpen, setIsBulkModalOpen] = useState(false);
  const [bulkYear, setBulkYear] = useState<number>(2025);
  const [bulkDefaultDocs, setBulkDefaultDocs] = useState<string[]>(['Project Proposal', 'Program of Works / Cost Estimate']);
  const [bulkCustomDoc, setBulkCustomDoc] = useState('');
  const [bulkRows, setBulkRows] = useState<BulkRow[]>([]);
  const [bulkSubmitting, setBulkSubmitting] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [bulkImportInfo, setBulkImportInfo] = useState<string | null>(null);
  const [sdgModalRowId, setSdgModalRowId] = useState<string | null>(null);

  // Required Docs Checklist & Supporting Files Modal states
  const [docProject, setDocProject] = useState<BudgetItemWithSDGs | null>(null);
  const [newChecklistLabel, setNewChecklistLabel] = useState('');
  const [checklistBusy, setChecklistBusy] = useState(false);
  const [docUploadingSlot, setDocUploadingSlot] = useState<string | null>(null);
  const [docModalError, setDocModalError] = useState<string | null>(null);
  const [docModalSuccess, setDocModalSuccess] = useState<string | null>(null);

  // AIP Approval & Budget Revisions Workflow Modal states
  const [isAipApprovalOpen, setIsAipApprovalOpen] = useState(false);
  const [revisionModalProjectId, setRevisionModalProjectId] = useState<number | null>(null);
  const [isRevisionsOpen, setIsRevisionsOpen] = useState(false);
  const [previewDoc, setPreviewDoc] = useState<{ id: number; title: string } | null>(null);

  const isAdmin = ['creator', 'barangay_treasurer'].includes(user?.role || '');
  const canManageProjectDocs = ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'].includes(user?.role || '');
  const canEditRefCode = ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary'].includes(user?.role || '');

  useEffect(() => {
    const action = searchParams.get('action');
    if (isAdmin && (action === 'new-aip' || action === 'new-project')) {
      handleOpenBulkModal();
    } else if (action === 'revisions') {
      setIsRevisionsOpen(true);
    }
  }, [isAdmin, searchParams]);

  const { register, handleSubmit, setValue, formState: { errors } } = useForm({
    defaultValues: {
      aip_reference_code: '',
      title: '',
      department: 'Health',
      category: 'MOOE',
      allocated_amount: 0,
      funding_source: 'General Fund',
      aip_year: 2025,
      status: 'pending_documents'
    }
  });

  const fetchAvailableYears = async () => {
    try {
      const res = await api.get('/dashboard/years');
      if (Array.isArray(res.data) && res.data.length > 0) {
        setAvailableYears(normalizeFiscalYears(res.data));
      }
    } catch {
      // Keep default fallback years
    }
  };

  const fetchBudgetItems = async (options?: { silent?: boolean; forceRefresh?: boolean }): Promise<BudgetItemWithSDGs[]> => {
    const silent = options?.silent ?? false;
    const forceRefresh = options?.forceRefresh ?? false;
    const trimmedYear = yearFilter.trim();
    if (trimmedYear !== '' && !/^\d{4}$/.test(trimmedYear)) {
      return budgetItems;
    }

    const yrKey = trimmedYear ? trimmedYear : 'all';
    const filterSuffix = `${deptFilter}|${statusFilter}|${sdgFilter}`;
    const cacheKey = buildCacheKey('budget', yrKey, filterSuffix);

    if (!forceRefresh) {
      const cached = getCachedEntry<BudgetItemWithSDGs[]>(cacheKey);
      if (cached) {
        const prioritized = sortByAipPriority(cached.data);
        setBudgetItems(prioritized);
        setLoading(false);
        if (cached.isFresh) {
          return prioritized;
        }
      }
    }

    if (fetchAbortRef.current) {
      fetchAbortRef.current.abort();
    }
    const controller = new AbortController();
    fetchAbortRef.current = controller;
    const seq = ++fetchSeqRef.current;

    if (!silent && !getCachedEntry(cacheKey)) {
      setLoading(true);
    }
    setError(null);
    try {
      const res = await api.get(
        `/budget?department=${encodeURIComponent(deptFilter)}&status=${encodeURIComponent(statusFilter)}&year=${encodeURIComponent(trimmedYear)}&sdg_id=${encodeURIComponent(sdgFilter)}`,
        { signal: controller.signal }
      );
      if (seq !== fetchSeqRef.current) {
        return [];
      }
      const prioritized: BudgetItemWithSDGs[] = res.data || [];
      setBudgetItems(prioritized);
      setCachedEntry(cacheKey, prioritized, 'budget', yrKey);
      return prioritized;
    } catch (err: any) {
      if (err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED') {
        return [];
      }
      if (seq === fetchSeqRef.current) {
        setError(err.response?.data?.message || 'Failed to fetch budget items.');
      }
      return [];
    } finally {
      if (!silent && seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    fetchAvailableYears();
    return () => {
      if (fetchAbortRef.current) {
        fetchAbortRef.current.abort();
      }
    };
  }, []);

  useEffect(() => {
    const paramSdg = searchParams.get('sdg_id') || '';
    const paramYear = searchParams.get('year') || '';
    if (paramSdg && paramSdg !== sdgFilter) setSdgFilter(paramSdg);
    if (paramYear && paramYear !== yearFilter) setYearFilter(paramYear);
  }, [searchParams]);

  useEffect(() => {
    fetchBudgetItems();
  }, [deptFilter, statusFilter, yearFilter, sdgFilter]);

  // Open Edit modal (existing project only)
  const handleEditClick = (item: BudgetItemWithSDGs) => {
    setEditingItem(item);
    setEditReqDocs(
      item.required_documents && item.required_documents.length > 0
        ? item.required_documents
        : []
    );
    setEditSdgIds(
      item.sdg_ids && item.sdg_ids.length > 0
        ? item.sdg_ids
        : (item.sdgs ? item.sdgs.map(s => s.id) : [])
    );
    setCustomEditDoc('');
    setValue('aip_reference_code', item.aip_reference_code || '');
    setValue('title', item.title);
    setValue('department', item.department);
    setValue('category', item.category);
    setValue('allocated_amount', item.allocated_amount);
    setValue('funding_source', item.funding_source);
    setValue('aip_year', item.aip_year);
    setValue('status', item.status === 'pending_documents' ? 'planned' : item.status);
  };

  // Open Bulk Fiscal Year AIP Modal
  const handleOpenBulkModal = () => {
    const targetYr = parseInt(yearFilter, 10) || 2025;
    const defaultDocs = ['Project Proposal', 'Program of Works / Cost Estimate'];
    setBulkYear(targetYr);
    setBulkDefaultDocs(defaultDocs);
    setBulkCustomDoc('');
    setBulkError(null);
    setBulkImportInfo(null);
    setBulkRows([
      createEmptyBulkRow(defaultDocs),
      createEmptyBulkRow(defaultDocs),
      createEmptyBulkRow(defaultDocs)
    ]);
    setIsBulkModalOpen(true);
  };

  const mapParsedItemsToBulkRows = (items: ParsedAIPItem[]): BulkRow[] => {
    return items.map((item, idx) => ({
      localId: `${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      aip_reference_code: item.aip_reference_code || '',
      title: item.title,
      department: DEPARTMENTS.includes(item.department) ? item.department : 'General Administration',
      category: item.category,
      allocated_amount: item.allocated_amount,
      funding_source: item.funding_source || 'General Fund',
      description: item.description || '',
      required_documents: [...bulkDefaultDocs],
      newDocInput: '',
      sdg_ids: []
    }));
  };

  const handleImportAIPFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setBulkError(null);
    setBulkImportInfo(null);
    try {
      const result = await parseOfficialAIPFile(file);
      if (result.items.length === 0) {
        setBulkError(
          'No valid AIP project rows were found in that file. Make sure it follows the official 12-column AIP layout.'
        );
        return;
      }
      if (result.detectedYear) {
        setBulkYear(result.detectedYear);
      }
      setBulkRows(mapParsedItemsToBulkRows(result.items));
      setBulkImportInfo(
        `Imported ${result.items.length} project(s) from "${file.name}"${result.detectedYear ? ` (detected FY ${result.detectedYear})` : ''}. Review and click Save Full FY AIP.`
      );
    } catch (err: any) {
      setBulkError(err?.message || 'Failed to read spreadsheet file.');
    }
  };

  const toggleBulkDefaultDoc = (docName: string) => {
    setBulkDefaultDocs(prev => {
      const exists = prev.includes(docName);
      if (exists && prev.length === 1) return prev;
      return exists ? prev.filter(d => d !== docName) : [...prev, docName];
    });
  };

  const applyDefaultDocsToAllRows = () => {
    setBulkRows(prev =>
      prev.map(r => ({
        ...r,
        required_documents: [...bulkDefaultDocs]
      }))
    );
  };

  const addCustomBulkDefaultDoc = () => {
    const trimmed = bulkCustomDoc.trim();
    if (!trimmed) return;
    if (!bulkDefaultDocs.includes(trimmed)) {
      setBulkDefaultDocs(prev => [...prev, trimmed]);
    }
    setBulkCustomDoc('');
  };

  const updateBulkRow = (localId: string, patch: Partial<BulkRow>) => {
    setBulkRows(prev => prev.map(row => (row.localId === localId ? { ...row, ...patch } : row)));
  };

  const addChecklistItemToBulkRow = (localId: string) => {
    setBulkRows(prev =>
      prev.map(row => {
        if (row.localId !== localId) return row;
        const trimmed = row.newDocInput.trim();
        if (!trimmed) return row;
        if (row.required_documents.some(d => d.toLowerCase() === trimmed.toLowerCase())) {
          return { ...row, newDocInput: '' };
        }
        return {
          ...row,
          required_documents: [...row.required_documents, trimmed],
          newDocInput: ''
        };
      })
    );
  };

  const removeChecklistItemFromBulkRow = (localId: string, docName: string) => {
    setBulkRows(prev =>
      prev.map(row => {
        if (row.localId !== localId) return row;
        if (row.required_documents.length <= 1) return row;
        return {
          ...row,
          required_documents: row.required_documents.filter(d => d !== docName)
        };
      })
    );
  };

  const handleBulkSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBulkError(null);

    if (!bulkYear || isNaN(bulkYear) || bulkYear < 1900 || bulkYear > 9999) {
      setBulkError('Please enter a valid 4-digit Fiscal Year (e.g. 2025, 2030).');
      return;
    }

    const nonEmptyRows = bulkRows.filter(
      r => r.aip_reference_code.trim() !== '' || r.title.trim() !== '' || r.allocated_amount.trim() !== ''
    );

    if (nonEmptyRows.length === 0) {
      setBulkError('Please fill in at least one project row before saving the AIP.');
      return;
    }

    for (let i = 0; i < nonEmptyRows.length; i++) {
      const r = nonEmptyRows[i];
      if (!r.title.trim()) {
        setBulkError(`Project #${i + 1}: Project title is required.`);
        return;
      }
      const amt = parseMoneyInput(r.allocated_amount);
      if (isNaN(amt) || amt <= 0) {
        setBulkError(`Project #${i + 1} (${r.title}): Please enter a valid allocated amount greater than 0.`);
        return;
      }
    }

    setBulkSubmitting(true);
    try {
      const payload = {
        aip_year: bulkYear,
        items: nonEmptyRows.map(r => ({
          aip_reference_code: r.aip_reference_code.trim() || null,
          title: r.title.trim(),
          department: r.department,
          category: r.category,
          allocated_amount: parseMoneyInput(r.allocated_amount),
          funding_source: r.funding_source.trim() || 'General Fund',
          description: r.description.trim(),
          // All checklist items start unchecked (checked: false)
          required_documents: (r.required_documents.length > 0 ? r.required_documents : ['Supporting Document']).map(
            label => ({ label, checked: false })
          ),
          sdg_ids: r.sdg_ids
        }))
      };

      const res = await api.post('/budget/bulk', payload);
      setIsBulkModalOpen(false);
      invalidateYear(bulkYear);
      setYearFilter(String(bulkYear));
      setFeedbackBanner({ type: 'success', text: res.data.message });
      await fetchBudgetItems({ forceRefresh: true });
      setTimeout(() => setFeedbackBanner(null), 7000);
    } catch (err: any) {
      setBulkError(err.response?.data?.message || 'Failed to save Fiscal Year AIP.');
    } finally {
      setBulkSubmitting(false);
    }
  };

  // Edit Save (updates state in-place without unmounting table or resetting scroll/page)
  const onEditSubmit = async (data: any) => {
    if (!editingItem) return;
    if (editReqDocs.length === 0) {
      alert('At least 1 required document checklist item must remain.');
      return;
    }

    const scrollContainer = document.querySelector('main');
    const prevScrollTop = scrollContainer ? scrollContainer.scrollTop : window.scrollY;
    const editedId = editingItem.id;

    try {
      const payload = {
        ...data,
        allocated_amount: parseMoneyInput(data.allocated_amount),
        required_documents: editReqDocs,
        sdg_ids: editSdgIds
      };
      const res = await api.put(`/budget/${editedId}`, payload);

      const updatedItem: BudgetItemWithSDGs | null = res.data?.item || null;
      if (updatedItem) {
        setBudgetItems(prev => {
          const matchesSdg =
            !sdgFilter ||
            (sdgFilter === 'none'
              ? (updatedItem.sdg_ids || []).length === 0
              : (updatedItem.sdg_ids || []).includes(parseInt(sdgFilter, 10)));
          const matchesDept = !deptFilter || updatedItem.department === deptFilter;
          const matchesStatus = !statusFilter || updatedItem.status === statusFilter;
          const matchesYear = !yearFilter || String(updatedItem.aip_year) === yearFilter;

          if (!matchesSdg || !matchesDept || !matchesStatus || !matchesYear) {
            return prev.filter(p => p.id !== editedId);
          }
          // Re-apply the AIP priority arrangement after the in-place edit so
          // a status/documents change moves the row instead of sticking.
          return sortByAipPriority(prev.map(p => (p.id === editedId ? updatedItem : p)));
        });
      } else {
        await fetchBudgetItems({ silent: true, forceRefresh: true });
      }
      invalidateYear(editingItem.aip_year);

      setEditingItem(null);
      requestAnimationFrame(() => {
        if (scrollContainer) {
          scrollContainer.scrollTop = prevScrollTop;
        } else {
          window.scrollTo(0, prevScrollTop);
        }
      });
    } catch (err: any) {
      alert(err.response?.data?.message || 'Error updating budget item.');
    }
  };

  const openRefEditModal = (item: BudgetItemWithSDGs) => {
    setRefEditItem(item);
    setRefEditValue(item.aip_reference_code || '');
    setRefEditError(null);
  };

  const handleRefEditSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!refEditItem) return;
    setRefEditSaving(true);
    setRefEditError(null);
    try {
      const res = await api.patch(`/budget/${refEditItem.id}/reference-code`, {
        aip_reference_code: refEditValue.trim() || null
      });
      const updatedItem: BudgetItemWithSDGs | null = res.data?.item || null;
      if (updatedItem) {
        setBudgetItems(prev => prev.map(p => (p.id === refEditItem.id ? { ...p, ...updatedItem } : p)));
      } else {
        setBudgetItems(prev =>
          prev.map(p => (p.id === refEditItem.id ? { ...p, aip_reference_code: refEditValue.trim() || null } : p))
        );
      }
      invalidateYear(refEditItem.aip_year);
      setFeedbackBanner({ type: 'success', text: res.data?.message || 'AIP Reference Code updated successfully.' });
      setRefEditItem(null);
      setTimeout(() => setFeedbackBanner(null), 5000);
    } catch (err: any) {
      setRefEditError(err.response?.data?.message || 'Failed to update AIP Reference Code.');
    } finally {
      setRefEditSaving(false);
    }
  };

  // Delete Action
  const handleDeleteConfirm = async () => {
    if (!deleteConfirmId) return;
    const scrollContainer = document.querySelector('main');
    const prevScrollTop = scrollContainer ? scrollContainer.scrollTop : window.scrollY;
    try {
      await api.delete(`/budget/${deleteConfirmId}`);
      setDeleteConfirmId(null);
      invalidateYear(yearFilter || null);
      await fetchBudgetItems({ silent: true, forceRefresh: true });
      requestAnimationFrame(() => {
        if (scrollContainer) {
          scrollContainer.scrollTop = prevScrollTop;
        }
      });
    } catch (err: any) {
      alert(err.response?.data?.message || 'Failed to delete budget item.');
      setDeleteConfirmId(null);
    }
  };

  // Required Docs Checklist Modal actions
  const openDocsModal = (item: BudgetItemWithSDGs) => {
    setDocProject(item);
    setNewChecklistLabel('');
    setDocModalError(null);
    setDocModalSuccess(null);
  };

  const refreshDocModalProject = async (projectId: number) => {
    const scrollContainer = document.querySelector('main');
    const prevScrollTop = scrollContainer ? scrollContainer.scrollTop : window.scrollY;
    invalidateYear(yearFilter || null);
    const updatedList = await fetchBudgetItems({ silent: true, forceRefresh: true });
    const updated = updatedList.find(p => p.id === projectId);
    if (updated) {
      setDocProject(updated);
    }
    requestAnimationFrame(() => {
      if (scrollContainer) {
        scrollContainer.scrollTop = prevScrollTop;
      }
    });
  };

  const handleToggleChecklistItem = async (label: string, nextChecked: boolean) => {
    if (!docProject) return;
    setChecklistBusy(true);
    setDocModalError(null);
    setDocModalSuccess(null);
    try {
      const res = await api.post(`/budget/${docProject.id}/checklist`, {
        action: 'toggle',
        label,
        checked: nextChecked
      });
      setDocModalSuccess(res.data.message);
      await refreshDocModalProject(docProject.id);
    } catch (err: any) {
      setDocModalError(err.response?.data?.message || 'Failed to update checklist item.');
    } finally {
      setChecklistBusy(false);
    }
  };

  const handleAddChecklistItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!docProject || !newChecklistLabel.trim()) return;
    setChecklistBusy(true);
    setDocModalError(null);
    setDocModalSuccess(null);
    try {
      const res = await api.post(`/budget/${docProject.id}/checklist`, {
        action: 'add',
        label: newChecklistLabel.trim()
      });
      setNewChecklistLabel('');
      setDocModalSuccess(res.data.message);
      await refreshDocModalProject(docProject.id);
    } catch (err: any) {
      setDocModalError(err.response?.data?.message || 'Failed to add checklist item.');
    } finally {
      setChecklistBusy(false);
    }
  };

  const handleRemoveChecklistItem = async (label: string) => {
    if (!docProject) return;
    setChecklistBusy(true);
    setDocModalError(null);
    setDocModalSuccess(null);
    try {
      const res = await api.post(`/budget/${docProject.id}/checklist`, {
        action: 'remove',
        label
      });
      setDocModalSuccess(res.data.message);
      await refreshDocModalProject(docProject.id);
    } catch (err: any) {
      setDocModalError(err.response?.data?.message || 'Failed to remove checklist item.');
    } finally {
      setChecklistBusy(false);
    }
  };

  const handleUploadProjectDoc = async (requirementLabel: string, file: File) => {
    if (!docProject) return;
    setDocUploadingSlot(requirementLabel);
    setDocModalError(null);
    setDocModalSuccess(null);

    const formData = new FormData();
    formData.append('title', `${docProject.title} - ${requirementLabel}`);
    formData.append('type', 'AIP');
    formData.append('department', docProject.department);
    formData.append('is_public', 'false');
    formData.append('budget_item_id', String(docProject.id));
    formData.append('requirement_label', requirementLabel);
    formData.append('file', file);

    try {
      const res = await api.post('/documents', formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      setDocModalSuccess(res.data.message || 'Supporting document uploaded.');
      await refreshDocModalProject(docProject.id);
    } catch (err: any) {
      setDocModalError(err.response?.data?.message || 'Failed to upload supporting document.');
    } finally {
      setDocUploadingSlot(null);
    }
  };

  const handleDeleteProjectDoc = async (docId: number) => {
    if (!docProject) return;
    setDocModalError(null);
    setDocModalSuccess(null);
    try {
      await api.delete(`/documents/${docId}`);
      setDocModalSuccess('Document removed. Project checklist updated.');
      await refreshDocModalProject(docProject.id);
    } catch (err: any) {
      setDocModalError(err.response?.data?.message || 'Failed to remove document.');
    }
  };

  const handleDownloadProjectDoc = async (docId: number, title: string, filePath: string) => {
    try {
      await downloadAuthenticatedDocument({ docId, title, filePath });
    } catch (err: any) {
      setDocModalError(err?.message || 'Failed to download file.');
    }
  };

  // Summary Metrics (AIP Planning only — used money is tracked in Expenditures)
  const summary = useMemo(() => budgetItems.reduce((acc, item) => {
    acc.allocated += item.allocated_amount;
    acc.totalProjects += 1;
    if (['planned', 'ongoing', 'completed'].includes(item.status)) {
      acc.prioritized += 1;
    }
    return acc;
  }, { allocated: 0, totalProjects: 0, prioritized: 0 }), [budgetItems]);

  const bulkTotal = bulkRows.reduce((sum, r) => {
    const val = parseMoneyInput(r.allocated_amount);
    return sum + (isNaN(val) ? 0 : val);
  }, 0);

  const renderStatusCell = (row: BudgetItemWithSDGs) => {
    const checkedCount = row.checked_count ?? row.uploaded_count ?? 0;
    const reqCount = row.required_count ?? 0;
    const implLabel = formatImplementationStatus(row.status);
    const implVariant = getImplementationBadgeVariant(row.status);
    const docsPending = row.status === 'pending_documents' || row.documents_complete === false;

    return (
      <div className="flex flex-col items-start gap-1">
        <div className="flex items-center gap-1.5">
          <Badge text={implLabel} variant={implVariant} />
          {row.status === 'planned' && !docsPending && (
            <span
              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[9px] font-extrabold uppercase"
              title="Prioritized at top because required documents are complete"
            >
              <ArrowUpCircle size={10} />
              Ready
            </span>
          )}
        </div>
        {reqCount > 0 && (
          <span className={`text-[10px] font-semibold ${docsPending ? 'text-amber-700' : 'text-emerald-700'}`}>
            {checkedCount}/{reqCount} checklist {docsPending ? 'pending' : 'complete'}
          </span>
        )}
      </div>
    );
  };

  // Table Columns config
  const columns = [
    { header: 'AIP Ref. Code', accessor: 'aip_reference_code', render: (row: BudgetItemWithSDGs) => (
      <span className="font-mono text-xs font-semibold text-gray-700 whitespace-nowrap">
        {row.aip_reference_code || '—'}
      </span>
    )},
    { header: 'Project Title', accessor: 'title', render: (row: BudgetItemWithSDGs) => (
      <div className="font-bold text-gray-850">
        <button
          type="button"
          onClick={() => setViewingItem(row)}
          className="text-left hover:text-brand-primary transition-colors truncate max-w-[200px] block focus:outline-none"
          title={`View details for ${row.title}`}
        >
          {row.title}
        </button>
        <span className="text-[10px] text-gray-400 font-medium block">FY {row.aip_year}</span>
      </div>
    )},
    { header: 'Department', accessor: 'department' },
    { header: 'Category', accessor: 'category', render: (row: BudgetItemWithSDGs) => (
      <span className="text-xs font-semibold text-gray-500">{row.category}</span>
    )},
    { header: 'Allocated Budget', accessor: 'allocated_amount', render: (row: BudgetItemWithSDGs) => {
      const origAmt = Number((row as any).original_allocated_amount ?? row.allocated_amount);
      const isRevised = Math.abs(origAmt - row.allocated_amount) > 0.005;
      return (
        <div>
          <span className="font-semibold text-brand-primary block">{formatCurrency(row.allocated_amount)}</span>
          {isRevised && (
            <span className="text-[10px] text-amber-700 font-semibold block">
              Orig: {formatCurrency(origAmt)}
            </span>
          )}
          <span className={`text-[10px] font-bold block ${
            (row as any).approval_status === 'Approved' ? 'text-emerald-700' :
            (row as any).approval_status === 'Return for Compliance' ? 'text-amber-700' :
            (row as any).approval_status === 'In Progress' || (row as any).approval_status === 'Submitted' ? 'text-blue-700' :
            'text-gray-500'
          }`}>
            AIP: {(row as any).approval_status || 'Draft'}
          </span>
          {(row as any).approval_status === 'Approved' && (row as any).funding_status && (
            <span className={`text-[10px] font-bold block ${
              (row as any).funding_status === 'Released' ? 'text-emerald-700' : 'text-amber-700'
            }`}>
              Funding: {(row as any).funding_status}
            </span>
          )}
        </div>
      );
    }},
    { header: 'Aligned SDGs', accessor: 'sdg_ids', render: (row: BudgetItemWithSDGs) => (
      <div className="max-w-[180px]">
        <SDGBadges
          sdgIds={row.sdg_ids}
          sdgs={row.sdgs}
          compact
          onSelectSdg={(id) => setSdgFilter(String(id))}
          emptyText="Optional / None"
        />
      </div>
    )},
    { header: 'Status', accessor: 'status', render: renderStatusCell },
    { header: 'Funding Source', accessor: 'funding_source' },
    {
      header: 'Actions',
      render: (row: BudgetItemWithSDGs) => (
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setViewingItem(row)}
            className="p-1.5 text-emerald-700 hover:bg-emerald-50 rounded-lg transition-colors focus:outline-none"
            title="View project details & aligned SDGs"
          >
            <Eye size={15} />
          </button>
          {canManageProjectDocs && (
            <button
              onClick={() => openDocsModal(row)}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-colors focus:outline-none ${
                row.status === 'pending_documents' || row.documents_complete === false
                  ? 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100'
                  : 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
              }`}
              title="Open Required Documents Checklist"
            >
              <Paperclip size={13} />
              <span>Checklist</span>
            </button>
          )}
          {canEditRefCode && (
            <button
              type="button"
              onClick={() => openRefEditModal(row)}
              className="p-1.5 text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors focus:outline-none"
              title="Edit AIP Reference Code"
            >
              <Hash size={15} />
            </button>
          )}
          {isAdmin ? (
            <>
              <button
                type="button"
                onClick={() => { setRevisionModalProjectId(row.id); setIsRevisionsOpen(true); }}
                className="p-1.5 text-amber-700 hover:bg-amber-50 rounded-lg transition-colors focus:outline-none"
                title="Request / View Budget Revisions & Price Adjustments"
              >
                <FileEdit size={15} />
              </button>
              <button
                onClick={() => handleEditClick(row)}
                className="p-1.5 text-blue-600 hover:bg-blue-50 rounded-lg transition-colors focus:outline-none"
                title="Edit item"
              >
                <Edit2 size={15} />
              </button>
              <button
                onClick={() => setDeleteConfirmId(row.id)}
                className="p-1.5 text-red-600 hover:bg-red-50 rounded-lg transition-colors focus:outline-none"
                title="Delete item"
              >
                <Trash2 size={15} />
              </button>
            </>
          ) : !canManageProjectDocs ? (
            <span className="text-xs text-gray-400 italic">Read-only</span>
          ) : null}
        </div>
      )
    }
  ];

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-800">Annual Investment Program (AIP)</h1>
          <p className="text-xs sm:text-sm text-gray-500">
            Input an entire Fiscal Year AIP at once. Projects with completed &amp; checked document checklists become ready for implementation (Not Yet Started) and move to the top.
          </p>
        </div>

        {/* Action Buttons (No Single Item Button, No CSV/PDF Export) */}
        <div className="flex flex-wrap items-center gap-2 sm:gap-3 w-full sm:w-auto">
          <button
            type="button"
            onClick={() => setIsAipApprovalOpen(true)}
            className="flex items-center justify-center gap-2 px-3.5 py-2 bg-indigo-700 text-white text-xs font-bold rounded-lg hover:bg-indigo-800 transition-colors focus:outline-none shadow-sm min-h-[38px]"
          >
            <ShieldCheck size={16} />
            <span>AIP Status</span>
          </button>
          <button
            type="button"
            onClick={() => { setRevisionModalProjectId(null); setIsRevisionsOpen(true); }}
            className="flex items-center justify-center gap-2 px-3.5 py-2 bg-amber-600 text-white text-xs font-bold rounded-lg hover:bg-amber-700 transition-colors focus:outline-none shadow-sm min-h-[38px]"
          >
            <FileEdit size={16} />
            <span>Budget Revisions</span>
          </button>
          {isAdmin && (
            <button
              onClick={handleOpenBulkModal}
              className="flex items-center justify-center gap-2 px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 transition-colors focus:outline-none shadow-sm min-h-[38px] flex-1 sm:flex-none"
            >
              <Layers size={16} />
              <span>Input Full Year AIP</span>
            </button>
          )}
        </div>
      </div>

      {/* Feedback Banner */}
      {feedbackBanner && (
        <div className={`p-4 rounded-xl border flex items-center gap-3 shadow-sm ${
          feedbackBanner.type === 'success'
            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
            : 'bg-red-50 border-red-200 text-red-800'
        }`}>
          <CheckCircle2 size={18} className="flex-shrink-0" />
          <p className="text-xs sm:text-sm font-semibold">{feedbackBanner.text}</p>
        </div>
      )}

      {error && (
        <div className="p-4 rounded-xl border bg-red-50 border-red-200 text-red-800 flex items-center gap-2 text-xs font-semibold">
          <AlertCircle size={16} />
          <span>{error}</span>
        </div>
      )}

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
        <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col">
          <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">Total Allocated Budget (AIP)</span>
          <span className="text-lg sm:text-xl font-bold text-brand-secondary mt-1">{formatCurrency(summary.allocated)}</span>
        </div>
        <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col">
          <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">Total AIP Projects</span>
          <span className="text-lg sm:text-xl font-bold text-gray-800 mt-1">{summary.totalProjects}</span>
        </div>
        <div className="bg-white p-4 sm:p-5 rounded-xl border border-gray-200 shadow-sm flex flex-col">
          <span className="text-xs text-gray-400 font-bold uppercase tracking-wider">Ready for Implementation</span>
          <span className="text-lg sm:text-xl font-bold text-brand-primary mt-1">{summary.prioritized}</span>
        </div>
      </div>

      {/* Filters bar */}
      <datalist id="budget-year-options">
        {availableYears.map(y => <option key={y} value={y} />)}
      </datalist>
      <div className="bg-white p-3 sm:p-4 rounded-xl border border-gray-200 shadow-sm grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 sm:gap-4">
        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Fiscal Year (Any Year)</label>
          <input
            type="number"
            list="budget-year-options"
            placeholder="All Years (or type year)"
            value={yearFilter}
            onChange={(e) => setYearFilter(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none focus:ring-1 focus:ring-brand-primary"
          />
        </div>

        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Department</label>
          <select
            value={deptFilter}
            onChange={(e) => setDeptFilter(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none focus:ring-1 focus:ring-brand-primary"
          >
            <option value="">All Departments</option>
            {DEPARTMENTS.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
        </div>

        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Aligned SDG</label>
          <select
            value={sdgFilter}
            onChange={(e) => setSdgFilter(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none focus:ring-1 focus:ring-brand-primary"
          >
            <option value="">All SDGs</option>
            <option value="none">No SDG Aligned</option>
            {UN_SDGS.map(sdg => (
              <option key={sdg.id} value={String(sdg.id)}>
                SDG {sdg.number} – {sdg.name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Implementation Status</label>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs bg-white focus:outline-none focus:ring-1 focus:ring-brand-primary"
          >
            <option value="">All Statuses</option>
            {IMPLEMENTATION_STATUSES.map(opt => (
              <option key={opt.value} value={opt.value === 'planned' ? 'not_yet_started' : opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-col">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-1">Search Keywords</label>
          <input
            type="text"
            placeholder="Search projects, funding source..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="px-3 py-2 sm:py-1.5 border border-gray-300 rounded-lg text-base sm:text-xs focus:outline-none focus:ring-1 focus:ring-brand-primary"
          />
        </div>
      </div>

      {/* Main Table Container */}
      <div id="budget-table-container">
        <Table
          columns={columns}
          data={budgetItems}
          loading={loading}
          searchPlaceholder="Search budget items..."
          searchKeys={['aip_reference_code', 'title', 'department', 'category', 'funding_source', 'description']}
          searchValue={searchQuery}
          onSearchChange={setSearchQuery}
          resetPageKey={`${yearFilter}|${deptFilter}|${statusFilter}|${sdgFilter}|${searchQuery}`}
        />
      </div>

      {/* BULK FISCAL YEAR AIP MODAL */}
      <Modal
        isOpen={isBulkModalOpen}
        onClose={() => setIsBulkModalOpen(false)}
        title="Input Full Fiscal Year AIP (All Projects in 1 Go)"
        size="2xl"
      >
        <form onSubmit={handleBulkSubmit} className="space-y-4">
          {bulkError && (
            <div className="p-3 bg-red-50 border-l-4 border-red-500 rounded-r-lg text-xs font-semibold text-red-700 flex items-center gap-2">
              <AlertCircle size={16} />
              <span>{bulkError}</span>
            </div>
          )}

          {bulkImportInfo && (
            <div className="p-3 bg-emerald-50 border-l-4 border-emerald-500 rounded-r-lg text-xs font-semibold text-emerald-800 flex items-center gap-2">
              <CheckCircle2 size={16} className="text-emerald-600 flex-shrink-0" />
              <span>{bulkImportInfo}</span>
            </div>
          )}

          {/* Import Excel / CSV Bar */}
          <div className="bg-emerald-50/60 p-3.5 rounded-xl border border-emerald-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <p className="text-xs font-bold text-brand-secondary uppercase tracking-wider">
                Import AIP Spreadsheet
              </p>
              <p className="text-[11px] text-gray-600">
                Upload an Excel (`.xlsx`, `.xls`) or `.csv` AIP file to populate the project rows automatically.
              </p>
            </div>
            <label className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 bg-brand-primary hover:bg-brand-primary/95 text-white rounded-lg text-xs font-bold cursor-pointer shadow-sm">
              <FileSpreadsheet size={14} />
              <span>Import Excel / CSV</span>
              <input
                type="file"
                accept=".xlsx,.xls,.csv"
                className="hidden"
                onChange={handleImportAIPFile}
              />
            </label>
          </div>

          {/* Top Batch Controls */}
          <div className="bg-white p-4 rounded-xl border border-gray-200 space-y-3">
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
              <div className="w-full md:w-48">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-gray-600 mb-1">
                  Fiscal / AIP Year (Any Year)
                </label>
                <input
                  type="number"
                  min={1900}
                  max={9999}
                  list="budget-year-options"
                  value={bulkYear || ''}
                  onChange={(e) => setBulkYear(parseInt(e.target.value, 10) || 0)}
                  placeholder="Ex. 2025, 2030..."
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm font-bold bg-white focus:outline-none focus:ring-2 focus:ring-brand-primary"
                />
              </div>

              <div className="flex-1">
                <label className="block text-[11px] font-bold uppercase tracking-wider text-gray-600 mb-1">
                  Default Required Document Checklist Template (all start UNCHECKED)
                </label>
                <div className="flex flex-wrap gap-1.5 items-center">
                  {Array.from(new Set([...PRESET_REQUIRED_DOCS, ...bulkDefaultDocs])).map(docName => {
                    const active = bulkDefaultDocs.includes(docName);
                    return (
                      <button
                        key={docName}
                        type="button"
                        onClick={() => toggleBulkDefaultDoc(docName)}
                        className={`px-2.5 py-1 rounded-full text-[11px] font-bold border transition-colors ${
                          active
                            ? 'bg-amber-50 text-amber-800 border-amber-300'
                            : 'bg-gray-50 text-gray-500 border-gray-200 hover:bg-gray-100'
                        }`}
                      >
                        {active ? '☐ ' : '+ '}
                        {docName}
                      </button>
                    );
                  })}
                  <div className="flex items-center gap-1">
                    <input
                      type="text"
                      value={bulkCustomDoc}
                      onChange={(e) => setBulkCustomDoc(e.target.value)}
                      placeholder="Add checklist item..."
                      className="px-2 py-1 border border-gray-300 rounded-lg text-xs w-32"
                    />
                    <button
                      type="button"
                      onClick={addCustomBulkDefaultDoc}
                      className="px-2 py-1 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg text-xs font-bold"
                    >
                      Add
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={applyDefaultDocsToAllRows}
                    className="ml-auto px-2.5 py-1 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded-lg text-[11px] font-bold"
                  >
                    Apply to All Rows
                  </button>
                </div>
              </div>
            </div>

            <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-[11px] text-amber-800 font-medium flex items-center gap-2">
              <Clock size={14} className="flex-shrink-0 text-amber-600" />
              <span>
                All required document checklist items start <strong>unchecked</strong> by default when created (Not Yet Started, documents pending). Once you check all checklist items on a project, it is marked ready and automatically moves to the top of the list.
              </span>
            </div>
          </div>

          {/* Multi-Row Project Grid */}
          <div className="bg-white rounded-xl border border-gray-200 overflow-x-auto">
            <datalist id="funding-source-options">
              {FUNDING_SUGGESTIONS.map(fs => (
                <option key={fs} value={fs} />
              ))}
            </datalist>
            <table className="min-w-[1140px] w-full text-left border-collapse">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-200 text-[10px] font-bold uppercase tracking-wider text-gray-500">
                  <th className="py-2.5 px-2 w-8 text-center">#</th>
                  <th className="py-2.5 px-2 w-28">AIP Ref. Code</th>
                  <th className="py-2.5 px-2 w-52">Project / Activity Title *</th>
                  <th className="py-2.5 px-2 w-40">Department *</th>
                  <th className="py-2.5 px-2 w-36">Category *</th>
                  <th className="py-2.5 px-2 w-32">Allocated (₱) *</th>
                  <th className="py-2.5 px-2 w-32">Funding Source</th>
                  <th className="py-2.5 px-2 w-44">Aligned SDGs (Optional)</th>
                  <th className="py-2.5 px-2 w-60">Required Docs Checklist (Unchecked)</th>
                  <th className="py-2.5 px-2 w-10"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 text-xs">
                {bulkRows.map((row, idx) => (
                  <tr key={row.localId} className="hover:bg-gray-50/70 align-top">
                    <td className="py-2 px-2 text-center font-bold text-gray-400 pt-3">{idx + 1}</td>
                    <td className="py-2 px-1.5">
                      <input
                        type="text"
                        value={row.aip_reference_code}
                        onChange={(e) => updateBulkRow(row.localId, { aip_reference_code: e.target.value })}
                        placeholder="Ex. 1000-1.2"
                        className="w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs font-mono focus:outline-none focus:ring-1 focus:ring-brand-primary"
                      />
                    </td>
                    <td className="py-2 px-1.5">
                      <input
                        type="text"
                        value={row.title}
                        onChange={(e) => updateBulkRow(row.localId, { title: e.target.value })}
                        placeholder="Ex. Road Concreting Purok 2"
                        className="w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-brand-primary"
                      />
                    </td>
                    <td className="py-2 px-1.5">
                      <select
                        value={row.department}
                        onChange={(e) => updateBulkRow(row.localId, { department: e.target.value })}
                        className="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-xs bg-white focus:outline-none focus:ring-1 focus:ring-brand-primary"
                      >
                        {DEPARTMENTS.map(d => (
                          <option key={d} value={d}>{d}</option>
                        ))}
                      </select>
                    </td>
                    <td className="py-2 px-1.5">
                      <select
                        value={row.category}
                        onChange={(e) => updateBulkRow(row.localId, { category: e.target.value as BulkRow['category'] })}
                        className="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-xs bg-white focus:outline-none focus:ring-1 focus:ring-brand-primary"
                      >
                        {CATEGORIES.map(c => (
                          <option key={c} value={c}>{c}</option>
                        ))}
                      </select>
                    </td>
                    <td className="py-2 px-1.5">
                      <input
                        type="text"
                        inputMode="decimal"
                        value={row.allocated_amount}
                        onChange={(e) => updateBulkRow(row.localId, { allocated_amount: e.target.value })}
                        placeholder="0.00"
                        className="w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs font-semibold text-right focus:outline-none focus:ring-1 focus:ring-brand-primary"
                      />
                    </td>
                    <td className="py-2 px-1.5">
                      <input
                        type="text"
                        list="funding-source-options"
                        value={row.funding_source}
                        onChange={(e) => updateBulkRow(row.localId, { funding_source: e.target.value })}
                        placeholder="General Fund"
                        className="w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-brand-primary"
                      />
                    </td>
                    <td className="py-2 px-1.5">
                      <div className="space-y-1.5">
                        {row.sdg_ids.length > 0 && (
                          <SDGBadges sdgIds={row.sdg_ids} compact emptyText="" />
                        )}
                        <button
                          type="button"
                          onClick={() => setSdgModalRowId(row.localId)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-gray-300 bg-white hover:bg-emerald-50 hover:border-brand-primary text-gray-700 text-[11px] font-bold transition-colors"
                        >
                          <Target size={12} className="text-brand-primary" />
                          <span>{row.sdg_ids.length > 0 ? `Edit SDGs (${row.sdg_ids.length})` : '+ Select SDGs'}</span>
                        </button>
                      </div>
                    </td>
                    <td className="py-2 px-1.5">
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap gap-1">
                          {row.required_documents.map(docName => (
                            <span
                              key={docName}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-50 text-amber-800 border border-amber-200"
                            >
                              <Square size={10} className="text-amber-600" />
                              <span>{docName}</span>
                              {row.required_documents.length > 1 && (
                                <button
                                  type="button"
                                  onClick={() => removeChecklistItemFromBulkRow(row.localId, docName)}
                                  className="text-amber-700 hover:text-red-600 ml-0.5 font-bold"
                                  title="Remove from checklist"
                                >
                                  ×
                                </button>
                              )}
                            </span>
                          ))}
                        </div>
                        <div className="flex items-center gap-1">
                          <input
                            type="text"
                            value={row.newDocInput}
                            onChange={(e) => updateBulkRow(row.localId, { newDocInput: e.target.value })}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                addChecklistItemToBulkRow(row.localId);
                              }
                            }}
                            placeholder="Add checklist item..."
                            className="flex-1 min-w-0 px-2 py-1 border border-gray-300 rounded text-[11px]"
                          />
                          <button
                            type="button"
                            onClick={() => addChecklistItemToBulkRow(row.localId)}
                            className="px-2 py-1 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded text-[10px] font-bold"
                          >
                            + Add
                          </button>
                        </div>
                      </div>
                    </td>
                    <td className="py-2 px-1.5 text-center pt-2.5">
                      <button
                        type="button"
                        disabled={bulkRows.length <= 1}
                        onClick={() => setBulkRows(prev => prev.filter(r => r.localId !== row.localId))}
                        className="p-1 text-red-500 hover:bg-red-50 rounded disabled:opacity-30"
                        title="Remove project row"
                      >
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Add Rows & Totals Footer */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white p-4 rounded-xl border border-gray-200">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setBulkRows(prev => [...prev, createEmptyBulkRow(bulkDefaultDocs)])}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-gray-800 rounded-lg text-xs font-bold"
              >
                <Plus size={14} />
                <span>Add Project Row</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  setBulkRows(prev => [
                    ...prev,
                    createEmptyBulkRow(bulkDefaultDocs),
                    createEmptyBulkRow(bulkDefaultDocs),
                    createEmptyBulkRow(bulkDefaultDocs),
                    createEmptyBulkRow(bulkDefaultDocs),
                    createEmptyBulkRow(bulkDefaultDocs)
                  ])
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-gray-800 rounded-lg text-xs font-bold"
              >
                <Plus size={14} />
                <span>Add 5 Rows</span>
              </button>
            </div>

            <div className="text-right">
              <span className="text-[11px] uppercase tracking-wider font-bold text-gray-400 mr-2">
                FY {bulkYear} Total ({bulkRows.filter(r => r.title.trim()).length} named projects):
              </span>
              <span className="text-base font-extrabold text-brand-primary">{formatCurrency(bulkTotal)}</span>
            </div>
          </div>

          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2.5 sm:gap-3 pt-2">
            <button
              type="button"
              disabled={bulkSubmitting}
              onClick={() => setIsBulkModalOpen(false)}
              className="w-full sm:w-auto px-4 py-2.5 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 min-h-[40px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={bulkSubmitting}
              className="w-full sm:w-auto px-5 py-2.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 disabled:opacity-50 min-h-[40px]"
            >
              {bulkSubmitting ? `Saving FY ${bulkYear} AIP...` : `Save Full FY ${bulkYear} AIP`}
            </button>
          </div>
        </form>
      </Modal>

      {/* REQUIRED DOCS CHECKLIST & SUPPORTING FILES MODAL */}
      <Modal
        isOpen={docProject !== null}
        onClose={() => setDocProject(null)}
        title={docProject ? `Required Docs Checklist — ${docProject.title}` : 'Required Docs Checklist'}
        size="lg"
      >
        {docProject && (
          <div className="space-y-4">
            {/* Project Status Summary */}
            <div className="bg-white p-4 rounded-xl border border-gray-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <p className="text-xs font-bold text-gray-500 uppercase tracking-wider">
                  FY {docProject.aip_year} • {docProject.department} • {formatCurrency(docProject.allocated_amount)}
                </p>
                <p className="text-sm font-bold text-gray-850 mt-0.5">{docProject.title}</p>
              </div>
              <div>{renderStatusCell(docProject)}</div>
            </div>

            {docModalError && (
              <div className="p-3 bg-red-50 border-l-4 border-red-500 rounded-r-lg text-xs font-semibold text-red-700 flex items-center gap-2">
                <AlertCircle size={15} />
                <span>{docModalError}</span>
              </div>
            )}

            {docModalSuccess && (
              <div className="p-3 bg-emerald-50 border-l-4 border-emerald-500 rounded-r-lg text-xs font-semibold text-emerald-800 flex items-center gap-2">
                <CheckCircle2 size={15} />
                <span>{docModalSuccess}</span>
              </div>
            )}

            {/* Interactive Checklist */}
            <div className="bg-white p-4 rounded-xl border border-gray-200 space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold uppercase tracking-wider text-gray-600">
                  Required Supporting Documents Checklist
                </h4>
                <span className="text-[11px] font-bold text-gray-500">
                  {docProject.checked_count ?? 0} / {docProject.required_count ?? docProject.checklist?.length ?? 0} Complete
                </span>
              </div>

              {(!docProject.checklist || docProject.checklist.length === 0) ? (
                <p className="text-xs text-gray-500">
                  No checklist items yet. Add a required document checklist item below.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {docProject.checklist.map((item) => {
                    const isUploading = docUploadingSlot === item.label;
                    const isChecklistOnly = Boolean(item.checklist_only || docProject.checklist_only_mode);
                    const matchedDoc = isChecklistOnly ? null : item.attached_document;
                    const canToggleCheckbox = isChecklistOnly || Boolean(matchedDoc);

                    return (
                      <div
                        key={item.label}
                        className={`p-3 rounded-lg border flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors ${
                          item.checked ? 'bg-emerald-50/50 border-emerald-200' : 'bg-amber-50/40 border-amber-200'
                        }`}
                      >
                        <label className={`flex items-start gap-3 flex-1 min-w-0 select-none ${canToggleCheckbox ? 'cursor-pointer' : 'cursor-not-allowed'}`}>
                          <input
                            type="checkbox"
                            checked={item.checked}
                            disabled={checklistBusy || !canToggleCheckbox}
                            title={
                              isChecklistOnly
                                ? (item.checked ? 'Complete — click to mark Pending' : 'Pending — click to mark Complete')
                                : (!matchedDoc ? 'Attach a supporting file first before checking' : 'Checked (supporting file attached)')
                            }
                            onChange={(e) => handleToggleChecklistItem(item.label, e.target.checked)}
                            className="mt-0.5 flex-shrink-0 w-4 h-4 text-brand-primary border-gray-300 rounded focus:ring-brand-primary disabled:opacity-50 disabled:cursor-not-allowed"
                          />
                          <div className="min-w-0 flex-1">
                            <p className={`text-xs font-bold truncate ${item.checked ? 'text-emerald-900' : 'text-gray-850'}`} title={item.label}>
                              {item.label}
                            </p>
                            {isChecklistOnly ? (
                              <p className={`text-[11px] font-medium ${item.checked ? 'text-emerald-700' : 'text-amber-700'}`}>
                                {item.checked ? 'Status: Complete' : 'Status: Pending — check to mark Complete'}
                              </p>
                            ) : matchedDoc ? (
                              <p className="text-[11px] text-emerald-700 font-medium">
                                File attached ({formatBytes(matchedDoc.file_size)}) • {formatDate(matchedDoc.created_at)}
                              </p>
                            ) : (
                              <p className="text-[11px] text-amber-700 font-medium">
                                File required — attach a supporting file to check this item
                              </p>
                            )}
                          </div>
                        </label>

                        <div className="flex items-center gap-1.5 flex-wrap">
                          {isChecklistOnly ? (
                            <Badge text={item.checked ? 'Complete' : 'Pending'} variant={item.checked ? 'green' : 'yellow'} />
                          ) : matchedDoc ? (
                            <>
                              <button
                                type="button"
                                onClick={() => setPreviewDoc({ id: matchedDoc.id, title: matchedDoc.title })}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-indigo-50 border border-indigo-200 text-indigo-700 rounded-lg text-[11px] font-bold hover:bg-indigo-100"
                              >
                                <Eye size={13} />
                                <span>Preview</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDownloadProjectDoc(matchedDoc.id, matchedDoc.title, matchedDoc.file_path)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white border border-gray-300 text-gray-700 rounded-lg text-[11px] font-bold hover:bg-gray-50"
                              >
                                <Download size={13} />
                                <span>File</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteProjectDoc(matchedDoc.id)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-red-50 border border-red-200 text-red-700 rounded-lg text-[11px] font-bold hover:bg-red-100"
                              >
                                <Trash2 size={13} />
                                <span>Remove File</span>
                              </button>
                            </>
                          ) : (
                            <label className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 rounded-lg text-[11px] font-bold cursor-pointer">
                              <Upload size={12} />
                              <span>{isUploading ? 'Uploading...' : 'Attach File'}</span>
                              <input
                                type="file"
                                className="hidden"
                                disabled={isUploading}
                                onChange={(e) => {
                                  const f = e.target.files?.[0];
                                  if (f) handleUploadProjectDoc(item.label, f);
                                  e.target.value = '';
                                }}
                              />
                            </label>
                          )}

                          {(docProject.checklist?.length || 0) > 1 && (
                            <button
                              type="button"
                              disabled={checklistBusy}
                              onClick={() => handleRemoveChecklistItem(item.label)}
                              className="p-1.5 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg"
                              title="Remove checklist requirement"
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Add Checklist Item Form */}
              <form onSubmit={handleAddChecklistItem} className="pt-3 border-t border-gray-100 flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={newChecklistLabel}
                  onChange={(e) => setNewChecklistLabel(e.target.value)}
                  placeholder="Add new required document to checklist (e.g. Barangay Resolution)..."
                  className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-brand-primary"
                />
                <button
                  type="submit"
                  disabled={checklistBusy || !newChecklistLabel.trim()}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 bg-brand-primary hover:bg-brand-primary/95 text-white rounded-lg text-xs font-bold disabled:opacity-50"
                >
                  <Plus size={14} />
                  <span>Add Checklist Item</span>
                </button>
              </form>
            </div>

            {/* Extra Attached Files List */}
            {(docProject.attached_documents || []).length > 0 && (
              <div className="bg-white p-4 rounded-xl border border-gray-200 space-y-2">
                <h4 className="text-xs font-bold uppercase tracking-wider text-gray-600">
                  Attached Files ({docProject.attached_documents?.length})
                </h4>
                <div className="divide-y divide-gray-100">
                  {docProject.attached_documents?.map(doc => (
                    <div key={doc.id} className="py-2 flex items-center justify-between gap-3 text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        <FileText size={15} className="text-brand-primary flex-shrink-0" />
                        <div className="min-w-0">
                          <p className="font-bold text-gray-800 truncate" title={doc.title}>{doc.title}</p>
                          <p className="text-[10px] text-gray-500">
                            {doc.requirement_label || 'General'} • {formatBytes(doc.file_size)} • {formatDate(doc.created_at)}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 flex-shrink-0">
                        <button
                          type="button"
                          onClick={() => setPreviewDoc({ id: doc.id, title: doc.title })}
                          className="p-1.5 text-indigo-700 hover:bg-indigo-50 rounded"
                          title="Preview"
                        >
                          <Eye size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDownloadProjectDoc(doc.id, doc.title, doc.file_path)}
                          className="p-1.5 text-brand-primary hover:bg-emerald-50 rounded"
                          title="Download"
                        >
                          <Download size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteProjectDoc(doc.id)}
                          className="p-1.5 text-red-600 hover:bg-red-50 rounded"
                          title="Delete"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* Edit Existing Project Modal (No Single Item Creation) */}
      <Modal
        isOpen={editingItem !== null}
        onClose={() => setEditingItem(null)}
        title="Edit Budget Project"
        size="lg"
      >
        <form onSubmit={handleSubmit(onEditSubmit)} className="space-y-4">
          {(editingItem as any)?.approval_status === 'Approved' && (
            <div className="p-3 bg-amber-50 border-l-4 border-amber-500 rounded-r-lg text-xs text-amber-900 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <span>
                This project is part of an <strong>Approved AIP</strong>. Allocated budget, funding source, and fiscal year are protected. Submit a Budget Revision to adjust cost.
              </span>
              <button
                type="button"
                onClick={() => {
                  const pid = editingItem?.id || null;
                  setEditingItem(null);
                  setRevisionModalProjectId(pid);
                  setIsRevisionsOpen(true);
                }}
                className="px-3 py-1 bg-amber-600 text-white rounded text-[11px] font-bold flex-shrink-0"
              >
                Request Revision
              </button>
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">AIP Reference Code</label>
              <input
                type="text"
                placeholder="Ex. 1000-1.2"
                {...register('aip_reference_code')}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm font-mono focus:outline-none focus:ring-1 focus:ring-brand-primary"
              />
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Project Title</label>
              <input
                type="text"
                {...register('title', { required: 'Title is required' })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none focus:ring-1 focus:ring-brand-primary"
              />
              {errors.title && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.title.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">AIP Year</label>
              <input
                type="number"
                min={1900}
                max={9999}
                list="budget-year-options"
                disabled={(editingItem as any)?.approval_status === 'Approved'}
                {...register('aip_year', { required: 'Fiscal year is required', valueAsNumber: true })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none focus:ring-1 focus:ring-brand-primary disabled:bg-gray-100"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Department</label>
              <select
                {...register('department', { required: true })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none focus:ring-1 focus:ring-brand-primary"
              >
                {DEPARTMENTS.map(d => <option key={d} value={d}>{d}</option>)}
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Category</label>
              <select
                {...register('category', { required: true })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none focus:ring-1 focus:ring-brand-primary"
              >
                {CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Allocated Budget (₱)</label>
              <input
                type="text"
                inputMode="decimal"
                disabled={(editingItem as any)?.approval_status === 'Approved'}
                {...register('allocated_amount', {
                  required: 'Allocated amount is required',
                  validate: v => validateMoneyInput(v)
                })}
                placeholder="Ex. 100,000.00"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none focus:ring-1 focus:ring-brand-primary disabled:bg-gray-100"
              />
              {errors.allocated_amount && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.allocated_amount.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Funding Source</label>
              <input
                type="text"
                disabled={(editingItem as any)?.approval_status === 'Approved'}
                {...register('funding_source', { required: 'Funding source is required' })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm focus:outline-none focus:ring-1 focus:ring-brand-primary disabled:bg-gray-100"
              />
              {errors.funding_source && <p className="text-red-500 text-[10px] mt-1 font-semibold">{errors.funding_source.message}</p>}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">Implementation Status</label>
              <select
                {...register('status')}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm bg-white focus:outline-none focus:ring-1 focus:ring-brand-primary"
              >
                {IMPLEMENTATION_STATUSES.map(opt => (
                  <option
                    key={opt.value}
                    value={opt.value}
                    disabled={
                      editingItem !== null && !editingItem.documents_complete && ['ongoing', 'completed'].includes(opt.value)
                    }
                  >
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
              Required Supporting Documents Checklist
            </label>
            <div className="flex flex-wrap gap-1.5 mb-2">
              {Array.from(new Set([...PRESET_REQUIRED_DOCS, ...editReqDocs])).map(docName => {
                const active = editReqDocs.includes(docName);
                return (
                  <button
                    key={docName}
                    type="button"
                    onClick={() =>
                      setEditReqDocs(prev =>
                        prev.includes(docName) ? prev.filter(d => d !== docName) : [...prev, docName]
                      )
                    }
                    className={`px-2.5 py-1 rounded-full text-xs font-bold border ${
                      active
                        ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                        : 'bg-gray-50 text-gray-500 border-gray-200'
                    }`}
                  >
                    {active ? '✓ ' : '+ '}
                    {docName}
                  </button>
                );
              })}
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={customEditDoc}
                onChange={(e) => setCustomEditDoc(e.target.value)}
                placeholder="Add custom required document name..."
                className="flex-1 px-3 py-1.5 border border-gray-300 rounded-lg text-xs"
              />
              <button
                type="button"
                onClick={() => {
                  const t = customEditDoc.trim();
                  if (t && !editReqDocs.includes(t)) {
                    setEditReqDocs(prev => [...prev, t]);
                  }
                  setCustomEditDoc('');
                }}
                className="px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-gray-800 rounded-lg text-xs font-bold"
              >
                Add Doc
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
              Aligned UN Sustainable Development Goals (Optional)
            </label>
            <div className="bg-gray-50 p-3 rounded-xl border border-gray-200">
              <SDGPicker selectedIds={editSdgIds} onChange={setEditSdgIds} compact />
            </div>
          </div>

          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2.5 sm:gap-3 pt-4 border-t border-gray-150">
            <button
              type="button"
              onClick={() => setEditingItem(null)}
              className="w-full sm:w-auto px-4 py-2.5 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 transition-colors focus:outline-none min-h-[40px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="w-full sm:w-auto px-4 py-2.5 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 transition-colors focus:outline-none min-h-[40px]"
            >
              Save Changes
            </button>
          </div>
        </form>
      </Modal>

      {/* Bulk AIP Row SDG Selector Sub-Modal */}
      <Modal
        isOpen={sdgModalRowId !== null}
        onClose={() => setSdgModalRowId(null)}
        title={`Select Aligned UN SDGs (Optional)${
          (() => {
            const targetRow = bulkRows.find(r => r.localId === sdgModalRowId);
            return targetRow?.title.trim() ? ` — ${targetRow.title.trim()}` : '';
          })()
        }`}
        size="lg"
      >
        {sdgModalRowId && (() => {
          const targetRow = bulkRows.find(r => r.localId === sdgModalRowId);
          if (!targetRow) return null;
          return (
            <div className="space-y-4">
              <p className="text-xs text-gray-600">
                Select one or more UN Sustainable Development Goals aligned with this project, or leave empty if there is no specific SDG alignment.
              </p>
              <SDGPicker
                selectedIds={targetRow.sdg_ids}
                onChange={(nextIds) => updateBulkRow(targetRow.localId, { sdg_ids: nextIds })}
              />
              <div className="flex justify-end pt-2 border-t border-gray-200">
                <button
                  type="button"
                  onClick={() => setSdgModalRowId(null)}
                  className="px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95"
                >
                  Done ({targetRow.sdg_ids.length} selected)
                </button>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* AIP Project Details Modal (Displays Aligned SDGs) */}
      <ProjectDetailsModal
        project={viewingItem}
        onClose={() => setViewingItem(null)}
      />

      {/* Reference-Code-Only Edit Modal (allowed even on Approved AIPs) */}
      <Modal
        isOpen={refEditItem !== null}
        onClose={() => !refEditSaving && setRefEditItem(null)}
        title="Edit AIP Reference Code"
        size="md"
      >
        {refEditItem && (
          <form onSubmit={handleRefEditSave} className="space-y-4">
            <div className="p-3 bg-gray-50 border border-gray-200 rounded-lg text-xs space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold text-gray-500 uppercase">Fiscal Year {refEditItem.aip_year}</span>
                <Badge
                  text={`AIP: ${(refEditItem as any).approval_status || 'Draft'}`}
                  variant={(refEditItem as any).approval_status === 'Approved' ? 'green' : 'gray'}
                />
              </div>
              <p className="font-bold text-gray-900 text-sm">{refEditItem.title}</p>
            </div>

            {refEditError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 font-semibold">
                {refEditError}
              </div>
            )}

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 mb-1.5">
                AIP Reference Code
              </label>
              <input
                type="text"
                value={refEditValue}
                onChange={(e) => setRefEditValue(e.target.value)}
                placeholder="Ex. 1000-1.2"
                maxLength={100}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-base sm:text-sm font-mono focus:outline-none focus:ring-1 focus:ring-brand-primary"
                autoFocus
              />
              <p className="text-[11px] text-gray-500 mt-1.5">
                Updating the AIP Reference Code does not modify approval status, allocated budget, funding status, or financial totals.
              </p>
            </div>

            <div className="flex flex-col-reverse sm:flex-row justify-end gap-2.5 pt-3 border-t border-gray-150">
              <button
                type="button"
                disabled={refEditSaving}
                onClick={() => setRefEditItem(null)}
                className="w-full sm:w-auto px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={refEditSaving}
                className="w-full sm:w-auto px-4 py-2 bg-brand-primary text-white text-xs font-bold rounded-lg hover:bg-brand-primary/95 disabled:opacity-50"
              >
                {refEditSaving ? 'Saving...' : 'Save Reference Code'}
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* AIP Submission, Review & Approval Workflow Modal */}
      <AipApprovalModal
        isOpen={isAipApprovalOpen}
        onClose={() => setIsAipApprovalOpen(false)}
        userRole={user?.role || ''}
        initialYear={yearFilter ? parseInt(yearFilter, 10) : null}
        onUpdated={() => {
          invalidateYear(yearFilter || null);
          fetchBudgetItems({ silent: true, forceRefresh: true });
        }}
      />

      {/* AIP Budget Revisions & Price Adjustments Modal */}
      <BudgetRevisionsModal
        isOpen={isRevisionsOpen}
        onClose={() => setIsRevisionsOpen(false)}
        userRole={user?.role || ''}
        projects={budgetItems}
        initialProjectId={revisionModalProjectId}
        onUpdated={() => {
          invalidateYear(yearFilter || null);
          fetchBudgetItems({ silent: true, forceRefresh: true });
        }}
      />

      {/* Delete Confirmation Modal */}
      <Modal
        isOpen={deleteConfirmId !== null}
        onClose={() => setDeleteConfirmId(null)}
        title="Confirm Delete"
        size="sm"
      >
        <div className="text-center">
          <AlertCircle className="w-12 h-12 text-red-500 mx-auto mb-4" />
          <h3 className="text-base font-bold text-gray-800 mb-2">Delete Budget Item?</h3>
          <p className="text-xs text-gray-500 mb-6 leading-relaxed">
            Are you sure you want to permanently delete this budget item? This action is irreversible, and you cannot delete items that contain associated expenditures.
          </p>
          <div className="flex justify-center gap-3">
            <button
              onClick={() => setDeleteConfirmId(null)}
              className="px-4 py-2 border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 transition-colors focus:outline-none"
            >
              No, Keep It
            </button>
            <button
              onClick={handleDeleteConfirm}
              className="px-4 py-2 bg-red-600 text-white text-xs font-bold rounded-lg hover:bg-red-700 transition-colors focus:outline-none shadow-sm"
            >
              Yes, Delete It
            </button>
          </div>
        </div>
      </Modal>

      <DocumentPreviewModal
        docId={previewDoc?.id ?? null}
        initialTitle={previewDoc?.title}
        onClose={() => setPreviewDoc(null)}
        onUpdated={() => docProject && refreshDocModalProject(docProject.id)}
      />
    </div>
  );
};

export default Budget;
