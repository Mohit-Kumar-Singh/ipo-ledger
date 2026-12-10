// A dedicated, portal-wide view of every payout obligation from a SOLD
// application — the demat holder's cut, and the funder's 50/50 share when
// applicable — across every IPO at once, not just whichever one happens to
// be selected on the Allotment board. That page's "Sold status & payouts"
// section already does the per-IPO version of this; this page is the
// running ledger: what's still owed, to whom, and (once marked) a paid
// history — so nothing has to be reconstructed by memory or by clicking
// through every settled IPO one at a time.
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { FunderPayoutsPage } from './FunderPayoutsPage'
import {
  ChevronDownIcon,
  SearchIcon,
  BellIcon,
  PaperAirplaneIcon,
  CheckCircleFillIcon,
  PlusCircleIcon,
  XIcon,
} from '@primer/octicons-react'
import { showToast } from '../../lib/toast'
import { friendlyError } from '../../lib/friendlyError'
import { confirmDialog } from '../../lib/confirmDialog'
import { supabase } from '../../lib/supabase'
import { computeProfitSplit } from '../../lib/profitSplit'
import { sendCustomWhatsapp } from '../../lib/dispatchWhatsapp'
import { payoutMessage } from './AllotmentBoardPage'
import { effectiveSplitWithFunder, payoutCutContact } from '../../lib/profitSplit'
import { sameIdentity } from '../../lib/applicationAttribution'
import { usePayoutsData } from '../../lib/usePayoutsData'
import { useDematAccounts, useBankAccounts } from '../../lib/queries'
import { Combobox, type ComboboxOption } from '../../components/Combobox'
import {
  buildUnrealizedProfitLines,
  expectedProfitBreakdown,
  type UnrealizedProfitLine,
  type buildFunderAllottedCards,
} from '../../lib/expectedProfit'
import {
  settledPaidFlags,
  resolvedPaidFlags,
  remainingFromPayments,
  isCardBalanced,
  SETTLED_EPSILON,
  PAYMENT_KIND_LABELS,
  type SettlementCard,
  type IpoSettlementGroup,
} from '../../lib/settlement'
import { markSideSettled, logSettlementPayment, type SettleSide } from '../../lib/settlementActions'
import { planSettleAll, type SettleAllPlan } from '../../lib/settleAll'
import type {
  AllotmentBoardRow,
  SettlementPayment,
  SettlementPaymentKind,
  ManualTransaction,
  ManualTransactionDirection,
  ManualTransactionSide,
} from '../../types/database'
import { InlineSpinner, Skeleton } from '../../components/PageSpinner'
import { SegmentedControl } from '../../components/SegmentedControl'
import { buildPayoutAnalytics, resolveDateRange, type DateRangePreset } from '../../lib/payoutAnalytics'
import { formatShortDate } from '../../lib/formatDate'
import { firstIpoWord } from '../../lib/ipoDisplayName'

interface PayoutLine {
  applicationId: string
  kind: SettleSide
  recipient: string
  phone: string | null
  ipoName: string
  // The FULL obligation for that side (SettlementCard.amountFromHolder /
  // amountToFunder) — NOT the holder's cut or the funder's profit share
  // alone. Before this fix this was result.dematCutAmount/funderShare,
  // which quietly showed a much smaller number than what "Mark paid" here
  // actually settles (and, worse, what markPaid actually WROTE): the raw
  // applications.update() this button used to call flipped a flag whose
  // real meaning (since migration 0078) is "the whole side is settled," not
  // "the cut got paid" — so the number on screen and the obligation the
  // flag actually represents had already drifted apart before the button
  // was ever clicked.
  amount: number
  paid: boolean
  row: AllotmentBoardRow
  result: ReturnType<typeof computeProfitSplit>
}

// Same per-line grouping AllotmentBoardPage's SoldBreakdown shows one IPO at
// a time, run across every SOLD row instead — but the amount/paid state now
// comes straight from the same settlementCards (by applicationId) every
// other section on this page reads, instead of re-deriving a second,
// independently-computed figure from the raw demat_cut_paid/funder_share_paid
// flags. `result` is still computed locally (not pulled off the card) purely
// so the "Message" button below can keep sending the existing cut/share
// WhatsApp text (payoutMessage) unchanged — that message already states the
// full amount-to-send-back itself, so this was never the wrong number, just
// this list's own on-screen display of it.
function buildPayoutLines(
  rows: AllotmentBoardRow[],
  profitPersonName: string,
  cardsByApp: Map<string, SettlementCard>,
): PayoutLine[] {
  const lines: PayoutLine[] = []
  for (const r of rows) {
    if (r.sell_price == null) continue
    const card = cardsByApp.get(r.application_id)
    if (!card) continue
    const result = computeProfitSplit({
      sellPricePerShare: r.sell_price,
      lotSize: r.lot_size,
      lots: r.lots,
      bidAmount: r.bid_amount ?? 0,
      cutPercent: r.profit_share_percent ?? 25,
      dematHolderName: r.holder_name,
      funderName: r.bank_account_holder_name,
      profitPersonName,
      splitWithFunder: effectiveSplitWithFunder(r, r.split_profit_with_funder),
    })
    if (!card.isDematHolderSelf && card.amountFromHolder > SETTLED_EPSILON) {
      const cutContact = payoutCutContact(r)
      lines.push({
        applicationId: r.application_id,
        kind: 'holder_to_admin',
        recipient: cutContact.name,
        phone: cutContact.phone,
        ipoName: r.company_name,
        amount: card.amountFromHolder,
        paid: card.remainingFromHolder <= SETTLED_EPSILON,
        row: r,
        result,
      })
    }
    if (card.hasFunder && !card.isFunderSelf && card.amountToFunder > SETTLED_EPSILON) {
      lines.push({
        applicationId: r.application_id,
        kind: 'admin_to_funder',
        recipient: r.bank_account_holder_name ?? 'Unknown',
        phone: r.bank_account_phone,
        ipoName: r.company_name,
        amount: card.amountToFunder,
        paid: card.remainingToFunder <= SETTLED_EPSILON,
        row: r,
        result,
      })
    }
  }
  return lines
}

function rupees(n: number): string {
  const sign = n < 0 ? '−' : ''
  return `${sign}₹${Math.round(Math.abs(n)).toLocaleString('en-IN')}`
}

// Module-level, not per-render — same reasoning as v1.186.0's other
// stable-empty-fallback fixes (an inline `?? []`/`?? {}` allocates a fresh
// reference on every render while the query has no data yet, which is an
// unstable dependency for anything downstream that memoizes on it).
const EMPTY_BOARD_ROWS: AllotmentBoardRow[] = []

type PayoutsTab = 'settle' | 'ipo' | 'profit'

interface SettlementPartyGroup {
  name: string
  phone: string | null
  total: number
  // applicationId is only ever set for the real, confirmed side (netSettlementByParty) —
  // it's what lets "Mark received"/"Mark sent" below log a real settlement_payments row
  // against the right application. The GMP/live-price "Expected" groups
  // (groupExpectedByFunder/groupExpectedByHolder) have nothing to settle yet, so they
  // leave it undefined and get no such button.
  ipos: { ipoName: string; amount: number; applicationId?: string; manualId?: string }[]
}

// Net per real person, NOT per application — a person with two applications
// (one still owed +5000, one overpaid -1910) nets to 3090, not 5000 (the old
// per-card Math.max(0, ...) sum lost the second application's credit
// entirely, the exact bug Dashboard's own buildPendingPayouts already fixed
// the same way). Returns everyone with a nonzero net; positive is still
// owed, negative is overpaid.
function netSettlementByParty(cards: SettlementCard[], side: 'funder' | 'holder'): Map<string, SettlementPartyGroup> {
  const byName = new Map<string, SettlementPartyGroup>()
  for (const c of cards) {
    const name = side === 'funder' ? c.funderName : c.holderName
    const phone = side === 'funder' ? c.funderPhone : c.holderPhone
    const remaining = side === 'funder' ? c.remainingToFunder : c.remainingFromHolder
    const applicable = side === 'funder' ? c.hasFunder && !c.isFunderSelf : !c.isDematHolderSelf
    if (!applicable || !name || Math.abs(remaining) <= SETTLED_EPSILON) continue
    if (!byName.has(name)) byName.set(name, { name, phone, total: 0, ipos: [] })
    const g = byName.get(name)!
    if (!g.phone && phone) g.phone = phone
    g.total += remaining
    g.ipos.push({ ipoName: c.ipoName, amount: remaining, applicationId: c.applicationId })
  }
  return byName
}

// Exact (case-insensitive) name first. The loose first-name match
// (sameIdentity — "Mohit" vs "Mohit Kumar Singh") is only trusted when it
// points at exactly ONE person — if two people share a first name, guessing
// could credit the wrong one.
function findPerson(byName: Map<string, SettlementPartyGroup>, personName: string): SettlementPartyGroup | undefined {
  const want = personName.trim().toLowerCase()
  const groups = Array.from(byName.values())
  const exact = groups.find((g) => g.name.trim().toLowerCase() === want)
  if (exact) return exact
  const loose = groups.filter((g) => sameIdentity(g.name, personName))
  return loose.length === 1 ? loose[0] : undefined
}

// Both sides' per-person nets with manual_transactions (migration 0104) folded
// in — money that isn't tied to any application (a bulk repayment, an
// advance, a debt never logged against an IPO, or an overpayment going back).
//
// Which side an entry lands on: its own `side` when set (0113); otherwise
// wherever the person already appears, if that's exactly one side; otherwise
// by direction ('from_person' → holder side, 'to_person' → funder side, the
// original 0104 rule). On the funder side money you sent reduces what you
// owe them and money they sent you adds to it; on the holder side it's the
// mirror. A person with no IPO line on that side gets a standalone row.
function netBothSides(cards: SettlementCard[], manualTransactions: ManualTransaction[]) {
  const funders = netSettlementByParty(cards, 'funder')
  const holders = netSettlementByParty(cards, 'holder')
  for (const t of manualTransactions) {
    if (t.amount <= 0) continue
    const onFunder = findPerson(funders, t.person_name)
    const onHolder = findPerson(holders, t.person_name)
    const side: ManualTransactionSide =
      t.side ??
      (onFunder && !onHolder ? 'funder' : onHolder && !onFunder ? 'holder' : t.direction === 'from_person' ? 'holder' : 'funder')
    const byName = side === 'funder' ? funders : holders
    let g = side === 'funder' ? onFunder : onHolder
    if (!g) {
      g = { name: t.person_name, phone: null, total: 0, ipos: [] }
      byName.set(t.person_name, g)
    }
    const reduces = side === 'funder' ? t.direction === 'to_person' : t.direction === 'from_person'
    const delta = reduces ? -t.amount : t.amount
    g.total += delta
    g.ipos.push({ ipoName: 'Manual entry', amount: delta, manualId: t.id })
  }
  return { funderNets: Array.from(funders.values()), holderNets: Array.from(holders.values()) }
}

interface FunderCompactLine {
  ipoName: string
  // RAW remaining, not Math.max(0, ...) — can be negative when that
  // application was overpaid. Callers net these per person before clamping;
  // clamping here would drop an overpayment's credit and make this list
  // disagree with the netted "Still to send funders" total on this very
  // same page (Avinash: −1,910 + 3,667 nets to 1,757, not 3,667).
  remaining: number
  sent: number
}
interface FunderCompactGroup {
  name: string
  phone: string | null
  lines: FunderCompactLine[]
}

