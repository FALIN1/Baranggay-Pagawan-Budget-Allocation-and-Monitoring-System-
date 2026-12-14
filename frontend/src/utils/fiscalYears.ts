/**
 * Shared Fiscal Year defaults and ordering helpers across BPBAMS.
 */
export const DEFAULT_FISCAL_YEAR = 2025;

export const FALLBACK_FISCAL_YEARS: number[] = [2025, 2024, 2023, 2022, 2021, 2020];

/**
 * Normalizes and sorts fiscal years in descending order with 2025 prioritized at the top
 * when present, followed by 2024, 2023, and earlier years.
 */
export function normalizeFiscalYears(years: Array<number | string | null | undefined>): number[] {
  const unique = Array.from(
    new Set(
      (years || [])
        .map((y) => Number(y))
        .filter((y) => Number.isInteger(y) && y >= 1900 && y <= 9999)
    )
  ).sort((a, b) => b - a);

  if (unique.includes(DEFAULT_FISCAL_YEAR)) {
    return [DEFAULT_FISCAL_YEAR, ...unique.filter((y) => y !== DEFAULT_FISCAL_YEAR)];
  }
  return unique;
}
