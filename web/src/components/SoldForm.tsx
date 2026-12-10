import { computeProfitSplit, effectiveSplitWithFunder, payoutCutContact } from '../lib/profitSplit'
import type { AllotmentBoardRow } from '../types/database'
import { SaleAmountField, sellPricePerShareFromEntry } from './SaleAmountField'
import { Stat } from './Stat'

// Sale entry supports two equivalent ways in: a per-share price (with share
// count/invested amount shown as reference) or the total payout received —
// whichever's easier to type in from the broker's contract note. Both funnel
// into the same stored per-share `sell_price`.
export interface SoldFormState {
  mode: 'total' | 'perShare'
  sellPrice: string
  totalPayout: string
  split: boolean
}

export function sellPricePerShareFrom(form: SoldFormState, row: AllotmentBoardRow): number {
  return sellPricePerShareFromEntry(form.mode, form.sellPrice, form.totalPayout, row.lot_size * row.lots)
}

// The sale-price form used by the Allotment board and the Dashboard.
export function SoldForm({
  row,
  form,
  onChange,
  onCancel,
  onSave,
  saving,
  profitPersonName,
  isAdmin,
}: {
  row: AllotmentBoardRow
  form: SoldFormState
  onChange: (next: SoldFormState) => void
  onCancel: () => void
  onSave: () => void
  saving: boolean
  profitPersonName: string
  isAdmin: boolean
}) {
  const shares = row.lot_size * row.lots
  const preview = computeProfitSplit({
    sellPricePerShare: sellPricePerShareFrom(form, row),
    lotSize: row.lot_size,
    lots: row.lots,
    bidAmount: row.bid_amount ?? 0,
    // Genuinely nullable — demat_accounts has no funder-visibility RLS
    // policy, so a non-admin viewer's own copy of a row they didn't
    // personally link (funded but don't own) can come back with this
    // null, which without a fallback silently skipped the demat holder's
    // cut in this preview.
    cutPercent: row.profit_share_percent ?? 25,
    dematHolderName: row.holder_name,
    funderName: row.bank_account_holder_name,
    profitPersonName,
    splitWithFunder: effectiveSplitWithFunder(row, form.split),
  })
  const hasEntry = form.mode === 'total' ? Number(form.totalPayout) > 0 : Number(form.sellPrice) > 0

  return (
    <div className="mt-3 space-y-3 border-t pt-3" style={{ borderColor: 'var(--border)' }}>
      <SaleAmountField
        mode={form.mode}
        onModeChange={(mode) => onChange({ ...form, mode })}
        sellPrice={form.sellPrice}
        onSellPriceChange={(sellPrice) => onChange({ ...form, sellPrice })}
        totalPayout={form.totalPayout}
        onTotalPayoutChange={(totalPayout) => onChange({ ...form, totalPayout })}
        shares={shares}
        invested={Math.round(row.bid_amount ?? 0)}
        extra={
          row.account_manager_case_type !== 'CASE_2' &&
          preview.hasFunder &&
          !preview.isFunderSelf && (
            <label className="flex items-center gap-2 pb-2 text-xs" style={{ color: 'var(--ink-secondary)' }}>
              <input
                type="checkbox"
                checked={form.split}
                onChange={(e) => onChange({ ...form, split: e.target.checked })}
              />
              Split remaining 50/50 with {row.bank_account_holder_name}
            </label>
          )
        }
      />

      {hasEntry && (
        <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4" style={{ color: 'var(--ink-secondary)' }}>
          <Stat label="Total sold" value={preview.totalSoldAmount} />
          <Stat label="Gross profit" value={preview.grossProfit} signed />
          <Stat
            label={`${payoutCutContact(row).name}'s cut (${row.profit_share_percent ?? 25}%)`}
            value={preview.dematCutAmount}
            note={preview.isDematHolderSelf ? 'self' : undefined}
          />
          {/* Admin-only — same reasoning as SoldBreakdown's own "Your share"
              (below, post-save): preview.profitPersonShare is the admin's
              own cut regardless of who's filling out this form, and the
              account owner marking their own sale is a real, reachable
              case here (canMark allows the demat owner, not just admin). */}
          {isAdmin && <Stat label="Your share" value={preview.profitPersonShare} signed />}
        </div>
      )}

      <div className="flex gap-3">
        <button
          onClick={onSave}
          disabled={saving || !hasEntry}
          className="btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button onClick={onCancel} className="text-xs font-medium" style={{ color: 'var(--ink-muted)' }}>
          Cancel
        </button>
      </div>
    </div>
  )
}