// Every funder with a SOLD application, regardless of settled status — the
// dropdown list under the top summary card, so a fully-paid funder is still
// visible (just shows "Sent" with nothing left to send) instead of only
// ever showing up while still owed money (groupSettlementByParty's own job).
function groupAllFundersCompact(cards: SettlementCard[]): FunderCompactGroup[] {
  const byName = new Map<string, FunderCompactGroup>()
  for (const c of cards) {
    if (!c.hasFunder || c.isFunderSelf || !c.funderName) continue
    if (!byName.has(c.funderName)) byName.set(c.funderName, { name: c.funderName, phone: c.funderPhone, lines: [] })
    const g = byName.get(c.funderName)!
    if (!g.phone && c.funderPhone) g.phone = c.funderPhone
    g.lines.push({ ipoName: c.ipoName, remaining: c.remainingToFunder, sent: c.amountToFunder - c.remainingToFunder })
  }
  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name))
}

// Same SettlementPartyGroup shape as groupSettlementByParty above (so it
// can reuse the same SettlementPartyList component) but for the ESTIMATED
// allotted-not-yet-sold projection instead of the real settlement ledger —
// amountToReturn is expectedProfitBreakdown's "principal + this funder's
// own profit share," i.e. the same total groupSettlementByParty's
// remainingToFunder represents, just projected instead of confirmed.
function groupExpectedByFunder(
  cards: ReturnType<typeof buildFunderAllottedCards>,
  livePriceBySymbol: Record<string, number | null>,
): SettlementPartyGroup[] {
  const byName = new Map<string, SettlementPartyGroup>()
  for (const c of cards) {
    // Same skip groupAllFundersCompact already applies to the real, sold
    // side of this same ledger — no third party to send anything to when
    // the admin funded their own tracked application.
    if (c.isFunderSelf) continue
    const livePrice = c.symbol ? (livePriceBySymbol[c.symbol] ?? null) : null
    const amount = expectedProfitBreakdown(c, livePrice).amountToReturn
    if (amount <= 0) continue
    if (!byName.has(c.funderName)) byName.set(c.funderName, { name: c.funderName, phone: c.phone, total: 0, ipos: [] })
    const g = byName.get(c.funderName)!
    if (!g.phone && c.phone) g.phone = c.phone
    g.total += amount
    g.ipos.push({ ipoName: c.ipoName, amount })
  }
  return Array.from(byName.values()).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
}

// Mirror of groupExpectedByFunder above, but for the account holder's own
// cut of an allotted-not-yet-sold application — the funder-card projection
// above can't attribute this precisely per holder (one card can cover
// several holders funded by the same person), so this reads straight off
// the per-application unrealizedLines instead, which already has an exact
// holderCut for each real application (see expectedProfit.ts's
// buildUnrealizedProfitLines).
function groupExpectedByHolder(lines: UnrealizedProfitLine[]): SettlementPartyGroup[] {
  const byName = new Map<string, SettlementPartyGroup>()
  for (const l of lines) {
    if (l.holderCut <= 0) continue
    if (!byName.has(l.holderName)) byName.set(l.holderName, { name: l.holderName, phone: l.holderPhone, total: 0, ipos: [] })
    const g = byName.get(l.holderName)!
    if (!g.phone && l.holderPhone) g.phone = l.holderPhone
    g.total += l.holderCut
    g.ipos.push({ ipoName: l.ipoName, amount: l.holderCut })
  }
  return Array.from(byName.values()).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
}

// Shown in place of the whole analytics dashboard while its data is still
// loading, instead of rendering the real cards immediately with every
// number at its empty-array default of 0 and then jumping to the true
// figure the instant the query resolves — that flash-then-jump was the
// actual bug being reported, not anything wrong with the numbers
// themselves. Shaped roughly like the real layout below (skeleton bars
// standing in for each card) so there's no layout shift once it's replaced.
function AnalyticsSkeleton() {
  return (
    <div className="space-y-5">
      <div className="card space-y-3 p-5">
        <Skeleton className="h-3 w-40" />
        <Skeleton className="h-10 w-48" />
        <Skeleton className="h-3 w-56" />
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        <Skeleton className="h-16 rounded-2xl" />
        <Skeleton className="h-16 rounded-2xl" />
      </div>
      <Skeleton className="h-24 rounded-2xl" />
      <div className="grid grid-cols-2 gap-3">
        <Skeleton className="h-16 rounded-2xl" />
        <Skeleton className="h-16 rounded-2xl" />
      </div>
      <Skeleton className="h-40 rounded-2xl" />
    </div>
  )
}

