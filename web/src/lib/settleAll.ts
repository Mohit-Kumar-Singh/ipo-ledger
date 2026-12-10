// "Settle all" for one person on the Payouts page: what has to be written so
// that everything with them on one side reads as done.
import { SETTLED_EPSILON } from './settlement'
import type { ManualTransactionDirection, ManualTransactionSide } from '../types/database'

export interface SettleAllPlan {
  side: ManualTransactionSide
  // Net money that actually changes hands.
  total: number
  // Applications with something still owed — each gets its full balance logged.
  applicationIds: string[]
  // The person's total can be less (or more) than the sum of those balances
  // when they were already paid ahead on one IPO or through a manual entry.
  // This one manual entry makes the books match the money that really moved.
  adjustment: { direction: ManualTransactionDirection; amount: number } | null
}

export function planSettleAll(
  side: ManualTransactionSide,
  group: { total: number; ipos: { amount: number; applicationId?: string }[] },
): SettleAllPlan | null {
  if (group.total <= SETTLED_EPSILON) return null
  const owed = group.ipos.filter((i) => i.applicationId && i.amount > SETTLED_EPSILON)
  // What would be left on this person after logging every owed application.
  const left = group.total - owed.reduce((s, i) => s + i.amount, 0)
  let adjustment: SettleAllPlan['adjustment'] = null
  if (Math.abs(left) > SETTLED_EPSILON) {
    // Same signs as netBothSides: on the funder side money from them adds to
    // the balance, on the holder side money to them does.
    const raises = side === 'funder' ? 'from_person' : 'to_person'
    const lowers = side === 'funder' ? 'to_person' : 'from_person'
    adjustment = { direction: left < 0 ? raises : lowers, amount: Math.abs(left) }
  }
  return { side, total: group.total, applicationIds: owed.map((i) => i.applicationId!), adjustment }
}
