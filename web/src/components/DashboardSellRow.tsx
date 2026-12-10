// One row of the Dashboard's "Allotted, not yet sold" list, with the sale
// entry right there. Same rules and same writes as the Allotment board
// (lib/markSold.ts, SoldForm, the add_application_sell RPC).
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { SoldForm, sellPricePerShareFrom, type SoldFormState } from './SoldForm'
import { canMarkSold, defaultSplitWithFunder, saveSalePrice } from '../lib/markSold'
import { allottedShares, summariseSells } from '../lib/partialSells'
import { supabase } from '../lib/supabase'
import { friendlyError } from '../lib/friendlyError'
import { showToast } from '../lib/toast'
import { nowIst } from '../lib/ipoStatus'
import { firstIpoWord } from '../lib/ipoDisplayName'
import { formatShortDate } from '../lib/formatDate'
import type { AllotmentBoardRow, ApplicationSell } from '../types/database'

export function DashboardSellRow({
  row,
  isAdmin,
  userId,
  profileName,
  onSaved,
}: {
  row: AllotmentBoardRow
  isAdmin: boolean
  userId: string | undefined
  profileName: string
  // Refreshes the Dashboard's figures; resolves once they're up to date.
  onSaved: (applicationId: string) => Promise<void>
}) {
  const [open, setOpen] = useState<'all' | 'part' | null>(null)
  const [form, setForm] = useState<SoldFormState>({ mode: 'total', sellPrice: '', totalPayout: '', split: false })
  const [saving, setSaving] = useState(false)

  // Part sales are admin-only (add_application_sell). Once some shares are
  // sold the rest can only be recorded the same way, so a holder gets no
  // button on a PARTIALLY_SOLD row.
  const canSell = row.status === 'PARTIALLY_SOLD' ? isAdmin : canMarkSold(row, isAdmin, userId)
  const actionLabel =
    row.status === 'PARTIALLY_SOLD' ? 'Sell rest' : row.status === 'SOLD' ? 'Add price' : 'Mark sold'

  function openForm() {
    if (row.status === 'PARTIALLY_SOLD') {
      setOpen('part')
      return
    }
    setForm({
      mode: 'total',
      sellPrice: '',
      totalPayout: '',
      split: row.status === 'SOLD' ? row.split_profit_with_funder : defaultSplitWithFunder(row, profileName),
    })
    setOpen('all')
  }

  async function done() {
    await onSaved(row.application_id)
    setOpen(null)
    showToast(`Saved the sale for ${row.holder_name}.`, 'good')
  }

  async function saveAll() {
    const perShare = sellPricePerShareFrom(form, row)
    if (!perShare) return
    setSaving(true)
    const error = await saveSalePrice(row, perShare, form.split)
    if (error) showToast(error, 'critical')
    else await done()
    setSaving(false)
  }

  return (
    <div className="card stagger-item p-4 text-sm">
      <div className="flex items-center gap-3">
        <div className="icon-badge icon-badge-warning shrink-0 text-xs font-semibold" style={{ width: '2rem', height: '2rem' }}>
          {row.holder_name[0]?.toUpperCase()}
        </div>
        <Link to="/allotment" className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-0.5">
          <span className="font-medium" style={{ color: 'var(--ink-primary)' }}>
            {row.holder_name}
            {row.self_sell && (
              <span
                className="badge badge-info ml-1.5 px-1.5 py-0 text-[10px] leading-4"
                title="The holder will sell these shares themselves"
              >
                Self-sell
              </span>
            )}
          </span>
          <span style={{ color: 'var(--ink-muted)' }}>
            {firstIpoWord(row.company_name)} ·{' '}
            {row.status === 'SOLD'
              ? 'sold, price missing'
              : `${row.status === 'PARTIALLY_SOLD' ? 'partly sold · ' : ''}listing ${
                  row.listing_date ? formatShortDate(row.listing_date, { weekday: 'long' }) : '—'
                }`}
          </span>
        </Link>
        {canSell && !open && (
          <button type="button" onClick={openForm} className="btn-secondary shrink-0 px-3 py-1.5 text-xs">
            {actionLabel}
          </button>
        )}
      </div>

      {open === 'all' && (
        <>
          <SoldForm
            row={row}
            form={form}
            onChange={setForm}
            onCancel={() => setOpen(null)}
            onSave={saveAll}
            saving={saving}
            profitPersonName={isAdmin ? profileName : ''}
            isAdmin={isAdmin}
          />
          {isAdmin && row.status === 'ALLOTTED' && (
            <button type="button" onClick={() => setOpen('part')} className="link-accent mt-2 text-xs font-medium">
              Sold only some shares?
            </button>
          )}
        </>
      )}

      {open === 'part' && <PartSaleForm row={row} onCancel={() => setOpen(null)} onSaved={done} />}
    </div>
  )
}

