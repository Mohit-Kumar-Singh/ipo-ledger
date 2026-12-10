import { parseGmpPercent } from './ipoGmp'

// New IPOs ipoji already shows below this aren't worth tracking. Saved ones
// are always updated. Mirrored in supabase/functions/auto-import-ipos.
export const MIN_SYNC_GMP_PERCENT = 10

export function isImportEligible(
  c: { open_date: string | null; close_date: string | null; lot_size: number | null; gmp: string | null },
  alreadyAdded: boolean,
): boolean {
  if (c.open_date == null || c.close_date == null || c.lot_size == null) return false
  if (alreadyAdded) return true
  const gmpPercent = parseGmpPercent(c.gmp)
  return gmpPercent == null || gmpPercent >= MIN_SYNC_GMP_PERCENT
}
