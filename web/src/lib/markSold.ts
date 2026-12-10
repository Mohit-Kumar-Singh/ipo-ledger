// The one place that says who may mark a sale and how it is saved — shared by
// the Allotment board and the Dashboard so the two can't drift apart.
import { supabase } from './supabase'
import { friendlyError } from './friendlyError'
import { sameIdentity } from './applicationAttribution'
import type { AllotmentBoardRow } from '../types/database'

// Mirrors applications' RLS write policy (p_apps_member_write): admin, or the
// demat account's own linked user. A funder-only viewer is read-only.
export function canMarkSold(
  row: Pick<AllotmentBoardRow, 'demat_linked_user_id'>,
  isAdmin: boolean,
  userId: string | undefined,
): boolean {
  return isAdmin || (!!userId && row.demat_linked_user_id === userId)
}

// Profit split starts "on" when the funder isn't the person doing the
// accounting. sameIdentity (fuzzy), not namesMatch: a bank account's holder
// name routinely shortens the registered profile name.
export function defaultSplitWithFunder(
  row: Pick<AllotmentBoardRow, 'bank_account_holder_name'>,
  profileName: string,
): boolean {
  return !!row.bank_account_holder_name && !sameIdentity(row.bank_account_holder_name, profileName)
}

// Saves the sale price and marks the whole application sold. Conditional on
// the status the viewer saw, so a stale screen can't overwrite a newer change
// (e.g. part sales recorded meanwhile). Returns a message to show, or null.
export async function saveSalePrice(
  row: Pick<AllotmentBoardRow, 'application_id' | 'holder_name' | 'status'>,
  pricePerShare: number,
  split: boolean,
): Promise<string | null> {
  const fallback = `Couldn't save the sale for ${row.holder_name}. Please try again.`
  const { data, error } = await supabase
    .from('applications')
    .update({
      sell_price: Math.round(pricePerShare * 100) / 100,
      status: 'SOLD',
      split_profit_with_funder: split,
    })
    .eq('id', row.application_id)
    .eq('status', row.status)
    .select('id')
  if (error) return friendlyError(error, fallback)
  if (!data?.length) {
    return `${row.holder_name}'s application changed in the meantime, so the sale wasn't saved. Refresh and try again.`
  }
  return null
}