function PartSaleForm({
  row,
  onCancel,
  onSaved,
}: {
  row: AllotmentBoardRow
  onCancel: () => void
  onSaved: () => Promise<void>
}) {
  // Same cache key as the Allotment board's PartialSells.
  const sellsQuery = useQuery({
    queryKey: ['applicationSells', row.application_id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('application_sells')
        .select('*')
        .eq('application_id', row.application_id)
        .order('sold_on', { ascending: true })
        .order('created_at', { ascending: true })
      if (error) throw error
      return (data ?? []) as ApplicationSell[]
    },
  })
  const remaining = sellsQuery.data ? summariseSells(row, sellsQuery.data).remainingShares : null
  // null = untouched: "sell rest" starts filled with what's left.
  const [typedShares, setTypedShares] = useState<string | null>(null)
  const shares =
    typedShares ?? (row.status === 'PARTIALLY_SOLD' && remaining != null ? String(remaining) : '')
  const [price, setPrice] = useState('')
  const [date, setDate] = useState(() => nowIst().dateStr)
  const [saving, setSaving] = useState(false)

  async function submit() {
    const count = Number(shares)
    if (!Number.isInteger(count) || count <= 0 || !(Number(price) > 0)) {
      showToast('Enter a share count and a price, both greater than zero.', 'critical')
      return
    }
    if (remaining != null && count > remaining) {
      showToast(`Only ${remaining.toLocaleString('en-IN')} shares are left to sell.`, 'critical')
      return
    }
    setSaving(true)
    const { error } = await supabase.rpc('add_application_sell', {
      p_application_id: row.application_id,
      p_shares: count,
      p_price: Number(price),
      p_sold_on: date,
      p_note: null,
    })
    if (error) showToast(friendlyError(error, `Couldn't save that sale. Please try again.`), 'critical')
    else await onSaved()
    setSaving(false)
  }

  return (
    <div className="mt-3 space-y-2 border-t pt-3" style={{ borderColor: 'var(--border)' }}>
      <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
        {sellsQuery.isError
          ? `Couldn't check how many shares are left. Close this and try again.`
          : remaining == null
            ? 'Checking how many shares are left…'
            : `${remaining.toLocaleString('en-IN')} of ${allottedShares(row).toLocaleString('en-IN')} shares left to sell`}
      </p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <label className="text-xs" style={{ color: 'var(--ink-muted)' }}>
          Shares sold
          <input
            type="number"
            min={1}
            step="1"
            inputMode="numeric"
            value={shares}
            onChange={(e) => setTypedShares(e.target.value)}
            className="input mt-1 block w-full"
          />
        </label>
        <label className="text-xs" style={{ color: 'var(--ink-muted)' }}>
          Price per share
          <input
            type="number"
            min={0}
            step="0.01"
            inputMode="decimal"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            className="input mt-1 block w-full"
          />
        </label>
        <label className="col-span-2 text-xs sm:col-span-1" style={{ color: 'var(--ink-muted)' }}>
          Sold on
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="input mt-1 block w-full" />
        </label>
      </div>
      <div className="flex gap-3">
        <button
          type="button"
          onClick={submit}
          disabled={saving || remaining == null || !shares || !price}
          className="btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button type="button" onClick={onCancel} className="text-xs font-medium" style={{ color: 'var(--ink-muted)' }}>
          Cancel
        </button>
      </div>
    </div>
  )
}