export function PayoutsPage() {
  const {
    isAdmin,
    profile,
    boardQuery,
    rows,
    allRows,
    payments,
    manualTransactions,
    expectedCards,
    livePriceBySymbol,
    case2ManagerIds,
    settlementCards,
    ipoSettlementGroups,
    profitPersonName,
    listingCutoff,
    loading,
    loadError,
    invalidatePayoutsData,
    profileNamesById,
  } = usePayoutsData()
  // Real account holders/funders for the "Log a transaction" person picker
  // — every demat/bank account on file, not just ones with a sold
  // application (manual transactions aren't scoped to SOLD at all). Skipped
  // for a funder-only viewer, who hits the early `!isAdmin` return below and
  // never renders anything that needs this.
  const dematAccountsQuery = useDematAccounts(isAdmin)
  const bankAccountsQuery = useBankAccounts(isAdmin)
  // "Choose from account holder and funder" for the "Log a transaction"
  // person field — every real demat holder and bank/UPI account holder on
  // file, grouped the same way ApplicationsPage's own bank-account Combobox
  // groups things, so a transaction against someone already in the system
  // picks their exact on-file name (no typo for sameIdentity to then fail
  // to match against) instead of being retyped from memory. Deduplicated
  // within each group — the same person can appear as both a holder and a
  // funder (shown once under each heading), which is informative, not a bug.
  const personOptions: ComboboxOption[] = useMemo(() => {
    const seen = new Set<string>()
    const opts: ComboboxOption[] = []
    for (const d of [...(dematAccountsQuery.data ?? [])].sort((a, b) => a.holder_name.localeCompare(b.holder_name))) {
      const key = `holder:${d.holder_name}`
      if (seen.has(key)) continue
      seen.add(key)
      opts.push({ value: d.holder_name, label: d.holder_name, group: 'Account holders' })
    }
    for (const b of [...(bankAccountsQuery.data ?? [])].sort((a, b2) =>
      (a.account_holder_name ?? '').localeCompare(b2.account_holder_name ?? ''),
    )) {
      if (!b.account_holder_name) continue
      const key = `funder:${b.account_holder_name}`
      if (seen.has(key)) continue
      seen.add(key)
      opts.push({ value: b.account_holder_name, label: b.account_holder_name, group: 'Funders' })
    }
    return opts
  }, [dematAccountsQuery.data, bankAccountsQuery.data])
  // Kept in the URL so coming Back from a funder's detail page lands on the
  // same tab instead of resetting to Settle up.
  const [searchParams, setSearchParams] = useSearchParams()
  const tabParam = searchParams.get('tab')
  const tab: PayoutsTab = tabParam === 'ipo' || tabParam === 'profit' ? tabParam : 'settle'
  const setTab = (t: PayoutsTab) =>
    setSearchParams(
      (p) => {
        if (t === 'settle') p.delete('tab')
        else p.set('tab', t)
        return p
      },
      { replace: true },
    )
  const [search, setSearch] = useState('')
  // The "+ Log a transaction" card (icon next to the bell) — a money
  // movement between the admin and anyone, not tied to any application.
  // null = closed; an object (possibly empty) = open, prefilled with it. The
  // overpaid rows' "Log money returned" opens it prefilled.
  const [manualForm, setManualForm] = useState<LogTransactionInitial | null>(null)
  // Keyed applicationId:kind (not applicationId alone) — the same SOLD
  // application can owe both a holder-side and a funder-side amount at
  // once, and each has its own independent "mark settled" action here.
  const [markingSettled, setMarkingSettled] = useState<string | null>(null)

  // Logs the FULL remaining amount on one side of one application as
  // settled — same log_settlement_payment RPC, same paid-flag derivation
  // (settledPaidFlags) as the granular per-application form further down
  // this page (SettlementCardView.logPayment). Deliberately the same
  // single write path rather than a second one that just flips
  // demat_cut_paid/funder_share_paid directly: settlementCards (and every
  // other page that reads settlement_payments — Dashboard, FunderPayoutsPage,
  // AllotmentBoardPage, the analytics dashboard) only ever nets against
  // real settlement_payments rows, so a write that skipped this table would
  // show as "paid" here but leave every one of those other views still
  // showing the full amount outstanding forever.
  async function markCardSettled(applicationId: string, kind: SettleSide) {
    const card = settlementCards.find((c) => c.applicationId === applicationId)
    if (!card) return
    const amount = kind === 'holder_to_admin' ? card.remainingFromHolder : card.remainingToFunder
    if (amount <= SETTLED_EPSILON) return
    setMarkingSettled(`${applicationId}:${kind}`)
    const { error } = await markSideSettled(card, kind)
    setMarkingSettled(null)
    if (error) {
      showToast(error, 'critical')
      return
    }
    showToast(kind === 'holder_to_admin' ? 'Marked as received.' : 'Marked as sent.', 'good')
    invalidatePayoutsData()
  }
  const [settlingName, setSettlingName] = useState<string | null>(null)
  // Everything with one person, both directions, in one go.
  async function settleAll(name: string, plans: SettleAllPlan[]) {
    const lines = plans.map((p) => {
      const n = p.applicationIds.length
      const on = n > 0 ? ` for ${n} IPO application${n === 1 ? '' : 's'}` : ''
      return `${p.side === 'funder' ? 'you sent them' : 'you received'} ${rupees(p.total)}${on}`
    })
    const ok = await confirmDialog(
      `Mark everything with ${name} as done? This records that ${lines.join(' and ')}. Only continue if the money has already moved.`,
      { confirmLabel: 'Mark all done' },
    )
    if (!ok) return
    setSettlingName(name)
    let failure: string | null = null
    for (const plan of plans) {
      const kind: SettleSide = plan.side === 'funder' ? 'admin_to_funder' : 'holder_to_admin'
      for (const id of plan.applicationIds) {
        const card = settlementCards.find((c) => c.applicationId === id)
        if (!card) continue
        failure = (await markSideSettled(card, kind)).error
        if (failure) break
      }
      // Only after every application landed, so a retry starts from true figures.
      if (!failure && plan.adjustment) {
        const { error } = await supabase.from('manual_transactions').insert({
          person_name: name,
          ...plan.adjustment,
          side: plan.side,
          note: 'Settle all: balances earlier payments',
        })
        if (error) failure = friendlyError(error)
      }
      if (failure) break
    }
    setSettlingName(null)
    showToast(
      failure ? `Not everything was marked done. ${failure} Check what's left and try again.` : `All settled with ${name}.`,
      failure ? 'critical' : 'good',
    )
    invalidatePayoutsData()
  }
  // From the unfiltered nets, so a search never narrows what gets settled.
  function settleAllPlansFor(name: string): SettleAllPlan[] {
    const sides = [
      ['funder', funderNets],
      ['holder', holderNets],
    ] as const
    return sides.flatMap(([side, nets]) => {
      const group = nets.find((g) => g.name === name)
      const plan = group ? planSettleAll(side, group) : null
      return plan ? [plan] : []
    })
  }
  const [openIpoRangeIds, setOpenIpoRangeIds] = useState<Set<string>>(new Set())
  function toggleIpoRangeOpen(ipoId: string) {
    setOpenIpoRangeIds((s) => {
      const next = new Set(s)
      if (next.has(ipoId)) next.delete(ipoId)
      else next.add(ipoId)
      return next
    })
  }

  // --- Profit & Payout Analytics dashboard (v1.187.0) ---
  // Default period is This Month -> today, per spec. Everything below is
  // derived from buildPayoutAnalytics (lib/payoutAnalytics.ts), which
  // itself only ever calls INTO existing calculations (computeProfitSplit,
  // buildBookedProfitLines, buildUnrealizedProfitLines, buildSettlementCards)
  // rather than a second profit formula living in this file.
  const [rangePreset, setRangePreset] = useState<DateRangePreset>('this_month')
  const [customStart, setCustomStart] = useState('')
  const [customEnd, setCustomEnd] = useState('')
  const todayIstStr = listingCutoff.todayIstStr
  const range = useMemo(
    () =>
      resolveDateRange(
        rangePreset,
        todayIstStr,
        rangePreset === 'custom' ? { start: customStart || todayIstStr, end: customEnd || todayIstStr } : undefined,
      ),
    [rangePreset, todayIstStr, customStart, customEnd],
  )
  // Only built while the Profit tab is open — it walks every application
  // ever, and nothing on the other two tabs reads it.
  const analytics = useMemo(
    () =>
      tab === 'profit'
        ? buildPayoutAnalytics(
            allRows,
            boardQuery.data ?? EMPTY_BOARD_ROWS,
            payments,
            range,
            profitPersonName,
            case2ManagerIds,
            livePriceBySymbol,
            listingCutoff,
          )
        : null,
    [tab, allRows, boardQuery.data, payments, range, profitPersonName, case2ManagerIds, livePriceBySymbol, listingCutoff],
  )
  const profitByIpoId = useMemo(
    () => new Map((analytics?.ipoBreakdown ?? []).map((b) => [b.ipoId, b.profit])),
    [analytics],
  )
  // Deliberately NOT animated (no count-up): the total used to climb from 0
  // to its value on every open and again whenever a second data load moved
  // it, which read as old/wrong numbers settling. The skeleton covers loading;
  // once data is shown, the figure is the real one.

  // Everything below is memoized on the data it reads, so typing in the
  // search box only re-runs the cheap filter/sort at the end — not the
  // profit-split, per-person netting and projection passes over every row.
  // Above the funder early return so the hook order never changes.
  const adminName = profile?.full_name ?? ''
  // Only kept for the per-IPO paper-plane button in the Settle up lists —
  // it sends the existing detailed cut/share WhatsApp text (payoutMessage).
  const payoutLineByKey = useMemo(() => {
    const cardsByApp = new Map(settlementCards.map((c) => [c.applicationId, c]))
    return new Map(buildPayoutLines(rows, adminName, cardsByApp).map((l) => [`${l.applicationId}:${l.kind}`, l]))
  }, [rows, adminName, settlementCards])

  // Live figures — what's ACTUALLY still outstanding right now, after every
  // logged settlement_payments row, not the gross pre-payment totals. This
  // is the headline "how much do I still need to send to funders" number.
  // Netted PER PERSON first (netSettlementByParty), not per application —
  // summing Math.max(0, ...) per card lost a person's own overpaid
  // application entirely instead of it reducing what they're still owed.
  // Manual transactions net into the same per-person totals — see netBothSides.
  const { funderNets, holderNets } = useMemo(
    () => netBothSides(settlementCards, manualTransactions),
    [settlementCards, manualTransactions],
  )
  const totalStillFromHolder = holderNets.reduce((s, g) => s + Math.max(0, g.total), 0)
  const totalStillToFunder = funderNets.reduce((s, g) => s + Math.max(0, g.total), 0)
  const totalMyProfit = settlementCards.reduce((s, c) => s + c.myProfit, 0)
  // Settle up lists: still-owed people first (largest first), then anyone
  // net-overpaid (shown as "Overpaid" on their own row).
  const searchTerm = search.trim().toLowerCase()
  const { sendGroups, receiveGroups } = useMemo(() => {
    const forSettleList = (nets: SettlementPartyGroup[]) =>
      nets
        .filter((g) => Math.abs(g.total) > SETTLED_EPSILON)
        .filter((g) => !searchTerm || g.name.toLowerCase().includes(searchTerm))
        .sort((a, b) => Number(b.total > 0) - Number(a.total > 0) || Math.abs(b.total) - Math.abs(a.total) || a.name.localeCompare(b.name))
    return { sendGroups: forSettleList(funderNets), receiveGroups: forSettleList(holderNets) }
  }, [funderNets, holderNets, searchTerm])
  const expectedByFunder = useMemo(
    () => groupExpectedByFunder(expectedCards, livePriceBySymbol),
    [expectedCards, livePriceBySymbol],
  )
  // Deliberately NOT analytics.unrealizedLines — that's scoped to whatever
  // date range is selected on the Profit tab, while expectedCards/
  // expectedByFunder above covers every currently-ALLOTTED application
  // regardless of range. Recomputing from allRows here (same un-filtered set
  // expectedCards is built from) keeps both halves of this section on the
  // same scope, so they stay comparable side by side instead of silently
  // disagreeing on which applications they cover.
  const expectedByHolder = useMemo(
    () =>
      groupExpectedByHolder(
        buildUnrealizedProfitLines(
          // PARTIALLY_SOLD included: buildUnrealizedProfitLines projects only the
          // still-held remainder of such a row (the sold tranches are realized,
          // not projected), so this stays "expected on shares still held".
          allRows.filter((r) => r.status === 'ALLOTTED' || r.status === 'PARTIALLY_SOLD'),
          profitPersonName,
          livePriceBySymbol,
          case2ManagerIds,
          listingCutoff,
        ),
      ),
    [allRows, profitPersonName, livePriceBySymbol, case2ManagerIds, listingCutoff],
  )
  // Same figure Dashboard's own "Expected profit" tile shows (ALLOTTED,
  // not-yet-sold applications only — never blended with realized/booked
  // profit, which settlementCards/totalMyProfit above already covers).
  // expectedCards already has the listing-cutoff filter applied, so this
  // and expectedByFunder never disagree.
  const totalExpectedProfit = useMemo(
    () =>
      expectedCards.reduce(
        (sum, c) => sum + expectedProfitBreakdown(c, c.symbol ? livePriceBySymbol[c.symbol] : null).netYourProfit,
        0,
      ),
    [expectedCards, livePriceBySymbol],
  )
  // Funders with nothing left either way (netted across all their
  // applications) — no longer in "You send", but still one tap from their
  // detail page under "Fully paid funders". Someone who still has a nonzero
  // balance (owed or overpaid) is in sendGroups instead, never both.
  const settledFunders = useMemo(() => {
    const funderNetByName = new Map(funderNets.map((g) => [g.name, g.total]))
    return groupAllFundersCompact(settlementCards).filter(
      (g) => Math.abs(funderNetByName.get(g.name) ?? 0) <= SETTLED_EPSILON,
    )
  }, [funderNets, settlementCards])

  // For the overpaid rows' Fix panel — the payments and manual entries
  // behind each line.
  const cardsByApp = useMemo(() => new Map(settlementCards.map((c) => [c.applicationId, c])), [settlementCards])
  const manualById = useMemo(() => new Map(manualTransactions.map((t) => [t.id, t])), [manualTransactions])
  // By IPO shows only IPOs with money still to move either way; balanced ones
  // fold away underneath (still reachable to correct a payment).
  const { openIpoGroups, balancedIpoGroups } = useMemo(() => {
    const open: IpoSettlementGroup[] = []
    const balanced: IpoSettlementGroup[] = []
    for (const g of ipoSettlementGroups) (g.cards.every(isCardBalanced) ? balanced : open).push(g)
    return { openIpoGroups: open, balancedIpoGroups: balanced }
  }, [ipoSettlementGroups])

  const manualTransactionsSorted = useMemo(
    () => [...manualTransactions].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)),
    [manualTransactions],
  )

  // A funder-only viewer gets the same detail page an admin drills into
  // from the Funders list below — v_allotment_board/the ALLOTTED-with-embeds
  // query are already RLS-scoped to just their own data, so rendering it
  // here with no funderName param naturally shows just their own numbers.
  if (!isAdmin) return <FunderPayoutsPage />

  return (
    <div className="space-y-6">
      {manualForm && (
        <LogTransactionCard
          personOptions={personOptions}
          initial={manualForm}
          onClose={() => setManualForm(null)}
          onLogged={invalidatePayoutsData}
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="order-1 min-w-0 flex-1">
          <h1 className="page-title" style={{ color: 'var(--ink-primary)' }}>
            Payouts
          </h1>
        </div>
        {/* Log an ad-hoc money movement — anyone, not tied to any
            application (a bulk repayment, an advance, a debt that never had
            a sold application to hang it on). Nets straight into the same
            per-person totals below (netSettlementByParty's manualAdjustByName).
            Sits right next to Notifications, same icon-btn treatment. */}
        <button
          type="button"
          onClick={() => setManualForm({})}
          aria-label="Log a transaction"
          title="Log a transaction"
          className="icon-btn order-2 sm:order-3"
        >
          <PlusCircleIcon size={16} />
        </button>
        {/* Notifications live here now (they used to be a bottom-bar tab).
            Top-right on phone next to the title; after the totals card on
            wider screens — hence the order-* swap with that card below. */}
        <Link to="/notifications" aria-label="Notifications" title="Notifications" className="icon-btn order-2 sm:order-3">
          <BellIcon size={16} />
        </Link>
        {/* Adjacent to the header text, not its own full-width row — the
            overall picture across every sold application at a glance. These
            are the LIVE remaining figures (after settlement_payments), not
            the gross totals — "Still to send" is what actually still needs
            moving out of your own pocket right now. */}
        {(settlementCards.length > 0 || expectedCards.length > 0) && (
          // grid grid-cols-2, not flex+shrink-0 — the old flex layout's
          // shrink-0 kept the card at its full unwrapped content width no
          // matter how narrow the viewport got, which ran the 4th figure off
          // the right edge on mobile instead of wrapping it onto a second row.
          <div className="card order-3 grid w-full grid-cols-2 gap-x-4 gap-y-3 px-4 py-2.5 text-sm sm:order-2 sm:flex sm:w-auto sm:items-center">
            <div>
              <p className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                Still owed to you
              </p>
              <p className="font-mono-ipo font-semibold" style={{ color: 'var(--good)' }}>
                {rupees(totalStillFromHolder)}
              </p>
            </div>
            <div>
              <p className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                Still to send funders
              </p>
              <p className="font-mono-ipo font-semibold" style={{ color: 'var(--critical-text)' }}>
                {rupees(totalStillToFunder)}
              </p>
            </div>
            <div>
              <p className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                My profit
              </p>
              {/* Signed — a real loss can genuinely make this negative. */}
              <p
                className="font-mono-ipo font-semibold"
                style={{ color: totalMyProfit >= 0 ? 'var(--good)' : 'var(--critical)' }}
              >
                {rupees(totalMyProfit)}
              </p>
            </div>
            {/* Projected only (ALLOTTED, not yet sold) — never blended into
                My profit above, which is real/confirmed money from already-
                SOLD applications. See totalExpectedProfit's own comment. */}
            <div>
              <p className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                Expected profit
              </p>
              <p className="font-mono-ipo font-semibold" style={{ color: 'var(--accent)' }}>
                {rupees(totalExpectedProfit)}
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Three views of one ledger instead of twelve stacked sections (v1.265.0):
          who to pay/collect from, the same money one IPO at a time, and the
          range-filtered profit report. */}
      <SegmentedControl<PayoutsTab>
        ariaLabel="Payouts view"
        value={tab}
        onChange={setTab}
        options={[
          { value: 'settle', label: 'Settle up' },
          { value: 'ipo', label: 'By IPO' },
          { value: 'profit', label: 'Profit' },
        ]}
      />

      {loadError && (
        <div className="card p-4 text-sm" style={{ borderColor: 'var(--critical)', color: 'var(--ink-primary)' }}>
          Couldn't load payouts. {loadError}
        </div>
      )}

      {tab === 'settle' &&
        (loading ? (
          <InlineSpinner />
        ) : loadError ? null : (
          <>
            {(sendGroups.length > 0 || receiveGroups.length > 0 || search) && (
              <div className="relative">
                <SearchIcon size={15} fill="var(--ink-muted)" className="pointer-events-none absolute top-1/2 left-3 z-10 -translate-y-1/2" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search by name…"
                  className="input pl-9"
                />
              </div>
            )}

            {/* Netted per person WITH manual transactions folded in — the same
                funderNets/holderNets the summary card's totals add up, so the
                list total and the header figure always agree. Someone who's
                been overpaid stays in their list with an "Overpaid" amount
                instead of a separate card of their own. */}
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <SettlementPartyList
                title="You send"
                groups={sendGroups}
                amountColor="var(--critical-text)"
                emptyLabel={search ? `No one to pay matches "${search}".` : 'Nothing to send right now.'}
                settleKind="admin_to_funder"
                markingKey={markingSettled}
                settlingName={settlingName}
                onSettleAll={(name) => settleAll(name, settleAllPlansFor(name))}
                onMarkSettled={(applicationId) => markCardSettled(applicationId, 'admin_to_funder')}
                lineFor={(applicationId) => payoutLineByKey.get(`${applicationId}:admin_to_funder`)}
                personLink={(name) => `/payouts/funder/${encodeURIComponent(name)}`}
                fix={{
                  side: 'funder',
                  cardsByApp,
                  manualById,
                  profileNamesById,
                  personOptions,
                  onChanged: invalidatePayoutsData,
                  onLogReturn: setManualForm,
                }}
              />
              <SettlementPartyList
                title="You receive"
                groups={receiveGroups}
                amountColor="var(--good)"
                emptyLabel={search ? `No one who owes you matches "${search}".` : 'Nothing to collect right now.'}
                settleKind="holder_to_admin"
                markingKey={markingSettled}
                settlingName={settlingName}
                onSettleAll={(name) => settleAll(name, settleAllPlansFor(name))}
                onMarkSettled={(applicationId) => markCardSettled(applicationId, 'holder_to_admin')}
                lineFor={(applicationId) => payoutLineByKey.get(`${applicationId}:holder_to_admin`)}
                fix={{
                  side: 'holder',
                  cardsByApp,
                  manualById,
                  profileNamesById,
                  personOptions,
                  onChanged: invalidatePayoutsData,
                  onLogReturn: setManualForm,
                }}
              />
            </div>

            {/* Allotted but not yet sold — never a real, actionable
                obligation, so folded away under its own heading rather than
                sitting next to "You send" as if it were one. */}
            {(expectedByFunder.length > 0 || expectedByHolder.length > 0) && (
              <FoldSection title="Not sold yet (estimate)" count={expectedByFunder.length + expectedByHolder.length}>
                <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                  Based on today's share price, or the GMP before listing. These become real amounts once the shares are
                  sold.
                </p>
                <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                  <SettlementPartyList
                    title="You'll send"
                    groups={expectedByFunder}
                    amountColor="var(--ink-secondary)"
                    emptyLabel="Nothing expected to send."
                    isEstimate
                  />
                  <SettlementPartyList
                    title="You'll receive"
                    groups={expectedByHolder}
                    amountColor="var(--ink-secondary)"
                    emptyLabel="Nothing expected to receive."
                    isEstimate
                  />
                </div>
              </FoldSection>
            )}

            {/* Funders with nothing left either way — still reachable for
                their detail page/history, just out of the way. */}
            {settledFunders.length > 0 && (
              <FoldSection title="Fully paid funders" count={settledFunders.length}>
                <div className="card divide-y p-0 text-sm">
                  {settledFunders.map((g) => (
                    <Link
                      key={g.name}
                      to={`/payouts/funder/${encodeURIComponent(g.name)}`}
                      className="flex w-full items-center justify-between gap-2 p-3 transition-colors hover:bg-[var(--hover-surface)]"
                    >
                      <span className="truncate font-medium" style={{ color: 'var(--ink-primary)' }}>
                        {g.name}
                      </span>
                      <span className="shrink-0 text-xs" style={{ color: 'var(--good)' }}>
                        Fully paid
                      </span>
                    </Link>
                  ))}
                </div>
              </FoldSection>
            )}

            {/* Every manual transaction (migration 0104) — the detail behind
                the "Manual entry" lines netted into the lists above. */}
            {manualTransactionsSorted.length > 0 && (
              <FoldSection title="Manual entries" count={manualTransactionsSorted.length}>
                <div className="card divide-y p-4 text-sm">
                  {manualTransactionsSorted.map((t) => (
                    <ManualTransactionRow key={t.id} t={t} personOptions={personOptions} onChanged={invalidatePayoutsData} />
                  ))}
                </div>
              </FoldSection>
            )}
          </>
        ))}

      {tab === 'ipo' &&
        (loading ? (
          <InlineSpinner />
        ) : loadError ? null : ipoSettlementGroups.length === 0 ? (
          <p className="card p-4 text-sm" style={{ color: 'var(--ink-muted)' }}>
            Nothing sold yet. IPOs show up here once their shares are sold.
          </p>
        ) : (
          <>
            {openIpoGroups.length === 0 ? (
              <p className="card p-4 text-sm" style={{ color: 'var(--ink-muted)' }}>
                Every sold IPO is settled. Nothing to send or collect.
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                {openIpoGroups.map((g) => (
                  <IpoSettlementCard
                    key={g.ipoName}
                    group={g}
                    onLogged={invalidatePayoutsData}
                    profileNamesById={profileNamesById}
                  />
                ))}
              </div>
            )}
            {balancedIpoGroups.length > 0 && (
              <FoldSection title="Settled IPOs" count={balancedIpoGroups.length}>
                <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                  {balancedIpoGroups.map((g) => (
                    <IpoSettlementCard
                      key={g.ipoName}
                      group={g}
                      onLogged={invalidatePayoutsData}
                      profileNamesById={profileNamesById}
                    />
                  ))}
                </div>
              </FoldSection>
            )}
          </>
        ))}

      {/* === Profit & Payout Analytics dashboard (v1.187.0) === */}
      {tab === 'profit' && (
      <div className="space-y-5">
        <div className="flex flex-col items-start gap-2 text-sm sm:flex-row sm:items-center" style={{ color: 'var(--ink-muted)' }}>
          <span className="shrink-0">Range</span>
          <SegmentedControl<DateRangePreset>
            ariaLabel="Date range"
            value={rangePreset}
            onChange={setRangePreset}
            options={[
              { value: 'this_month', label: 'This month' },
              { value: 'last_month', label: 'Last month' },
              { value: 'last_3_months', label: 'Last 3 months' },
              { value: 'this_year', label: 'This year' },
              { value: 'all_time', label: 'All time' },
              { value: 'custom', label: 'Custom' },
            ]}
          />
          {rangePreset === 'custom' && (
            <div className="flex items-center gap-1.5">
              <input type="date" value={customStart} onChange={(e) => setCustomStart(e.target.value)} className="input text-xs" />
              <span style={{ color: 'var(--ink-muted)' }}>to</span>
              <input type="date" value={customEnd} onChange={(e) => setCustomEnd(e.target.value)} className="input text-xs" />
            </div>
          )}
        </div>

        {loading || !analytics ? (
          <AnalyticsSkeleton />
        ) : (
          <>
        {/* Total profit only — per feedback, everything else (KPI grid,
            realized/unrealized split, payout status, full IPO/account
            tables, capital utilization, insights) dropped from this
            range-filtered view. Those numbers still exist in
            lib/payoutAnalytics.ts if a future ask brings them back. */}
        <div className="card glass-tile p-5" data-tone={analytics.summary.totalProfit >= 0 ? 'good' : 'critical'}>
          <p className="section-label">
            {range.label} · Total profit
          </p>
          <div className="mt-1 flex flex-wrap items-baseline gap-3">
            {/* Signed — a range with a net loss should read as red. */}
            <p
              className="font-mono-ipo text-4xl font-bold tracking-tight"
              style={{ color: analytics.summary.totalProfit >= 0 ? 'var(--good)' : 'var(--critical)' }}
            >
              {rupees(analytics.summary.totalProfit)}
            </p>
            <span className={`badge ${analytics.summary.roi >= 0 ? 'badge-good' : 'badge-critical'}`}>
              {analytics.summary.roi.toFixed(2)}% ROI
            </span>
          </div>
        </div>

        {/* Best / worst — one card, not two */}
        {(analytics.best || analytics.worst) && (
          <div className="card grid grid-cols-1 divide-y p-4 sm:grid-cols-2 sm:divide-x sm:divide-y-0" style={{ borderColor: 'var(--border)' }}>
            {analytics.best && (
              <div className="py-2 sm:py-0 sm:pr-4">
                <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>🏆 Best performing</p>
                <p className="font-medium" style={{ color: 'var(--ink-primary)' }}>{firstIpoWord(analytics.best.ipoName)}</p>
                {/* Signed — "best" just means least-bad when every IPO in
                    range lost money; still red in that case, not green. */}
                <p
                  className="font-mono-ipo text-sm"
                  style={{ color: analytics.best.profit >= 0 ? 'var(--good)' : 'var(--critical)' }}
                >
                  {rupees(analytics.best.profit)} · {analytics.best.roi.toFixed(1)}% ROI
                </p>
              </div>
            )}
            {analytics.worst && (
              <div className="py-2 sm:py-0 sm:pl-4">
                <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>Lowest performing</p>
                <p className="font-medium" style={{ color: 'var(--ink-primary)' }}>{firstIpoWord(analytics.worst.ipoName)}</p>
                <p className="font-mono-ipo text-sm" style={{ color: analytics.worst.profit >= 0 ? 'var(--warning-text)' : 'var(--critical)' }}>
                  {rupees(analytics.worst.profit)} · {analytics.worst.roi.toFixed(1)}% ROI
                </p>
              </div>
            )}
          </div>
        )}

        {/* Applied/allotted per IPO, with which account and funder — a
            compact substitute for the old full IPO-wise/account-wise
            tables. Allotted IPOs get a highlighted card (money's actually
            moved); names sit behind a dropdown instead of always shown.
            Ordered by allotment date (ipoAccountBreakdown's own sort, see
            payoutAnalytics.ts) — a record of what happened this period, in
            the order it happened. */}
        {analytics.ipoAccountBreakdown.length > 0 && (
          <div className="space-y-2">
            {analytics.ipoAccountBreakdown.map((r) => {
              const isAllotted = r.allotted > 0
              const profit = profitByIpoId.get(r.ipoId) ?? 0
              const open = openIpoRangeIds.has(r.ipoId)
              return (
                <div
                  key={r.ipoId}
                  className="card p-3"
                  style={isAllotted ? { borderColor: 'color-mix(in srgb, var(--good) 45%, var(--glass-border))', background: 'color-mix(in srgb, var(--good) 9%, var(--glass-bg))' } : undefined}
                >
                  <button
                    type="button"
                    onClick={() => toggleIpoRangeOpen(r.ipoId)}
                    className="flex w-full items-center justify-between gap-2"
                  >
                    <span className="min-w-0 truncate text-sm font-medium" style={{ color: 'var(--ink-primary)' }}>
                      {firstIpoWord(r.ipoName)}
                    </span>
                    <span className="flex shrink-0 items-center gap-2 text-xs">
                      <span style={{ color: 'var(--ink-muted)' }}>
                        {r.allotted}/{r.applied} allotted
                      </span>
                      {isAllotted && (
                        <span className="font-mono-ipo font-semibold" style={{ color: profit >= 0 ? 'var(--good)' : 'var(--critical)' }}>
                          {rupees(profit)}
                        </span>
                      )}
                      <span style={{ display: 'inline-flex', transform: open ? 'rotate(180deg)' : undefined }}>
                        <ChevronDownIcon size={14} fill="var(--ink-muted)" />
                      </span>
                    </span>
                  </button>
                  {open && (
                    <div className="mt-2 space-y-0.5 border-t pt-2" style={{ borderColor: 'var(--border)' }}>
                      <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                        Allotted: {formatShortDate(r.allotmentDate, { weekday: 'long' })}
                      </p>
                      {r.accounts.map((a, i) => (
                        <p key={i} className="truncate text-xs" style={{ color: 'var(--ink-muted)' }}>
                          {a.holderName}
                          {a.funderName && a.funderName !== a.holderName && ` · via ${a.funderName}`}
                        </p>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
          </>
        )}
      </div>
      )}
    </div>
  )
}

// One row per person, one line per IPO they're tied to within that row —
// same visual language as PayoutSection's recipient groups below (icon
// badge + name + total, IPOs listed underneath), just built off the live
// settlement figures instead of the paid/unpaid demat_cut_paid/
// funder_share_paid flags.
function SettlementPartyList({
  title,
  groups,
  amountColor,
  emptyLabel,
  isEstimate,
  settleKind,
  markingKey,
  onMarkSettled,
  lineFor,
  personLink,
  fix,
  onSettleAll,
  settlingName,
}: {
  title: string
  groups: SettlementPartyGroup[]
  amountColor: string
  emptyLabel: string
  // Changes the "Message" button's WhatsApp text from "current outstanding"
  // (a confirmed figure) to "expected, once sold" — sending someone a real
  // money message that implies a settled amount when it's actually just a
  // live-price/GMP projection would be actively misleading, not just
  // imprecise wording.
  isEstimate?: boolean
  // Which direction a per-line "mark settled" button logs, if any — omitted
  // entirely for the "Expected — not yet sold" lists (isEstimate), which
  // have no real applicationId-backed settlement to log against.
  settleKind?: 'holder_to_admin' | 'admin_to_funder'
  markingKey?: string | null
  onMarkSettled?: (applicationId: string) => void
  // The per-application payout line, when there is one — adds a paper-plane
  // button that sends the detailed cut/share WhatsApp text for that IPO.
  lineFor?: (applicationId: string) => PayoutLine | undefined
  // Makes the person's name a link (funders → their detail page).
  personLink?: (name: string) => string
  // Adds a "Fix" button on overpaid rows — opens the payments and manual
  // entries behind the overpayment (editable in place) and a prefilled
  // "Log money returned". Omitted for the estimate lists.
  fix?: OverpaidFixProps
  // Marks everything with this person (both lists) done after one confirm.
  onSettleAll?: (name: string) => void
  settlingName?: string | null
}) {
  const [fixOpenFor, setFixOpenFor] = useState<string | null>(null)
  // Only what's still owed counts toward the header total — an overpaid
  // person's negative balance is shown on their own row, not subtracted
  // from everyone else's (matches the summary card's per-person clamp).
  const owedTotal = groups.reduce((s, g) => s + Math.max(0, g.total), 0)
  return (
    <div className="card space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold" style={{ color: 'var(--ink-primary)' }}>
          {title}
        </h2>
        {groups.length > 0 && (
          <span className="font-mono-ipo text-sm font-semibold" style={{ color: amountColor }}>
            {rupees(owedTotal)}
          </span>
        )}
      </div>
      {groups.length === 0 ? (
        <p className="text-sm" style={{ color: 'var(--ink-muted)' }}>
          {emptyLabel}
        </p>
      ) : (
        <div className="space-y-3">
          {groups.map((g) => {
            const overpaid = g.total < -SETTLED_EPSILON
            return (
            <div key={g.name} className="border-t pt-3 first:border-t-0 first:pt-0" style={{ borderColor: 'var(--border)' }}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <div className="icon-badge icon-badge-neutral shrink-0 text-xs font-semibold" style={{ width: '1.75rem', height: '1.75rem' }}>
                    {g.name[0]?.toUpperCase()}
                  </div>
                  {personLink ? (
                    <Link to={personLink(g.name)} className="link-accent truncate text-sm font-medium">
                      {g.name}
                    </Link>
                  ) : (
                    <span className="truncate text-sm font-medium" style={{ color: 'var(--ink-primary)' }}>
                      {g.name}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {g.phone && !overpaid && (
                    <button
                      onClick={() =>
                        sendCustomWhatsapp(
                          g.phone!,
                          isEstimate
                            ? `Hi ${g.name}, rough estimate of what's expected across ${g.ipos.length} IPO${g.ipos.length === 1 ? '' : 's'} once sold: ${rupees(g.total)} — not confirmed yet.`
                            : `Hi ${g.name}, current outstanding across ${g.ipos.length} IPO${g.ipos.length === 1 ? '' : 's'}: ${rupees(g.total)}.`,
                        )
                      }
                      className="link-accent text-xs font-medium"
                    >
                      Message
                    </button>
                  )}
                  {onSettleAll && g.total > SETTLED_EPSILON && (
                    <button
                      type="button"
                      onClick={() => onSettleAll(g.name)}
                      disabled={!!settlingName}
                      className="link-accent text-xs font-medium disabled:opacity-50"
                    >
                      {settlingName === g.name ? 'Settling…' : 'Settle all'}
                    </button>
                  )}
                  {overpaid && fix && (
                    <button
                      type="button"
                      onClick={() => setFixOpenFor((n) => (n === g.name ? null : g.name))}
                      aria-expanded={fixOpenFor === g.name}
                      className="link-accent text-xs font-medium"
                    >
                      {fixOpenFor === g.name ? 'Close' : 'Fix'}
                    </button>
                  )}
                  {overpaid ? (
                    <span className="font-mono-ipo text-sm font-semibold" style={{ color: 'var(--warning-text)' }}>
                      Overpaid {rupees(-g.total)}
                    </span>
                  ) : (
                    <span className="font-mono-ipo text-sm font-semibold" style={{ color: amountColor }}>
                      {rupees(g.total)}
                    </span>
                  )}
                </div>
              </div>
              <div className="mt-1 space-y-1 pl-9">
                {g.ipos.map((i, idx) => {
                  const canMark = settleKind && i.applicationId && onMarkSettled && i.amount > SETTLED_EPSILON
                  const key = i.applicationId ? `${i.applicationId}:${settleKind}` : null
                  const line = i.applicationId && lineFor ? lineFor(i.applicationId) : undefined
                  return (
                    <div key={idx} className="flex items-center justify-between gap-2 text-xs">
                      <span style={{ color: 'var(--ink-muted)' }}>
                        {firstIpoWord(i.ipoName)} · {rupees(i.amount)}
                      </span>
                      <span className="flex shrink-0 items-center gap-2.5">
                      {line?.phone && i.amount > SETTLED_EPSILON && (
                        <button
                          onClick={() =>
                            sendCustomWhatsapp(
                              line.phone!,
                              payoutMessage(line.row, line.result, line.kind === 'holder_to_admin' ? 'cut' : 'share'),
                            )
                          }
                          aria-label={`Message about ${firstIpoWord(i.ipoName)}`}
                          title="Message about this IPO"
                          className="link-accent inline-flex items-center"
                        >
                          <PaperAirplaneIcon size={12} />
                        </button>
                      )}
                      {canMark && (
                        <button
                          onClick={() => onMarkSettled!(i.applicationId!)}
                          disabled={markingKey === key}
                          aria-label={settleKind === 'holder_to_admin' ? 'Mark received' : 'Mark sent'}
                          title={settleKind === 'holder_to_admin' ? 'Mark received' : 'Mark sent'}
                          className="link-accent inline-flex shrink-0 items-center gap-1 disabled:opacity-50"
                        >
                          <CheckCircleFillIcon size={12} />
                          {markingKey === key ? 'Marking…' : settleKind === 'holder_to_admin' ? 'Received' : 'Sent'}
                        </button>
                      )}
                      </span>
                    </div>
                  )
                })}
              </div>
              {overpaid && fix && fixOpenFor === g.name && <OverpaidFixPanel group={g} {...fix} />}
            </div>
            )
          })}
        </div>
      )}
    </div>
  )
}


interface OverpaidFixProps {
  side: ManualTransactionSide
  cardsByApp: Map<string, SettlementCard>
  manualById: Map<string, ManualTransaction>
  profileNamesById: Record<string, string>
  personOptions: ComboboxOption[]
  onChanged: () => void
  onLogReturn: (initial: LogTransactionInitial) => void
}

// Settlement payment kinds that count against each side — the same split
// remainingFromPayments uses (holder_to_funder counts on both).
const SIDE_KINDS: Record<ManualTransactionSide, SettlementPaymentKind[]> = {
  funder: ['admin_to_funder', 'holder_to_funder'],
  holder: ['holder_to_admin', 'holder_to_funder'],
}

// Opened from "Fix" on an overpaid person's row. An overpayment is either a
// wrong entry (a typo, a duplicate — edit or delete it here) or real money
// that has to go back (log it, and the row clears).
function OverpaidFixPanel({
  group,
  side,
  cardsByApp,
  manualById,
  profileNamesById,
  personOptions,
  onChanged,
  onLogReturn,
}: OverpaidFixProps & { group: SettlementPartyGroup }) {
  const over = -group.total
  // Only the IPOs that are themselves over — an IPO still owed on the same
  // person isn't what needs fixing.
  const overIpos = group.ipos.filter((i) => i.applicationId && i.amount < -SETTLED_EPSILON)
  const manualRows = group.ipos.flatMap((i) => (i.manualId ? [manualById.get(i.manualId)].filter((t) => !!t) : []))
  return (
    <div
      className="mt-2 ml-9 space-y-3 rounded-lg border p-3 text-xs"
      style={{ borderColor: 'var(--warning-tint)', background: 'var(--warning-tint)' }}
    >
      <p style={{ color: 'var(--ink-primary)' }}>
        {side === 'funder'
          ? `You've sent ${group.name} ${rupees(over)} more than they're owed.`
          : `${group.name} has paid you ${rupees(over)} more than they owe.`}{' '}
        Fix a wrong entry below, or log the money going back.
      </p>
      {overIpos.map((i) => {
        const card = cardsByApp.get(i.applicationId!)
        if (!card) return null
        const payments = card.payments.filter((p) => SIDE_KINDS[side].includes(p.kind))
        return (
          <div key={i.applicationId} className="space-y-1">
            <p className="font-medium" style={{ color: 'var(--ink-primary)' }}>
              {firstIpoWord(i.ipoName)} · over by {rupees(-i.amount)}
            </p>
            {payments.length === 0 ? (
              <p style={{ color: 'var(--ink-muted)' }}>No payments logged on this IPO.</p>
            ) : (
              <div className="divide-y">
                {payments.map((p) => (
                  <PaymentLogRow
                    key={p.id}
                    payment={p}
                    card={card}
                    loggedBy={p.created_by ? (profileNamesById[p.created_by] ?? null) : null}
                    onChanged={onChanged}
                  />
                ))}
              </div>
            )}
          </div>
        )
      })}
      {manualRows.length > 0 && (
        <div className="space-y-1">
          <p className="font-medium" style={{ color: 'var(--ink-primary)' }}>
            Manual entries
          </p>
          <div className="divide-y">
            {manualRows.map((t) => (
              <ManualTransactionRow key={t!.id} t={t!} personOptions={personOptions} onChanged={onChanged} />
            ))}
          </div>
        </div>
      )}
      <button
        type="button"
        onClick={() =>
          onLogReturn({
            personName: group.name,
            // Funder overpaid → they send it back to you; holder overpaid →
            // you send it back to them.
            direction: side === 'funder' ? 'from_person' : 'to_person',
            amount: Math.round(over),
            note: 'Overpayment returned',
            side,
          })
        }
        className="btn-secondary text-xs"
      >
        + Log money returned
      </button>
    </div>
  )
}

// A single logged settlement_payments row, editable/removable in place —
// the admin-only correction path (migration 0092) for a mistyped amount,
// wrong direction, or a genuine duplicate. Shared by every place that shows
// payment history (this page's own Settlement — by IPO cards, and
// FunderPayoutsPage's flat per-funder log) so there's exactly one
// edit/delete implementation, not a second independently-written copy that
// could drift. Previously this only existed on the funder-scoped page —
// a self-funded application (no separate funder to view it under, e.g.
// Kanohar Electricals/Knnu Harit) had no edit/delete at all, which is
// exactly how a duplicate "Mark paid" click there went uncorrectable.
export function PaymentLogRow({
  payment,
  card,
  loggedBy,
  onChanged,
}: {
  payment: SettlementPayment
  card: SettlementCard
  loggedBy: string | null
  onChanged: () => void
}) {
  const [mode, setMode] = useState<'view' | 'edit' | 'confirmDelete'>('view')
  const [kind, setKind] = useState<SettlementPaymentKind>(payment.kind)
  const [amount, setAmount] = useState(String(Math.round(payment.amount)))
  const [note, setNote] = useState(payment.note ?? '')
  const [busy, setBusy] = useState(false)

  const dateLabel = new Date(payment.created_at).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: '2-digit',
  })

  function resetForm() {
    setKind(payment.kind)
    setAmount(String(Math.round(payment.amount)))
    setNote(payment.note ?? '')
  }

  // The two paid-flags this card SHOULD carry once `nextPayments` is the
  // full payment set — recomputed from scratch (resolvedPaidFlags reports
  // both directions, unlike the insert path's monotonic settledPaidFlags)
  // and passed to the RPC, which sets them absolutely and re-syncs the
  // IPO's archived state.
  function flagsFor(nextPayments: SettlementPayment[]) {
    const { remainingFromHolder, remainingToFunder } = remainingFromPayments(card, nextPayments)
    return resolvedPaidFlags(card, remainingFromHolder, remainingToFunder)
  }

  async function saveEdit() {
    const amt = Number(amount)
    if (!amt || amt <= 0) {
      showToast('Enter an amount greater than 0.', 'warning')
      return
    }
    const next = card.payments.map((x) =>
      x.id === payment.id ? { ...x, kind, amount: amt, note: note.trim() || null } : x,
    )
    const flags = flagsFor(next)
    setBusy(true)
    const { error } = await supabase.rpc('update_settlement_payment', {
      p_id: payment.id,
      p_kind: kind,
      p_amount: amt,
      p_note: note.trim() || null,
      p_demat_cut_paid: flags.demat_cut_paid,
      p_funder_share_paid: flags.funder_share_paid,
    })
    setBusy(false)
    if (error) {
      showToast(friendlyError(error), 'critical')
      return
    }
    showToast('Payment updated.', 'good')
    setMode('view')
    onChanged()
  }

  async function confirmDelete() {
    const next = card.payments.filter((x) => x.id !== payment.id)
    const flags = flagsFor(next)
    setBusy(true)
    const { error } = await supabase.rpc('delete_settlement_payment', {
      p_id: payment.id,
      p_demat_cut_paid: flags.demat_cut_paid,
      p_funder_share_paid: flags.funder_share_paid,
    })
    setBusy(false)
    if (error) {
      showToast(friendlyError(error), 'critical')
      return
    }
    showToast('Payment deleted.', 'good')
    onChanged()
  }

  return (
    <div className="py-2 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <span style={{ color: 'var(--ink-primary)' }}>{PAYMENT_KIND_LABELS[payment.kind]}</span>
          <span style={{ color: 'var(--ink-muted)' }}>
            {' · '}
            {firstIpoWord(card.ipoName)} · {card.holderName}
          </span>
        </div>
        <span className="font-mono-ipo shrink-0" style={{ color: 'var(--ink-primary)' }}>
          {rupees(payment.amount)}
        </span>
      </div>
      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px]" style={{ color: 'var(--ink-muted)' }}>
        <span>{dateLabel}</span>
        {loggedBy && <span>· by {loggedBy}</span>}
        {payment.note && <span>· {payment.note}</span>}
      </div>

      {mode === 'view' && (
        <div className="mt-1 flex gap-3">
          <button
            onClick={() => {
              resetForm()
              setMode('edit')
            }}
            className="link-accent text-xs font-medium"
          >
            Edit
          </button>
          <button
            onClick={() => setMode('confirmDelete')}
            className="text-xs font-medium hover:underline"
            style={{ color: 'var(--critical-text)' }}
          >
            Delete
          </button>
        </div>
      )}

      {mode === 'confirmDelete' && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <span style={{ color: 'var(--ink-secondary)' }}>Delete this {rupees(payment.amount)} entry?</span>
          <button onClick={confirmDelete} disabled={busy} className="btn-primary text-xs disabled:opacity-50">
            {busy ? 'Deleting…' : 'Delete'}
          </button>
          <button onClick={() => setMode('view')} disabled={busy} className="btn-secondary text-xs disabled:opacity-50">
            Cancel
          </button>
        </div>
      )}

      {mode === 'edit' && (
        <div className="mt-2 space-y-2">
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value as SettlementPaymentKind)}
            className="input text-xs"
          >
            <option value="holder_to_admin">{PAYMENT_KIND_LABELS.holder_to_admin}</option>
            <option value="admin_to_funder">{PAYMENT_KIND_LABELS.admin_to_funder}</option>
            <option value="holder_to_funder">{PAYMENT_KIND_LABELS.holder_to_funder}</option>
          </select>
          <div className="flex gap-2">
            <input
              type="number"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="Amount"
              className="input text-xs"
            />
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Note (optional)"
              className="input text-xs"
            />
          </div>
          <div className="flex gap-2">
            <button onClick={saveEdit} disabled={busy} className="btn-primary text-xs disabled:opacity-50">
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button onClick={() => setMode('view')} disabled={busy} className="btn-secondary text-xs disabled:opacity-50">
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// Same cmdk Combobox every other "pick a real account" field in this app
// uses (ApplicationsPage's bank-account/funder-override fields), plus a
// "+ Someone not listed" escape hatch — a manual transaction is explicitly
// for money that doesn't belong to any application, so the other person
// doesn't have to already be a demat/bank account holder on file (the
// ₹2,527 Honey case that motivated this feature in the first place). A
// `value` that doesn't match any option (a brand-new name, or one that's
// since been renamed) starts in custom-entry mode showing that real value,
// rather than silently blanking it.
const CUSTOM_PERSON_OPTION = '__custom__'

function PersonPicker({
  options,
  value,
  onChange,
}: {
  options: ComboboxOption[]
  value: string
  onChange: (name: string) => void
}) {
  const matchesOption = options.some((o) => o.value === value)
  const [selected, setSelected] = useState(matchesOption ? value : CUSTOM_PERSON_OPTION)
  const [customName, setCustomName] = useState(matchesOption ? '' : value)

  return (
    <div className="space-y-2">
      <Combobox
        aria-label="Person"
        placeholder="Choose a person"
        searchPlaceholder="Search account holders & funders…"
        value={selected}
        onChange={(v) => {
          setSelected(v)
          onChange(v === CUSTOM_PERSON_OPTION ? customName : v)
        }}
        options={[{ value: CUSTOM_PERSON_OPTION, label: '+ Someone not listed' }, ...options]}
      />
      {selected === CUSTOM_PERSON_OPTION && (
        <input
          value={customName}
          onChange={(e) => {
            setCustomName(e.target.value)
            onChange(e.target.value)
          }}
          placeholder="Their name"
          className="input text-sm"
        />
      )}
    </div>
  )
}

// The "+ Log a transaction" card — an icon-triggered overlay (same
// backdrop + .ios-alert shape ConfirmDialogHost uses) for a money movement
// between the admin and anyone, with no application behind it at all. Not
// gated by readOnly/isAdmin at the component level — it's only ever
// rendered from PayoutsPage's own admin-only branch (FunderPayoutsPage
// returns a separate, funder-facing component entirely for a non-admin).
interface LogTransactionInitial {
  personName?: string
  direction?: ManualTransactionDirection
  amount?: number
  note?: string
  // Pins which Payouts side the entry nets against (migration 0113) — set
  // when returning an overpayment, where direction alone picks the wrong side.
  side?: ManualTransactionSide
}

function LogTransactionCard({
  personOptions,
  initial,
  onClose,
  onLogged,
}: {
  personOptions: ComboboxOption[]
  initial: LogTransactionInitial
  onClose: () => void
  onLogged: () => void
}) {
  const [personName, setPersonName] = useState(initial.personName ?? '')
  const [direction, setDirection] = useState<ManualTransactionDirection>(initial.direction ?? 'from_person')
  const [amount, setAmount] = useState(initial.amount ? String(initial.amount) : '')
  const [note, setNote] = useState(initial.note ?? '')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  async function submit() {
    if (!personName.trim()) {
      showToast('Enter a name.', 'warning')
      return
    }
    const amt = Number(amount)
    if (!amt || amt <= 0) {
      showToast('Enter an amount greater than 0.', 'warning')
      return
    }
    setSaving(true)
    const { error } = await supabase.from('manual_transactions').insert({
      person_name: personName.trim(),
      direction,
      amount: amt,
      note: note.trim() || null,
      // Only sent when pinned, so the plain "+ Log a transaction" insert
      // never depends on the 0113 column.
      ...(initial.side ? { side: initial.side } : {}),
    })
    setSaving(false)
    if (error) {
      showToast(friendlyError(error), 'critical')
      return
    }
    showToast('Transaction logged.', 'good')
    onLogged()
    onClose()
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <div
        className="absolute inset-0"
        style={{ background: 'rgba(0,0,0,0.35)', backdropFilter: 'blur(6px)', WebkitBackdropFilter: 'blur(6px)' }}
        onClick={onClose}
      />
      <div role="dialog" aria-modal="true" className="ios-alert animate-page-in relative w-full max-w-sm space-y-4 p-5">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[15px] font-semibold" style={{ color: 'var(--ink-primary)' }}>
            Log a transaction
          </p>
          <button type="button" onClick={onClose} aria-label="Close" className="icon-btn">
            <XIcon size={14} />
          </button>
        </div>
        <div className="space-y-2">
          <PersonPicker options={personOptions} value={personName} onChange={setPersonName} />
          {/* Names the actual person once chosen ("Jigyansh sent me" / "I
              sent Jigyansh") instead of a generic "they"/"them" — who sent
              whom is the whole point of this field. */}
          <SegmentedControl
            options={[
              { value: 'from_person', label: personName.trim() ? `${personName.trim()} sent me` : 'They sent me' },
              { value: 'to_person', label: personName.trim() ? `I sent ${personName.trim()}` : 'I sent them' },
            ]}
            value={direction}
            onChange={setDirection}
            ariaLabel="Direction"
            fill
          />
          <input
            type="number"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="Amount"
            className="input text-sm"
          />
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" className="input text-sm" />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={onClose} disabled={saving} className="btn-secondary disabled:opacity-50">
            Cancel
          </button>
          <button type="button" onClick={submit} disabled={saving} className="btn-primary disabled:opacity-50">
            {saving ? 'Logging…' : 'Log'}
          </button>
        </div>
      </div>
    </div>
  )
}

// One row in the "Manual transactions" list — same view/edit/confirmDelete
// shape as PaymentLogRow, simplified: no card/flagsFor math, since a manual
// transaction has no paid-flag or archive state to recompute. Editing or
// deleting just changes the row; the merged totals above re-derive from
// manualTransactions on the next invalidatePayoutsData refresh.
function ManualTransactionRow({
  t,
  personOptions,
  onChanged,
}: {
  t: ManualTransaction
  personOptions: ComboboxOption[]
  onChanged: () => void
}) {
  const [mode, setMode] = useState<'view' | 'edit' | 'confirmDelete'>('view')
  const [personName, setPersonName] = useState(t.person_name)
  const [direction, setDirection] = useState<ManualTransactionDirection>(t.direction)
  const [amount, setAmount] = useState(String(t.amount))
  const [note, setNote] = useState(t.note ?? '')
  const [busy, setBusy] = useState(false)

  const dateLabel = new Date(t.created_at).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: '2-digit',
  })

  function resetForm() {
    setPersonName(t.person_name)
    setDirection(t.direction)
    setAmount(String(t.amount))
    setNote(t.note ?? '')
  }

  async function saveEdit() {
    if (!personName.trim()) {
      showToast('Enter a name.', 'warning')
      return
    }
    const amt = Number(amount)
    if (!amt || amt <= 0) {
      showToast('Enter an amount greater than 0.', 'warning')
      return
    }
    setBusy(true)
    const { error } = await supabase
      .from('manual_transactions')
      .update({ person_name: personName.trim(), direction, amount: amt, note: note.trim() || null })
      .eq('id', t.id)
    setBusy(false)
    if (error) {
      showToast(friendlyError(error), 'critical')
      return
    }
    showToast('Transaction updated.', 'good')
    setMode('view')
    onChanged()
  }

  async function confirmDelete() {
    setBusy(true)
    const { error } = await supabase.from('manual_transactions').delete().eq('id', t.id)
    setBusy(false)
    if (error) {
      showToast(friendlyError(error), 'critical')
      return
    }
    showToast('Transaction deleted.', 'good')
    onChanged()
  }

  return (
    <div className="py-2 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span style={{ color: 'var(--ink-primary)' }}>
          {t.direction === 'from_person' ? `${t.person_name} → you` : `you → ${t.person_name}`}
        </span>
        <span className="font-mono-ipo shrink-0" style={{ color: 'var(--ink-primary)' }}>
          {rupees(t.amount)}
        </span>
      </div>
      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px]" style={{ color: 'var(--ink-muted)' }}>
        <span>{dateLabel}</span>
        {t.note && <span>· {t.note}</span>}
      </div>

      {mode === 'view' && (
        <div className="mt-1 flex gap-3">
          <button
            onClick={() => {
              resetForm()
              setMode('edit')
            }}
            className="link-accent text-xs font-medium"
          >
            Edit
          </button>
          <button
            onClick={() => setMode('confirmDelete')}
            className="text-xs font-medium hover:underline"
            style={{ color: 'var(--critical-text)' }}
          >
            Delete
          </button>
        </div>
      )}

      {mode === 'confirmDelete' && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <span style={{ color: 'var(--ink-secondary)' }}>Delete this {rupees(t.amount)} entry?</span>
          <button onClick={confirmDelete} disabled={busy} className="btn-primary text-xs disabled:opacity-50">
            {busy ? 'Deleting…' : 'Delete'}
          </button>
          <button onClick={() => setMode('view')} disabled={busy} className="btn-secondary text-xs disabled:opacity-50">
            Cancel
          </button>
        </div>
      )}

      {mode === 'edit' && (
        <div className="mt-2 space-y-2">
          <PersonPicker options={personOptions} value={personName} onChange={setPersonName} />
          <SegmentedControl
            options={[
              { value: 'from_person', label: personName.trim() ? `${personName.trim()} sent me` : 'They sent me' },
              { value: 'to_person', label: personName.trim() ? `I sent ${personName.trim()}` : 'I sent them' },
            ]}
            value={direction}
            onChange={setDirection}
            ariaLabel="Direction"
            fill
          />
          <div className="flex gap-2">
            <input
              type="number"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="Amount"
              className="input text-xs"
            />
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" className="input text-xs" />
          </div>
          <div className="flex gap-2">
            <button onClick={saveEdit} disabled={busy} className="btn-primary text-xs disabled:opacity-50">
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button onClick={() => setMode('view')} disabled={busy} className="btn-secondary text-xs disabled:opacity-50">
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// One card per IPO — every sold application under it as a row (see
// SettlementCardView below), separated by dividers instead of each being
// its own top-level card. "Settled ✓" on the header once every row's both
// sides (holder owed you, you owed the funder) are fully paid — the whole
// point of grouping this way is that IPO-level state ("is this one done")
// is exactly what used to require scanning every application card by eye.
export function IpoSettlementCard({
  group,
  onLogged,
  readOnly,
  profileNamesById,
}: {
  group: IpoSettlementGroup
  onLogged: () => void
  // Funder's own view of their own settlement data — same cards, same
  // math, but no "+Log a payment" control: settlement_payments is
  // genuinely admin-only at the RLS level (p_settlement_payments_admin),
  // so a funder attempting to log one would just get a permission error.
  // Hiding the control is the correct read-only affordance, not a
  // workaround for a write that would fail anyway.
  readOnly?: boolean
  // "logged by" attribution on each payment history row — optional, omit
  // and that line just doesn't render (same graceful fallback
  // FunderPayoutsPage's own PaymentLogRow usage already relies on).
  profileNamesById?: Record<string, string>
}) {
  return (
    <div className="card stagger-item p-4">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        {/* First word only — full company names are the IPOs page's own
            job; every other screen in the portal (this one included) uses
            the short form, same as the breakdown card above. */}
        <p className="font-medium" style={{ color: 'var(--ink-primary)' }}>
          {firstIpoWord(group.ipoName)}
        </p>
        {/* Balanced, not just "settled" — an overpaid IPO still has money to
            go back, so it doesn't get the badge. */}
        {group.cards.every(isCardBalanced) && <span className="badge badge-good shrink-0">Settled ✓</span>}
      </div>
      <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
        {group.cards.map((c) => (
          <SettlementCardView
            key={c.applicationId}
            c={c}
            onLogged={onLogged}
            readOnly={readOnly}
            profileNamesById={profileNamesById}
          />
        ))}
      </div>
    </div>
  )
}

// One row per sold application within an IpoSettlementCard — collapsed by
// default to just the two one-line summaries ("From X — need to receive
// ₹N" / "To Y — need to send ₹N"), with a "Show calculation" toggle that
// reveals the full breakdown (both colored blocks below, payment history,
// and the log-a-payment form) only when actually needed. Was its own
// always-expanded top-level .card per application — with several sold
// applications on the same IPO that meant scrolling through a wall of
// identical-looking math to find the one number that mattered (who to pay,
// how much), which is what this collapsed-by-default summary fixes.
function SettlementCardView({
  c,
  onLogged,
  readOnly,
  profileNamesById,
}: {
  c: SettlementCard
  onLogged: () => void
  readOnly?: boolean
  profileNamesById?: Record<string, string>
}) {
  const cutRemainder = c.profitTotal - c.dematCutAmount
  const [showDetails, setShowDetails] = useState(false)
  const [showLog, setShowLog] = useState(false)
  const [kind, setKind] = useState<SettlementPaymentKind>('holder_to_admin')
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  // One key per log-payment ATTEMPT, not per network request — generated
  // once when the form opens, reused across any retry of that same
  // attempt (a timed-out request that actually succeeded, a second click
  // after a transient error), and only cleared once a payment actually
  // lands. A ref, not state: changing it must never itself trigger a
  // re-render. See migration 0084 — the unique index this keys against is
  // the actual fix; this is just where the key comes from.
  const idempotencyKeyRef = useRef<string | null>(null)

  // Defaults the amount field to whatever's still outstanding for the
  // selected kind's direction, so the common case (logging the full
  // remaining amount in one go) is a single tap rather than retyping a
  // number that's already on screen above.
  function selectKind(k: SettlementPaymentKind) {
    setKind(k)
    const suggested = k === 'admin_to_funder' || k === 'holder_to_funder' ? c.remainingToFunder : c.remainingFromHolder
    setAmount(suggested > 0 ? String(Math.round(suggested)) : '')
  }

  async function logPayment() {
    const amt = Number(amount)
    if (!amt || amt <= 0) {
      showToast('Enter an amount greater than 0.', 'warning')
      return
    }
    // Catches the exact mistake that left Knnu Harit's Kanohar Electricals
    // demat-cut logged twice (₹16,137 backfilled, then the same ₹16,137
    // logged again by hand three weeks later): nothing stopped a payment
    // from being logged against a side that was already fully settled.
    // Doesn't block it outright — an admin recording a genuine extra
    // transfer is legitimate — just makes the overpay visible before it
    // silently becomes an "overpaid" line the admin has to notice on their
    // own later.
    const nextFromHolderCheck = c.remainingFromHolder - (kind === 'holder_to_admin' || kind === 'holder_to_funder' ? amt : 0)
    const nextToFunderCheck = c.remainingToFunder - (kind === 'admin_to_funder' || kind === 'holder_to_funder' ? amt : 0)
    const overBy = Math.max(
      kind === 'holder_to_admin' || kind === 'holder_to_funder' ? -nextFromHolderCheck : -Infinity,
      kind === 'admin_to_funder' || kind === 'holder_to_funder' ? -nextToFunderCheck : -Infinity,
    )
    if (overBy > SETTLED_EPSILON) {
      const ok = await confirmDialog(
        `This side already shows nothing (or very little) remaining — logging ₹${Math.round(amt).toLocaleString('en-IN')} would overpay by ${rupees(overBy)}. Log it anyway?`,
        { confirmLabel: 'Log anyway', tone: 'critical' },
      )
      if (!ok) return
    }
    // Same key for every retry of this one attempt — only minted fresh when
    // the form is opened (see the "+ Log a payment" button below), so a
    // second click here after a timeout/error reuses it rather than making
    // a new one, which is what actually makes the 23505 branch below mean
    // "this exact attempt already landed" instead of "coincidence."
    if (!idempotencyKeyRef.current) idempotencyKeyRef.current = crypto.randomUUID()
    const idempotencyKey = idempotencyKeyRef.current

    setSaving(true)
    const { error, duplicate } = await logSettlementPayment(c, kind, amt, note.trim() || null, idempotencyKey)
    if (error) {
      setSaving(false)
      showToast(error, 'critical')
      return
    }
    if (duplicate) {
      // This exact attempt already landed — most likely the previous
      // click's request actually succeeded and the "Logging…" state just
      // never heard back before the admin retried. Not a failure: the
      // payment and its flags are already saved, same as if this call had
      // returned success the first time.
      showToast('Already logged — this payment was saved on an earlier attempt.', 'info')
    }

    // Cleared only on confirmed success (real or "already logged") — the
    // next time this form opens, it's a genuinely new payment and needs a
    // fresh key, not the previous one.
    idempotencyKeyRef.current = null
    setSaving(false)
    setAmount('')
    setNote('')
    setShowLog(false)
    onLogged()
  }

  // The holder's own side is fully settled once every rupee they owe has
  // actually been logged as received — either they paid you, or they paid
  // the funder directly (both count, same reasoning as remainingFromHolder
  // itself). Independent of whether the funder side is settled — a holder
  // can finish paying before you've forwarded it on, and this only ever
  // reflects the holder's own obligation. The funder mirror is the same
  // idea for the "To {funder} — need to send" line.
  //
  // Same helper logPayment writes the paid-flags from, so the "Settled ✓"
  // badge here and the flag the rest of the portal reads can't disagree.
  const settled = settledPaidFlags(c, c.remainingFromHolder, c.remainingToFunder)
  const holderSettled = settled.demat_cut_paid === true
  const funderSettled = settled.funder_share_paid === true

  return (
    <div className="stagger-item space-y-2 py-3 first:pt-0 last:pb-0">
      {/* Collapsed-by-default summary — the two numbers that actually
          matter (who to collect from, who to pay, how much) without
          needing to open the full calculation to find them. Either line
          can be absent (self-funded: no funder line; holder IS you: no
          holder line) or shown settled instead of an amount. */}
      <div className="space-y-1">
        {!c.isDematHolderSelf && c.amountFromHolder > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm" style={{ color: 'var(--ink-primary)' }}>
              From <span className="font-medium">{c.holderName}</span> — need to receive
            </p>
            {c.remainingFromHolder < -SETTLED_EPSILON ? (
              <span className="font-mono-ipo text-sm font-semibold shrink-0" style={{ color: 'var(--warning-text)' }}>
                Overpaid {rupees(-c.remainingFromHolder)}
              </span>
            ) : holderSettled ? (
              <span className="badge badge-good shrink-0">Settled ✓</span>
            ) : (
              <span className="font-mono-ipo text-sm font-semibold shrink-0" style={{ color: 'var(--good)' }}>
                {rupees(c.remainingFromHolder)}
              </span>
            )}
          </div>
        )}
        {c.hasFunder && !c.isFunderSelf && c.amountToFunder > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm" style={{ color: 'var(--ink-primary)' }}>
              To <span className="font-medium">{c.funderName}</span> — need to send
            </p>
            {c.remainingToFunder < -SETTLED_EPSILON ? (
              <span className="font-mono-ipo text-sm font-semibold shrink-0" style={{ color: 'var(--warning-text)' }}>
                Overpaid {rupees(-c.remainingToFunder)}
              </span>
            ) : funderSettled ? (
              <span className="badge badge-good shrink-0">Settled ✓</span>
            ) : (
              <span className="font-mono-ipo text-sm font-semibold shrink-0" style={{ color: 'var(--critical-text)' }}>
                {rupees(c.remainingToFunder)}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Log-a-payment lives here, right under the two numbers it settles —
          not three levels deep inside "Show calculation." That's where it
          used to be, and it read as though the feature didn't exist at all:
          you had to open the full math breakdown, scroll past it and the
          payment history, to find the one control that actually lets you
          settle. "Show calculation" still exists for the breakdown itself,
          it just no longer gates the ability to log a payment — the two
          triggers sit side by side so neither reads as buried. */}
      <div className="flex flex-wrap items-center gap-3">
        {!readOnly && !showLog && (c.amountFromHolder > 0 || c.amountToFunder > 0) && (
          <button
            onClick={() => {
              selectKind(c.amountFromHolder > 0 ? 'holder_to_admin' : 'admin_to_funder')
              setShowLog(true)
            }}
            className="link-accent text-xs font-medium"
          >
            + Log a payment
          </button>
        )}
        <button
          type="button"
          onClick={() => setShowDetails((v) => !v)}
          className="link-accent text-xs font-medium"
        >
          {showDetails ? 'Hide calculation' : 'Show calculation'}
        </button>
      </div>

      {!readOnly && showLog && (c.amountFromHolder > 0 || c.amountToFunder > 0) && (
        <div className="space-y-2 border-t pt-3" style={{ borderColor: 'var(--border)' }}>
          <select value={kind} onChange={(e) => selectKind(e.target.value as SettlementPaymentKind)} className="input text-xs">
            {c.amountFromHolder > 0 && <option value="holder_to_admin">{PAYMENT_KIND_LABELS.holder_to_admin}</option>}
            {c.amountToFunder > 0 && <option value="admin_to_funder">{PAYMENT_KIND_LABELS.admin_to_funder}</option>}
            {c.amountToFunder > 0 && <option value="holder_to_funder">{PAYMENT_KIND_LABELS.holder_to_funder}</option>}
          </select>
          <div className="flex gap-2">
            <input
              type="number"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="Amount"
              className="input text-xs"
            />
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" className="input text-xs" />
          </div>
          <div className="flex gap-2">
            <button onClick={logPayment} disabled={saving} className="btn-primary text-xs disabled:opacity-50">
              {saving ? 'Logging…' : 'Log payment'}
            </button>
            <button
              onClick={() => {
                idempotencyKeyRef.current = null
                setShowLog(false)
              }}
              className="btn-secondary text-xs"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {showDetails && (
        <div className="space-y-3 border-t pt-3" style={{ borderColor: 'var(--border)' }}>
      <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
        Sold {c.lotSize} share{c.lotSize === 1 ? '' : 's'} at {rupees(c.sellPrice)}/share
      </p>

      {!c.isDematHolderSelf && c.amountFromHolder > 0 && (
        <div className="rounded-lg border p-3 text-xs" style={{ borderColor: 'var(--good-tint)', background: 'var(--good-tint)' }}>
          <p className="mb-1.5 font-medium" style={{ color: 'var(--ink-primary)' }}>
            From {c.holderName} (account holder)
          </p>
          <div className="space-y-0.5" style={{ color: 'var(--ink-secondary)' }}>
            <p>Total sold: {rupees(c.totalSoldAmount)}</p>
            <p>Invested: {rupees(c.bidAmount)}</p>
            <p style={c.profitTotal < 0 ? { color: 'var(--critical-text)' } : undefined}>
              {c.profitTotal >= 0 ? 'Profit' : 'Loss'}: {rupees(c.totalSoldAmount)} − {rupees(c.bidAmount)} = {rupees(c.profitTotal)}
            </p>
            {/* A loss is never the account holder's to share (profitSplit.ts)
                — dematCutAmount is always exactly 0 here, not
                profitTotal × cutPercent%, which would be a real (negative)
                number and make this line read as a false equation. */}
            {c.profitTotal >= 0 ? (
              <>
                <p className="pt-1">Their {c.cutPercent}% profit-sharing (incl. TAX) cut:</p>
                <p>
                  {rupees(c.profitTotal)} × {c.cutPercent}% = {rupees(c.dematCutAmount)}
                </p>
              </>
            ) : (
              <p className="pt-1">No cut on a loss — {c.holderName} isn't liable for any of it.</p>
            )}
            {/* Not sign-conditional like the profit/cut lines above — this is
                simply "how much to collect," which is always a receivable
                regardless of whether the sale itself was a profit or a
                loss. */}
            <p className="pt-1 font-medium" style={{ color: 'var(--good)' }}>
              Total to receive: {rupees(c.bidAmount)} + {rupees(cutRemainder)} = {rupees(c.amountFromHolder)}
            </p>
            {c.remainingFromHolder !== c.amountFromHolder && (
              <p className="pt-1 font-medium" style={{ color: c.remainingFromHolder > 0 ? 'var(--warning-text)' : 'var(--good)' }}>
                Still owed: {rupees(c.remainingFromHolder)}
                {c.remainingFromHolder < 0 && ' (overpaid)'}
              </p>
            )}
          </div>
        </div>
      )}

      {c.hasFunder && !c.isFunderSelf && c.amountToFunder > 0 && (
        <div
          className="rounded-lg border p-3 text-xs"
          style={{ borderColor: 'var(--critical-tint)', background: 'var(--critical-tint)' }}
        >
          <p className="mb-1.5 font-medium" style={{ color: 'var(--ink-primary)' }}>
            To {c.funderName} (funder)
          </p>
          <div className="space-y-0.5" style={{ color: 'var(--ink-secondary)' }}>
            <p>Their principal: {rupees(c.bidAmount)}</p>
            <p>Their profit share: {rupees(c.funderShare)}</p>
            <p className="pt-1 font-medium" style={{ color: 'var(--critical-text)' }}>
              Total to pay: {rupees(c.bidAmount)} + {rupees(c.funderShare)} = {rupees(c.amountToFunder)}
            </p>
            {c.remainingToFunder !== c.amountToFunder && (
              <p className="pt-1 font-medium" style={{ color: c.remainingToFunder > 0 ? 'var(--warning-text)' : 'var(--good)' }}>
                Still to send: {rupees(c.remainingToFunder)}
                {c.remainingToFunder < 0 && ' (overpaid)'}
              </p>
            )}
          </div>
        </div>
      )}

      <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
        My profit: <span style={{ color: 'var(--ink-primary)', fontWeight: 600 }}>{rupees(c.myProfit)}</span>
      </p>

      {c.payments.length > 0 && (
        <div className="divide-y border-t text-xs" style={{ borderColor: 'var(--border)' }}>
          {c.payments.map((p) =>
            readOnly ? (
              <div key={p.id} className="flex items-center justify-between gap-2 py-2" style={{ color: 'var(--ink-muted)' }}>
                <span>
                  {PAYMENT_KIND_LABELS[p.kind]}
                  {p.note && ` — ${p.note}`}
                </span>
                <span className="font-mono-ipo shrink-0">{rupees(p.amount)}</span>
              </div>
            ) : (
              <PaymentLogRow
                key={p.id}
                payment={p}
                card={c}
                loggedBy={p.created_by ? (profileNamesById?.[p.created_by] ?? null) : null}
                onChanged={onLogged}
              />
            ),
          )}
        </div>
      )}

        </div>
      )}
    </div>
  )
}

// A collapsible group on the Settle up tab — closed by default so the two
// "You send"/"You receive" lists stay the first thing on screen.
function FoldSection({
  title,
  count,
  children,
}: {
  title: string
  count: number
  children: React.ReactNode
}) {
  const [open, setOpen] = useState(false)
  return (
    <section className="space-y-3">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-2 text-left"
      >
        <h2 className="flex items-center gap-1.5 text-sm font-semibold" style={{ color: 'var(--ink-primary)' }}>
          <span className="inline-flex transition-transform duration-200" style={{ transform: open ? 'rotate(180deg)' : undefined }}>
            <ChevronDownIcon size={14} />
          </span>
          {title} <span style={{ color: 'var(--ink-muted)', fontWeight: 400 }}>({count})</span>
        </h2>
      </button>
      {open && children}
    </section>
  )
}

// KPI-tile hover panels — same HoverCard-via-StatTile pattern DashboardPage
// established (StatTile itself lives there, exported for reuse). Kept local
// to this file rather than imported, same reasoning DashboardPage's own
// small panel components use: each is a few lines, single-consumer.
