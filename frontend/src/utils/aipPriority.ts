/**
 * AIP list priority arrangement (display ordering only).
 *
 * Frontend mirror of `backend/src/utils/aipPriority.js`. The backend list
 * endpoint is the authoritative source of ordering; this mirror keeps the
 * same arrangement for data already held client-side (cached lists and
 * in-place edits) so the displayed order never flips after an update.
 *
 * Priority groups, highest first:
 *   0. Approved AIPs with complete required documents.
 *   1. AIPs not yet approved but with complete required documents.
 *   2. AIPs with incomplete required documents (whether approved or not).
 *
 * Within each group the original submission/creation order is preserved
 * (oldest `created_at` first, then smallest `id`). Sorting is deterministic
 * and stable (original index is the final tie-breaker), never mutates the
 * caller's array, and never changes any record, status, value, or date.
 * Completeness uses the existing `documents_complete` flag from the API;
 * approval uses the existing `approval_status` field.
 */

export interface AipPriorityItem {
  id?: number | string | null;
  approval_status?: string | null;
  documents_complete?: boolean | null;
  created_at?: string | Date | null;
}

export function isApprovedAip(item: AipPriorityItem): boolean {
  return String(item?.approval_status ?? '').trim().toLowerCase() === 'approved';
}

export function getAipPriorityRank(item: AipPriorityItem): number {
  // Group 3 (incomplete) applies regardless of approval state.
  if (!item || item.documents_complete !== true) return 2;
  // Group 1 (approved + complete) then Group 2 (not yet approved + complete).
  return isApprovedAip(item) ? 0 : 1;
}

function parseTimeMs(value: string | Date | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

function parseIdValue(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function compareAipPriority(a: AipPriorityItem, b: AipPriorityItem): number {
  const rankDiff = getAipPriorityRank(a) - getAipPriorityRank(b);
  if (rankDiff !== 0) return rankDiff;

  // Oldest first within the group. Records with a known creation time sort
  // before records without one; two missing/invalid times fall through.
  const timeA = parseTimeMs(a?.created_at);
  const timeB = parseTimeMs(b?.created_at);
  if (timeA !== null && timeB !== null && timeA !== timeB) return timeA - timeB;
  if (timeA !== null && timeB === null) return -1;
  if (timeA === null && timeB !== null) return 1;

  // Bulk-created rows can share one created_at timestamp; the auto-increment
  // id then reflects the original insertion/submission order.
  const idA = parseIdValue(a?.id);
  const idB = parseIdValue(b?.id);
  if (idA !== null && idB !== null && idA !== idB) return idA - idB;
  if (idA !== null && idB === null) return -1;
  if (idA === null && idB !== null) return 1;

  return 0;
}

export function sortByAipPriority<T extends AipPriorityItem>(items: readonly T[]): T[] {
  if (!Array.isArray(items)) return items as T[];
  // Decorate with the original index so the result is fully stable even on
  // engines/runtimes where Array.prototype.sort stability cannot be assumed,
  // and so the caller's array is left untouched.
  return items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => compareAipPriority(left.item, right.item) || (left.index - right.index))
    .map((entry) => entry.item);
}
