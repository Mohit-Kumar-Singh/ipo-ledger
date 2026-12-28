import { friendlyError } from '../../lib/friendlyError'
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { PaperAirplaneIcon, ChevronDownIcon } from '@primer/octicons-react'
import { InfoTooltip } from '../../components/HoverCard'
import { supabase } from '../../lib/supabase'
import { fetchAllRows } from '../../lib/fetchAllRows'
import { useAuth } from '../../contexts/AuthContext'
import { openWhatsAppForNotification, sendCustomWhatsapp } from '../../lib/dispatchWhatsapp'
import { renderMessageBody } from '../../lib/notificationTemplates'
import { isLiveIpo, nowIst } from '../../lib/ipoStatus'
import { hydrateDematAccounts } from '../../lib/hydrateDemat'
import { sameIdentity } from '../../lib/applicationAttribution'
import { buildSellReminderText, resolveSellPdfUrl, type SellAccountDetails } from '../../lib/sellReminder'
import { firstIpoWord } from '../../lib/ipoDisplayName'
import {
  buildFunderAllottedCards,
  buildSoldFunderCards,
  expectedProfitBreakdown,
  rupees,
  type FunderAllottedCard,
  type ProfitProjectionRow,
  type SoldFunderCard,
} from '../../lib/expectedProfit'
import { InlineSpinner } from '../../components/PageSpinner'
import type { Notification } from '../../types/database'

interface FunderApplicationDetail {
  holderName: string
  upiId: string | null
  lots: number
  createdAt: string
  mandateStatus: 'PENDING' | 'APPROVED' | 'CANCELLED'
  ipojiStatusText: string | null
  // Funding credit for this one application was manually reassigned to a
  // different bank/UPI account (funder_override_id, migration 0063) —
  // someone transferred money in rather than the applicant's own UPI
  // paying. Flagged in the message alongside the row, same 🏷️ tag
  // ApplicationsPage/the allotment board already show for this.
  isOverride: boolean
}

// One card per (funder name, IPO) — a funder who's currently live across
// several IPOs gets a separate card and a separate WhatsApp message for
// each, rather than one message covering everything they've ever funded.
interface FunderIpoCard {
  key: string
  funderName: string
  phone: string | null
  ipoId: string
  ipoName: string
  applications: FunderApplicationDetail[]
}

// This page's admin query fetches exactly the shape lib/expectedProfit.ts's
// ProfitProjectionRow expects — reused as-is (aliased for readability at
// this page's other call sites) rather than redefined.
type ApplicationForFunderRow = ProfitProjectionRow

// Falls back to the demat holder's own identity when there's no bank/UPI
// account on file at all — a genuinely self-funded application (no funder
// distinct from the holder) still needs to show up as a "funder" card, same
// fallback lib/applicationAttribution.ts's pie chart already uses ("no
// bank/UPI account on file to attribute funding to at all" -> the holder).
// Without this, self-funded applications (including an admin's own) never
// generated a Funders/Allotment-updates card at all.
function effectiveFunder(r: ApplicationForFunderRow) {
  return (
    r.funder_override ??
    r.bank_accounts ??
    (r.demat_accounts
      ? { account_holder_name: r.demat_accounts.holder_name, phone_e164: r.demat_accounts.phone_e164, upi_id: null }
      : null)
  )
}

// One card per (demat account holder, IPO) whose application got allotted —
// distinct from FunderAllottedCard above, which is the profit-projection
// message aimed at whoever FUNDED it. This is the plain "you got shares"
// notice aimed at the account HOLDER themselves, sent to their own
// phone_e164 on file — the two are often different people (a family
// member's demat account funded by someone else), and each needs their own
// message: the funder cares about the payout, the holder just needs to know
// their name got allotted.
interface HolderAllottedCard {
  key: string
  holderName: string
  phone: string | null
  ipoId: string
  ipoName: string
  listingDate: string | null
  totalLots: number
  // True if any application in this card had its funding credit manually
  // reassigned to someone else's UPI (funder_override_id) — surfaced in the
  // message so the holder knows who actually paid for it.
  hasOverride: boolean
}

function buildHolderAllottedCards(rows: ApplicationForFunderRow[]): HolderAllottedCard[] {
  const cardsByIpo = new Map<string, HolderAllottedCard[]>()
  for (const r of rows) {
    const holder = r.demat_accounts
    if (!holder?.phone_e164 || !r.ipos) continue
    // SOLD dropped — once it's actually sold there's nothing left to
    // "notify holder about being allotted," they already sold it.
    if (r.status !== 'ALLOTTED') continue
    if (!cardsByIpo.has(r.ipo_id)) cardsByIpo.set(r.ipo_id, [])
    const cardsForIpo = cardsByIpo.get(r.ipo_id)!
    // Keyed by phone, not name — two different demat accounts can share a
    // holder name; they never share a phone number.
    let card = cardsForIpo.find((c) => c.phone === holder.phone_e164)
    if (!card) {
      card = {
        key: `holder-allotted::${r.ipo_id}::${holder.phone_e164}`,
        holderName: holder.holder_name,
        phone: holder.phone_e164,
        ipoId: r.ipo_id,
        ipoName: r.ipos.company_name,
        listingDate: r.ipos.listing_date,
        totalLots: 0,
        hasOverride: false,
      }
      cardsForIpo.push(card)
    }
    card.totalLots += r.lots
    if (r.funder_override) card.hasOverride = true
  }
  return Array.from(cardsByIpo.values())
    .flat()
    .sort((a, b) => a.holderName.localeCompare(b.holderName) || a.ipoName.localeCompare(b.ipoName))
}

// Deliberately bare — just the allotment fact and the listing date, no
// profit numbers, no portal link. The funder gets the full breakdown in the
// card above; the account holder doesn't need more than "you got shares."
function buildHolderAllottedMessage(card: HolderAllottedCard): string {
  const PARTY = '\u{1F389}'
  const listingLine = card.listingDate
    ? `Listing date is \`${new Date(card.listingDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', weekday: 'long' })}\``
    : `Listing date isn't out yet.`
  return (
    `Hi ${card.holderName}, Good news ${PARTY} — your *${card.ipoName}* IPO application has been *allotted* to ` +
    `you! (${card.totalLots} lot${card.totalLots === 1 ? '' : 's'})\n\n${listingLine}`
  )
}

// One card per account holder per IPO whose allotted (not yet sold) shares
// list TOMORROW — the day the demat account actually needs to place the
// sell order. Only ever populated the single day before listing; it's
// empty every other day, by design, rather than a standing reminder that
// stays visible the whole holding window.
interface SellReminderCard {
  key: string
  holderName: string
  phone: string | null
  ipoId: string
  ipoName: string
  listingDate: string
  totalLots: number
  // The holder's platform + login details, so the sell message can hand
  // back everything they need to log in and sell (plus the how-to-sell PDF,
  // resolved to a signed URL at send time). null embed for funder-only
  // viewers under RLS — but they get no sell-reminder card at all anyway.
  details: SellAccountDetails
}

// "Tomorrow," in IST — the same wall-clock day the rest of this app already
// uses for "today" (nowIst().dateStr), shifted by one calendar day. Not
// UTC's `new Date()` directly, for the same reason nowIst() itself exists:
// that rolls over up to 5.5 hours early/late against IST.
function tomorrowIstDateStr(): string {
  const d = new Date(`${nowIst().dateStr}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

// Shared by both "Sell today" (listing_date === today) and "Sell tomorrow"
// (listing_date === tomorrow) — same card shape, different target date, so
// an IPO listing today and a different one listing tomorrow can both show
// up as their own section at once instead of only ever one or the other.
function buildSellReminderCards(rows: ApplicationForFunderRow[], targetDate: string): SellReminderCard[] {
  const cardsByIpo = new Map<string, SellReminderCard[]>()
  for (const r of rows) {
    const holder = r.demat_accounts
    if (!holder?.phone_e164 || !r.ipos) continue
    if (r.status !== 'ALLOTTED') continue // already SOLD needs no reminder
    if (r.ipos.listing_date !== targetDate) continue
    if (!cardsByIpo.has(r.ipo_id)) cardsByIpo.set(r.ipo_id, [])
    const cardsForIpo = cardsByIpo.get(r.ipo_id)!
    let card = cardsForIpo.find((c) => c.phone === holder.phone_e164)
    if (!card) {
      card = {
        key: `sell-reminder::${r.ipo_id}::${holder.phone_e164}`,
        holderName: holder.holder_name,
        phone: holder.phone_e164,
        ipoId: r.ipo_id,
        ipoName: r.ipos.company_name,
        listingDate: r.ipos.listing_date!,
        totalLots: 0,
        details: {
          platform: holder.platform,
          dp_client_id: holder.dp_client_id,
          application_name: holder.application_name,
          login_email: holder.login_email,
          login_password: holder.login_password,
          app_password: holder.app_password,
          t_pin: holder.t_pin,
          logged_in_notes: holder.logged_in_notes,
        },
      }
      cardsForIpo.push(card)
    }
    card.totalLots += r.lots
  }
  return Array.from(cardsByIpo.values())
    .flat()
    .sort((a, b) => a.holderName.localeCompare(b.holderName) || a.ipoName.localeCompare(b.ipoName))
}


function buildFunderAllottedMessage(card: FunderAllottedCard): string {
  const list = card.holderNames.map((h, i) => `${i + 1}. ${h.name}${h.isOverride ? ' \u{1F3F7}\u{FE0F}' : ''}`).join('\n')
  const footnote = card.holderNames.some((h) => h.isOverride)
    ? `\n\n_🏷️ = funded via a transfer to a different UPI, not that your own UPI_`
    : ''
  const listingLine = card.listingDate
    ? `Listing date of ${card.ipoName} IPO is  \`${new Date(card.listingDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', weekday: 'long' })}\``
    : `Listing date isn't out yet.`

  // Unicode escapes, not literal characters — a literal 🎉 pasted straight
  // into this file got mangled into UTF-8-interpreted-as-Latin1-then-
  // re-encoded mojibake (confirmed via a hex dump of the built output: the
  // party-popper's real UTF-8 bytes F0 9F 8E 89 came out as C3 B0 C5 B8 C5
  // BD E2 80 B0 instead), which is exactly the kind of thing that renders
  // as a blank/broken glyph on WhatsApp. \u{...} escapes are pure source
  // text — nothing about how this file gets saved/read can corrupt them.
  const PARTY = '\u{1F389}'
  const EM_DASH = '—'
  const intro = `Hi ${card.funderName}, good news  ${PARTY}${PARTY}${EM_DASH} your application(s) got *allotted* in \`${card.ipoName}\`:\n\n${list}`

  if (!card.priceHigh) {
    // No price band on file — skip the profit math rather than show ₹0s.
    return `${intro}${footnote}\n\n> Other updates are posted on ${PORTAL_URL}`
  }

  const b = expectedProfitBreakdown(card)
  // Rounds to a whole percent when the weighted average lands on/near one
  // (the common case — one holder, or several holders all sharing the same
  // profit_share_percent), otherwise shows one decimal so a genuine mixed-
  // cut average (e.g. 25%/30% split) isn't silently misrepresented as 28%.
  const cutPercentLabel = `${Math.round(card.cutPercent) === card.cutPercent ? card.cutPercent : card.cutPercent.toFixed(1)}%`
  // This is a pre-sale GMP/live-price PROJECTION — it can land negative. Per
  // expectedProfitBreakdown (and profitSplit.ts), a projected loss is never
  // the account holder's to share: their cut is 0, not profitPerLot ×
  // cutPercent%, so the "account holder tax cut" equation below would be
  // factually wrong prose on a loss even though every rupee figure is right.
  const isLoss = b.profitPerLot < 0
  const pl = isLoss ? 'loss' : 'profit'
  const holderLabel = card.holderNames.map((h) => h.name).join(' / ')
  const cutLine = isLoss
    ? `> No cut on a loss — ${holderLabel} isn't liable for any of it.\n`
    : `> ${rupees(b.profitPerLot)}− ${cutPercentLabel} (accunt holder tax cut) = ${rupees(b.netProfitPerLot)} net profit/lot\n`
  const returnLine = isLoss
    ? `> Amount to return = ${rupees(b.investedTotal)} (invested) − ${rupees(Math.abs(b.netYourProfit))} (your share of the loss) =  ${rupees(b.amountToReturn)}\n\n`
    : `> Amount to return = ${rupees(b.investedTotal)} (invested) + ${rupees(b.netYourProfit)} (profit) =  ${rupees(b.amountToReturn)}\n\n`
  return (
    `${intro}\n\n` +
    `_Expected ${pl}_\n` +
    `${rupees(b.yourProfitPerLot)}*${card.totalLots} (no. of ipo alloted)=  *${rupees(b.netYourProfit)}*\n` +
    `> ${rupees(b.lotAmount)} +  ${b.gmpPercent}% (${card.gmpOld ? 'old GMP' : 'GMP'})≈ ${rupees(b.soldPrice)} ( sold price)\n` +
    `> ${rupees(b.soldPrice)} − ${rupees(b.lotAmount)} = ${rupees(b.profitPerLot)} ${pl}/lot \n` +
    cutLine +
    `> ${rupees(b.netProfitPerLot)} ÷ 2 (your share + my share ) = ${rupees(b.yourProfitPerLot)} your ${pl}/lot\n` +
    returnLine +
    `${listingLine}${footnote}\n\n` +
    `> Other updates are posted on ${PORTAL_URL}`
  )
}

// Same message shape as buildFunderAllottedMessage (the PRE-sale projection
// above) — reusing expectedProfitBreakdown with the real sell price as its
// `livePricePerShare` param gives every number (profit/lot, amount to
// return, etc.) for free, computed off what actually happened instead of a
// GMP/live-quote guess. Only shown for applications sold on the IPO's own
// listing day (see buildSoldFunderCards) — this REPLACES the pre-sale
// projection card and the sell-reminder-to-holder for those specific
// applications, since there's nothing left to project or remind once it's
// actually sold.
function buildSoldFunderMessage(card: SoldFunderCard): string {
  const list = card.holderNames.map((h, i) => `${i + 1}. ${h.name}${h.isOverride ? ' \u{1F3F7}\u{FE0F}' : ''}`).join('\n')
  const footnote = card.holderNames.some((h) => h.isOverride)
    ? `\n\n_🏷️ = funded via a transfer to a different UPI, not that your own UPI_`
    : ''
  const PARTY = '\u{1F389}'
  const cutPercentLabel = `${Math.round(card.cutPercent) === card.cutPercent ? card.cutPercent : card.cutPercent.toFixed(1)}%`
  const b = expectedProfitBreakdown(card, card.sellPricePerShare)
  // Combined (mine + funder's) profit per lot, before the /2 split below —
  // this is exactly what the account holder owes back on top of returning
  // the original lot price, since holder's own cut is already removed by
  // this point (netProfitPerLot). Shown explicitly since the /2 breakdown
  // right below it only ever shows each half separately, not the combined
  // total the holder actually has to pay out.
  const holderPays = b.netProfitPerLot * card.totalLots
  const totalSoldAmount = b.soldPrice * card.totalLots
  // Same sign caveat as buildFunderAllottedMessage — a real sell price below
  // the issue price makes this a genuine loss, which (per
  // expectedProfitBreakdown / profitSplit.ts) the account holder never
  // shares: the "account holder cut" equation and the "my profit + your
  // funder profit combined" line are both false prose on a loss, even though
  // the rupee figures (b.netYourProfit, b.amountToReturn, …) are correct.
  const isLoss = b.profitPerLot < 0
  const pl = isLoss ? 'loss' : 'profit'
  const holderLabel = card.holderNames.map((h) => h.name).join(' / ')
  const cutLine = isLoss
    ? `> No cut on a loss — ${holderLabel} isn't liable for any of it.\n`
    : `> ${rupees(b.profitPerLot)} − ${cutPercentLabel} (account holder cut) = ${rupees(b.netProfitPerLot)} net profit/lot\n`
  const holderSection = isLoss
    ? `_Account holder returns_\n` +
      `${rupees(b.lotAmount)} (original lot price) × ${card.totalLots} = ${rupees(b.investedTotal)} (principal)\n` +
      `− ${rupees(Math.abs(holderPays))} (the loss — mine + your funder share, not ${holderLabel}'s)\n` +
      `*Remaining to pay you* = ${rupees(b.investedTotal)} − ${rupees(Math.abs(b.netYourProfit))} (your half of the loss) = *${rupees(b.amountToReturn)}*`
    : `_Account holder pays_\n` +
      `${rupees(b.lotAmount)} (original lot price) × ${card.totalLots} = ${rupees(b.investedTotal)} (principal)\n` +
      `+ ${rupees(holderPays)} (my profit + your funder profit combined)\n` +
      `*Remaining to pay you* = ${rupees(b.investedTotal)} + ${rupees(b.netYourProfit)} (your half of it) = *${rupees(b.amountToReturn)}*`
  const intro =
    `Hi ${card.funderName}, your *${card.ipoName}* application(s) have been *sold* at ` +
    `${rupees(card.sellPricePerShare)}/share for a total of ${rupees(totalSoldAmount)} ${PARTY}:\n\n${list}`
  return (
    `${intro}\n\n` +
    `_${isLoss ? 'Loss' : 'Profit'}_\n` +
    `${rupees(b.yourProfitPerLot)} × ${card.totalLots} (lots) = *${rupees(b.netYourProfit)}*\n` +
    `> ${rupees(card.sellPricePerShare)}/share × lot size = ${rupees(b.soldPrice)} (sold price)\n` +
    `> ${rupees(b.soldPrice)} − ${rupees(b.lotAmount)} = ${rupees(b.profitPerLot)} ${pl}/lot\n` +
    cutLine +
    `> ${rupees(b.netProfitPerLot)} ÷ 2 (your share + my share) = ${rupees(b.yourProfitPerLot)} your ${pl}/lot\n\n` +
    holderSection +
    `${footnote}\n\n` +
    `> Other updates are posted on ${PORTAL_URL}`
  )
}

// Local calendar day, not UTC — an application entered at 11pm IST is
// "today" to whoever's looking at this page, even though its applied_at
// timestamp may already have rolled into tomorrow in UTC.
function isToday(isoTimestamp: string): boolean {
  const d = new Date(isoTimestamp)
  const now = new Date()
  return (
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  )
}

// Excludes self-funded applications (no bank_account_id, so no one else to
// message) and anything not currently live — a funder shouldn't get pinged
// about an IPO that already closed and settled months ago. Grouped by name
// PER IPO, using the same fuzzy sameIdentity() this app already uses for
// attribution credit — not an exact string match, which used to split one
// real person into several separate cards/messages the moment they funded
// through UPI accounts with differently-spelled holder names ("Avinash" vs
// "Avinash sir"), each producing its own card even for the same IPO. Each
// application line still shows its own UPI ID regardless of which spelling
// merged into the card.
function buildFunderIpoCards(rows: ApplicationForFunderRow[]): FunderIpoCard[] {
  const cardsByIpo = new Map<string, FunderIpoCard[]>()
  for (const r of rows) {
    const funder = effectiveFunder(r)
    const name = funder?.account_holder_name
    if (!name || !r.ipos || !isLiveIpo(r.ipos)) continue
    if (!cardsByIpo.has(r.ipo_id)) cardsByIpo.set(r.ipo_id, [])
    const cardsForIpo = cardsByIpo.get(r.ipo_id)!
    let card = cardsForIpo.find((c) => sameIdentity(c.funderName, name))
    if (!card) {
      card = {
        key: `${r.ipo_id}::${cardsForIpo.length}`,
        funderName: name,
        phone: funder?.phone_e164 ?? null,
        ipoId: r.ipo_id,
        ipoName: r.ipos.company_name,
        applications: [],
      }
      cardsForIpo.push(card)
    } else if (name.length > card.funderName.length) {
      // Prefer the fuller spelling as the canonical display name, same
      // "longer wins" rule the attribution credit-merge already uses.
      card.funderName = name
    }
    if (!card.phone && funder?.phone_e164) card.phone = funder.phone_e164
    card.applications.push({
      holderName: r.demat_accounts?.holder_name ?? 'Unknown',
      // Still the LITERAL UPI that paid, even under a funder override — the
      // override changes who gets credited/messaged, not what actually
      // happened technically on ipoji.
      upiId: r.bank_accounts?.upi_id ?? null,
      lots: r.lots,
      createdAt: r.applied_at,
      mandateStatus: r.mandate_status,
      ipojiStatusText: r.ipoji_status_text,
      isOverride: !!r.funder_override,
    })
  }
  return Array.from(cardsByIpo.values())
    .flat()
    // IPO first, funder name only to break ties within the same IPO — all
    // of one IPO's funders now sit together, instead of every funder's
    // cards for different IPOs being interleaved alphabetically by name.
    .sort((a, b) => a.ipoName.localeCompare(b.ipoName) || a.funderName.localeCompare(b.funderName))
}

// Full URL, protocol included — a bare domain (tried first, to keep the
// message shorter) doesn't reliably get auto-linked by WhatsApp's mobile
// client, so it just sat there as dead text instead of a tappable link.
const PORTAL_URL = 'https://mohit-kumar-singh-ipo-ledger.vercel.app/'

// Plain text glyphs, not color emoji — see the ✓ comment below for why
// (missing glyphs on several WhatsApp fonts render as a blank box).
// CANCELLED means the funder never actually approved the UPI block, ✗
// makes that failure visible instead of the line just looking identical to
// a still-pending one. A still-PENDING mandate whose raw ipoji text
// mentions "bank" is at the sponsor-bank-accepted stage — further along
// than a bare "bid placed" but not yet the investor's own approval — ⟳
// marks that in-between state so it doesn't read as fully done (✓) or
// untouched (nothing).
function mandateSymbol(app: FunderApplicationDetail): string {
  if (app.mandateStatus === 'CANCELLED') return ' ✗'
  if (app.mandateStatus === 'APPROVED') return ' ✓'
  if (app.ipojiStatusText && /bank/i.test(app.ipojiStatusText)) return ' ⟳'
  return ''
}

// Superseded by buildFunderCombinedMessage below, which does the same
// per-IPO body (UPI-grouped) but across every live IPO a funder has, in one
// message instead of one per IPO.

// Groups per-(funder, IPO) cards by funder ONLY (fuzzy sameIdentity match,
// same as buildFunderIpoCards) — feeds buildFunderCombinedMessage below so a
// funder live across several IPOs gets ONE message covering all of them,
// not a separate message per IPO.
function groupFunderCardsByFunder(cards: FunderIpoCard[]): { name: string; cards: FunderIpoCard[] }[] {
  const groups: { name: string; cards: FunderIpoCard[] }[] = []
  for (const c of cards) {
    let g = groups.find((g) => sameIdentity(g.name, c.funderName))
    if (!g) {
      g = { name: c.funderName, cards: [] }
      groups.push(g)
    } else if (c.funderName.length > g.name.length) {
      g.name = c.funderName
    }
    g.cards.push(c)
  }
  return groups
}

// One message, every live IPO this funder has funded — a per-IPO section
// each, same UPI-grouped body buildFunderIpoMessage already produces per
// IPO, just concatenated instead of sent as N separate messages.
function buildFunderCombinedMessage(cards: FunderIpoCard[], opts?: { todayOnly?: boolean }): string {
  const funderName = cards[0].funderName
  const sections = cards.map((card) => {
    const groups = new Map<string, FunderApplicationDetail[]>()
    for (const app of card.applications) {
      const key = app.upiId ?? 'No UPI ID'
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(app)
    }
    const body = Array.from(groups.entries())
      .map(
        ([upi, apps]) =>
          `_via_ \`${upi}\` :-\n${apps.map((a, i) => `${i + 1}. ${a.holderName}${a.isOverride ? ' \u{1F3F7}\u{FE0F}' : ''}${mandateSymbol(a)}`).join('\n')}`,
      )
      .join('\n\n')
    return `*${card.ipoName}* (${card.applications.length}):\n${body}`
  })
  const total = cards.reduce((s, c) => s + c.applications.length, 0)
  const hasOverride = cards.some((c) => c.applications.some((a) => a.isOverride))
  const intro = opts?.todayOnly
    ? `Hi ${funderName}, here's what you funded *today*:`
    : `Hi ${funderName}, here's what you've funded across your live IPOs:`
  const footnote = hasOverride
    ? `\n\n_🏷️ = funded via a transfer to a different UPI, not that applicant's own._`
    : ''
  return (
    `${intro}\n\n${sections.join('\n\n')}\n\n` +
    `\`Total = ${total}\`${footnote}\n\n` +
    `> Other updates are posted on ${PORTAL_URL}`
  )
}

export function NotificationsPage() {
  const { profile } = useAuth()
  const isAdmin = profile?.role === 'admin'
  const queryClient = useQueryClient()
  // Filters the funder cards below to only the applications entered today —
  // for the common case of "I just added a batch of applications this
  // morning, tell the funder about those specifically" instead of resending
  // the full running total every time.
  const [todayOnly, setTodayOnly] = useState(false)
  const [openingId, setOpeningId] = useState<string | null>(null)
  const [openIpoIds, setOpenIpoIds] = useState<Set<string>>(new Set())
  function toggleIpoOpen(ipoId: string) {
    setOpenIpoIds((s) => {
      const next = new Set(s)
      if (next.has(ipoId)) next.delete(ipoId)
      else next.add(ipoId)
      return next
    })
  }

  interface NotificationsData {
    funderCards: FunderIpoCard[]
    allottedCards: FunderAllottedCard[]
    holderAllottedCards: HolderAllottedCard[]
    sellTodayCards: SellReminderCard[]
    sellTomorrowCards: SellReminderCard[]
    soldCards: SoldFunderCard[]
    // Non-admin only — a funder-only viewer has no funder/holder cards to
    // show at all (those sections are admin-only above), which used to leave
    // them looking at a completely blank page once the old flat 'Messages'
    // table was removed. RLS already scopes this to just their own
    // notifications either way, same as the old table did.
    myNotifications: Notification[]
  }
  // isAdmin in the key — the query genuinely fetches different things per
  // role (myNotifications is only ever fetched for a non-admin), so a
  // change in isAdmin has to land on a different cache entry, not just
  // silently keep serving whichever role fetched first.
  const notificationsQueryKey = ['notifications-page', isAdmin] as const
  // Was a local useState + manual load() run once on mount (and again
  // whenever isAdmin flipped) — one useQuery instead, so revisiting this
  // page within staleTime renders the previous cards instantly rather than
  // a spinner over data that was already on screen a moment ago.
  const notificationsQuery = useQuery<NotificationsData>({
    queryKey: notificationsQueryKey,
    queryFn: async () => {
      const [fundersRes, myNotifsRes] = await Promise.all([
        // Not admin-gated — RLS already scopes this to "every application" for
        // admin and "just what I funded" for a funder-only viewer, which is
        // exactly what the (now non-admin-visible-too) 'Allotment updates'
        // card below needs: a funder's own 'this IPO is allotted, funded by
        // you' card.
        // Every application ever — paged past PostgREST's 1000-row cap
        // (see fetchAllRows), `id` breaking applied_at ties.
        fetchAllRows((from, to) => supabase
          .from('applications')
          .select(
            // Explicit FK on both bank_accounts embeds — applications now
            // has two relationships into that table (bank_account_id, the
            // literal paying UPI, and funder_override_id, migration 0063)
            // — and funder cards/messages prefer the override when set
            // (see effectiveFunder()).
            'demat_id, ipo_id, lots, applied_at, status, mandate_status, ipoji_status_text, bid_amount, sell_price, split_profit_with_funder, ' +
              'ipos(company_name, open_date, close_date, listing_date, price_high, lot_size, gmp_notes, gmp_updated_at, is_archived), ' +
              'demat_accounts(holder_name, profit_share_percent, phone_e164, platform, dp_client_id, ' +
              'application_name, login_email, login_password, app_password, t_pin, logged_in_notes), ' +
              'bank_accounts!bank_account_id(account_holder_name, phone_e164, upi_id), ' +
              'funder_override:bank_accounts!funder_override_id(account_holder_name, phone_e164, upi_id), ' +
              'application_sells(shares, price, sold_on)',
          )
          // No .or(bank_account_id/funder_override_id not null) filter —
          // that used to drop genuinely self-funded applications (no
          // bank/UPI account tracked at all) from every card below
          // entirely, including "my own" IPOs. effectiveFunder() falls
          // back to the demat holder identity when neither is set, same
          // as the attribution pie chart already does — this just needs
          // the row to actually be fetched for that fallback to run.
          .order('applied_at', { ascending: false })
          .order('id')
          .range(from, to)),
        !isAdmin
          ? supabase.from('notifications').select('*').order('created_at', { ascending: false }).limit(50)
          : Promise.resolve({ data: [], error: null }),
      ])
      // Surfaced instead of silently swallowed — the funders query used to
      // just fall back to an empty array on any error (data ?? []), so a
      // real failure here looked identical to "nobody's funded anything
      // live," no visible sign anything was actually wrong. Thrown, not
      // returned as a field, so it goes through the query's own isError/
      // error state like every other query in this app.
      if (fundersRes.error) throw fundersRes.error
      // Archived filtered out HERE, once, for every card built below — was
      // previously never checked in this file at all (ipos.is_archived
      // wasn't even selected), so an IPO that auto-archived because every
      // application on it settled (e.g. all marked NOT_ALLOTTED) could still
      // show up in the "Funders" overview: buildFunderIpoCards gates on
      // isLiveIpo() (a pure date-range check, open_date..listing_date) which
      // has no idea an IPO was archived — confirmed live: Behari Lal
      // Engineering, is_archived=true, still within its listing_date window,
      // kept appearing there.
      // hydrateDematAccounts — for a funder-only viewer the demat_accounts
      // embed is RLS-blocked (null), and buildFunderAllottedCards' own
      // `profit_share_percent ?? 25` fallback would then project their
      // expected profit off a cut percentage that isn't the real one (the
      // account this fires on most is 30%, not 25%). Same fix Dashboard and
      // Payouts already carry; this page was missed. No-ops for admin.
      const funderRows = (
        await hydrateDematAccounts((fundersRes.data ?? []) as unknown as ApplicationForFunderRow[])
      ).filter((r) => !r.ipos?.is_archived)
      const todayStr = nowIst().dateStr
      // Already sold — nothing left to project (it's real now) or remind the
      // holder about (they already sold), regardless of exactly which day it
      // listed on. NOT date-gated to "listed today" — a sale entered a day or
      // two after listing (the realistic common case, not same-day) still
      // needs to drop out of the pre-sale projection and show up in the real
      // "Sold" section below instead of lingering there forever with a stale
      // GMP-based guess.
      const isSold = (r: ApplicationForFunderRow) => r.status === 'SOLD'
      return {
        funderCards: buildFunderIpoCards(funderRows),
        allottedCards: buildFunderAllottedCards(
          funderRows.filter((r) => !isSold(r)),
          sameIdentity,
          undefined,
          isAdmin ? (profile?.full_name ?? null) : null,
        ),
        holderAllottedCards: buildHolderAllottedCards(funderRows),
        sellTodayCards: buildSellReminderCards(funderRows, todayStr),
        sellTomorrowCards: buildSellReminderCards(funderRows, tomorrowIstDateStr()),
        soldCards: buildSoldFunderCards(
          funderRows.filter((r) => isSold(r) && r.sell_price != null),
          sameIdentity,
          isAdmin ? (profile?.full_name ?? null) : null,
        ),
        myNotifications: (myNotifsRes.data ?? []) as Notification[],
      }
    },
  })
  const funderCards = notificationsQuery.data?.funderCards ?? []
  const allottedCards = notificationsQuery.data?.allottedCards ?? []
  const holderAllottedCards = notificationsQuery.data?.holderAllottedCards ?? []
  const sellTodayCards = notificationsQuery.data?.sellTodayCards ?? []
  const sellTomorrowCards = notificationsQuery.data?.sellTomorrowCards ?? []
  const soldCards = notificationsQuery.data?.soldCards ?? []
  const myNotifications = notificationsQuery.data?.myNotifications ?? []
  const loading = notificationsQuery.isPending
  const fundersError = notificationsQuery.error ? friendlyError(notificationsQuery.error) : null

  function load() {
    queryClient.invalidateQueries({ queryKey: notificationsQueryKey })
  }

  async function openMyNotification(n: Notification) {
    setOpeningId(n.id)
    await openWhatsAppForNotification(n)
    setOpeningId(null)
    load()
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="page-title" style={{ color: 'var(--ink-primary)' }}>
          Notifications
        </h1>
      </div>

      {!loading && fundersError && (
        <p className="badge badge-critical w-fit">Couldn't load {isAdmin ? 'funders' : 'your allotments'}: {fundersError}</p>
      )}

      {/* Top of the page, above everything else — the most time-sensitive
          thing here on any day it's non-empty. Both can show at once: an
          IPO listing today and a different one listing tomorrow each get
          their own section. Empty (and hidden) every other day. */}
      {isAdmin && !loading && sellTodayCards.length > 0 && (
        <SellReminderSection title="Sell today" when="today" cards={sellTodayCards} />
      )}
      {isAdmin && !loading && sellTomorrowCards.length > 0 && (
        <SellReminderSection title="Sell tomorrow" when="tomorrow" cards={sellTomorrowCards} />
      )}

      {/* Any application already marked SOLD — replaces both the
          sell-reminder (nothing left to remind, already sold) and the
          pre-sale "Allotment updates" projection (nothing left to project,
          it's real now) for exactly these applications. Not restricted to
          "listed today" — a sale entered a day or two after listing (the
          realistic common case) still needs this real-numbers card instead
          of lingering in the pre-sale projection forever. Real numbers via
          computeProfitSplit, not a GMP/live-price guess. */}
      {isAdmin && !loading && soldCards.length > 0 && (
        <section>
          <h2 className="mb-2 flex items-center gap-1.5 text-sm font-semibold" style={{ color: 'var(--ink-secondary)' }}>
            Sold
            <InfoTooltip text="One card per funder per IPO whose funded accounts already show as SOLD — with the real profit, computed from the actual sell price entered, not a GMP/live-price estimate." />
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {soldCards.map((c) => {
              const message = buildSoldFunderMessage(c)
              return (
                // Plain .card, not the green .allotted-card treatment —
                // sold is a closed-out, routine record at this point, not
                // the "you got shares" moment that tint is for.
                <div key={c.key} className="card stagger-item flex items-center justify-between gap-2 p-3">
                  <div className="min-w-0">
                    <p className="truncate font-medium" style={{ color: 'var(--ink-primary)' }}>
                      {c.funderName}
                    </p>
                    <p className="truncate text-xs" style={{ color: 'var(--ink-muted)' }}>
                      {/* Total sold amount (per-share price × lot size ×
                          total lots), not the per-share figure — "sold at
                          ₹X/share" made someone do that multiplication
                          themselves to know what actually changed hands. */}
                      {firstIpoWord(c.ipoName)} · sold for {rupees(c.sellPricePerShare * c.lotSize * c.totalLots)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => c.phone && sendCustomWhatsapp(c.phone, message)}
                    disabled={!c.phone}
                    title={c.phone ? 'Send' : 'No phone number on file for this bank/UPI account'}
                    aria-label="Send"
                    className="btn-secondary shrink-0 !p-2 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <PaperAirplaneIcon size={14} />
                  </button>
                </div>
              )
            })}
          </div>
        </section>
      )}

      {/* Non-admin only — the funder/holder card sections below are
          admin-only, so without this a funder-only viewer had nothing to
          look at here at all once the old flat table was removed. Compact
          on purpose (name + status + one action), not a rebuild of the old
          full table. */}
      {!isAdmin && !loading && (
        <section>
          <h2 className="mb-2 text-sm font-semibold" style={{ color: 'var(--ink-secondary)' }}>
            Your messages
          </h2>
          {myNotifications.length === 0 ? (
            <p className="card p-4 text-sm" style={{ color: 'var(--ink-muted)' }}>
              No messages yet.
            </p>
          ) : (
            <div className="space-y-2">
              {myNotifications.map((n) => (
                <div key={n.id} className="card flex items-center justify-between gap-3 p-3 text-sm">
                  <div className="min-w-0">
                    <p className="truncate" style={{ color: 'var(--ink-primary)' }}>
                      {renderMessageBody(n.template_name, (n.variables as { params?: string[] } | null)?.params ?? []).split('\n')[0]}
                    </p>
                    <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                      {new Date(n.created_at).toLocaleString()} · {n.status}
                    </p>
                  </div>
                  {(n.status === 'QUEUED' || n.status === 'FAILED') && (
                    <button
                      onClick={() => openMyNotification(n)}
                      disabled={openingId === n.id}
                      className="btn-secondary shrink-0 text-xs disabled:opacity-50"
                    >
                      {openingId === n.id ? 'Opening…' : 'Open WhatsApp'}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Non-admin sees this too, not just admin — a funder's own "this IPO
          is allotted, funded by you" card, same underlying data (RLS
          already scopes it to just their own applications), just no Send
          button (nothing to send to themselves) — the expected-profit
          number is shown directly instead, since that's the actual thing
          they're here to see: what they should expect back on their own
          money. v1.170.0 briefly hid this (funder sees status only, not
          the payout math) — reinstated on request; a funder wanting to see
          their own expected return on their own money is a reasonable
          thing to show them, not something that needs hiding. */}
      {!loading && allottedCards.length > 0 && (
        <section>
          <h2 className="mb-2 flex items-center gap-1.5 text-sm font-semibold" style={{ color: 'var(--ink-secondary)' }}>
            {isAdmin ? 'Allotment updates' : 'Allotted — funded by you'}
            <InfoTooltip text="One card per funder per IPO where at least one of their funded accounts got allotted — with an expected-profit projection based on the IPO's price band and GMP." />
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {allottedCards.map((c) => {
              const message = buildFunderAllottedMessage(c)
              // netYourProfit for admin (their own cut); funderShareTotal
              // for the funder viewing their own card — showing them the
              // admin's cut labeled as their own profit was the actual bug
              // behind a funder's number here not matching their own share
              // shown anywhere else in the portal.
              const profit = c.priceHigh
                ? isAdmin
                  ? expectedProfitBreakdown(c).netYourProfit
                  : expectedProfitBreakdown(c).funderShareTotal
                : null
              return (
                <div key={c.key} className="allotted-card stagger-item flex items-center justify-between gap-2 p-3">
                  <div className="min-w-0">
                    <p className="truncate font-medium" style={{ color: 'var(--ink-primary)' }}>
                      {isAdmin ? c.funderName : firstIpoWord(c.ipoName)}
                    </p>
                    <p className="truncate text-xs" style={{ color: 'var(--ink-muted)' }}>
                      {isAdmin ? `${firstIpoWord(c.ipoName)} · ${c.holderNames.length} allotted` : `${c.holderNames.length} account(s) allotted`}
                    </p>
                  </div>
                  {isAdmin ? (
                    <button
                      type="button"
                      onClick={() => c.phone && sendCustomWhatsapp(c.phone, message)}
                      disabled={!c.phone}
                      title={c.phone ? 'Send' : 'No phone number on file for this bank/UPI account'}
                      aria-label="Send"
                      className="btn-secondary shrink-0 !p-2 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <PaperAirplaneIcon size={14} />
                    </button>
                  ) : (
                    profit != null && (
                      <span
                        className="shrink-0 text-sm font-semibold"
                        style={{ color: profit >= 0 ? 'var(--good)' : 'var(--critical)' }}
                      >
                        {rupees(profit)}
                      </span>
                    )
                  )}
                </div>
              )
            })}
          </div>
        </section>
      )}

      {isAdmin && !loading && holderAllottedCards.length > 0 && (
        <section>
          <h2 className="mb-2 flex items-center gap-1.5 text-sm font-semibold" style={{ color: 'var(--ink-secondary)' }}>
            Notify holders — allotted
            <InfoTooltip text={`One card per account holder per IPO where their own application got allotted — a plain "you got shares" notice sent to the account holder themselves, separate from the funder's profit-projection message above.`} />
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {holderAllottedCards.map((c) => {
              const message = buildHolderAllottedMessage(c)
              return (
                <div key={c.key} className="allotted-card stagger-item flex items-center justify-between gap-2 p-3">
                  <div className="min-w-0">
                    <p className="truncate font-medium" style={{ color: 'var(--ink-primary)' }}>
                      {c.holderName}
                      {c.hasOverride && (
                        <span className="ml-1.5" title="Funded via a transfer to a different UPI account">
                          {'\u{1F3F7}\u{FE0F}'}
                        </span>
                      )}
                    </p>
                    <p className="truncate text-xs" style={{ color: 'var(--ink-muted)' }}>
                      {firstIpoWord(c.ipoName)} · {c.totalLots} lot(s)
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => c.phone && sendCustomWhatsapp(c.phone, message)}
                    disabled={!c.phone}
                    title={c.phone ? 'Send' : 'No phone number on file for this account'}
                    aria-label="Send"
                    className="btn-secondary shrink-0 !p-2 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <PaperAirplaneIcon size={14} />
                  </button>
                </div>
              )
            })}
          </div>
        </section>
      )}

      {isAdmin && !loading && funderCards.length > 0 && (
        <section>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold" style={{ color: 'var(--ink-secondary)' }}>
              Funders
              {/* Today-only view — same funder cards, but each one's message
                  and app count are recomputed from just today's applications,
                  and cards where the funder has nothing new today drop out
                  entirely rather than showing an empty card. */}
              <InfoTooltip
                text={
                  todayOnly
                    ? "Open an IPO to see who funded it, showing only applications entered today — for messaging a funder about just what's new."
                    : 'Open an IPO to see who funded it. A funder live across several IPOs gets ONE combined message covering all of them, not one per IPO.'
                }
              />
            </h2>
            <label className="flex cursor-pointer items-center gap-1.5 text-xs" style={{ color: 'var(--ink-secondary)' }}>
              <input
                type="checkbox"
                checked={todayOnly}
                onChange={(e) => setTodayOnly(e.target.checked)}
                className="cursor-pointer"
              />
              Today's applications only
            </label>
          </div>
          {(() => {
            // Filtered once, shared by both the combined-message grouping
            // (across every live IPO) and the per-IPO accordion below — so
            // "today only" narrows both consistently.
            const filtered = funderCards
              .map((c) => (todayOnly ? { ...c, applications: c.applications.filter((a) => isToday(a.createdAt)) } : c))
              .filter((c) => c.applications.length > 0)
            const combinedByFunder = groupFunderCardsByFunder(filtered)
            const messageByKey = new Map<string, string>()
            for (const g of combinedByFunder) {
              const message = buildFunderCombinedMessage(g.cards, { todayOnly })
              for (const c of g.cards) messageByKey.set(c.key, message)
            }
            const cardsByIpo = new Map<string, { ipoId: string; ipoName: string; cards: FunderIpoCard[] }>()
            for (const c of filtered) {
              if (!cardsByIpo.has(c.ipoId)) cardsByIpo.set(c.ipoId, { ipoId: c.ipoId, ipoName: c.ipoName, cards: [] })
              cardsByIpo.get(c.ipoId)!.cards.push(c)
            }
            return Array.from(cardsByIpo.values())
              .sort((a, b) => a.ipoName.localeCompare(b.ipoName))
              .map((group) => {
                const open = openIpoIds.has(group.ipoId)
                return (
                  <div key={group.ipoId} className="card mb-2 p-0">
                    <button
                      type="button"
                      onClick={() => toggleIpoOpen(group.ipoId)}
                      className="flex w-full items-center justify-between gap-2 p-3"
                    >
                      <span className="truncate text-sm font-medium" style={{ color: 'var(--ink-primary)' }}>
                        {firstIpoWord(group.ipoName)}
                      </span>
                      <span style={{ display: 'inline-flex', transform: open ? 'rotate(180deg)' : undefined }}>
                        <ChevronDownIcon size={16} fill="var(--ink-muted)" />
                      </span>
                    </button>
                    {open && (
                      <div className="space-y-2 p-3 pt-0">
                        {group.cards.map((c) => {
                          const message = messageByKey.get(c.key)!
                          const holderNames = new Set(c.applications.map((a) => a.holderName))
                          const relatedHolderCards = holderAllottedCards.filter(
                            (h) => h.ipoId === c.ipoId && holderNames.has(h.holderName),
                          )
                          return (
                            <div key={c.key} className="space-y-1.5">
                              <div className="stagger-item flex items-center justify-between gap-2 rounded-lg p-2" style={{ background: 'var(--hover-surface)' }}>
                                <div className="min-w-0">
                                  <p className="truncate font-medium" style={{ color: 'var(--ink-primary)' }}>
                                    {c.funderName}
                                  </p>
                                  <p className="truncate text-xs" style={{ color: 'var(--ink-muted)' }}>
                                    {c.applications.length} app{c.applications.length === 1 ? '' : 's'}
                                  </p>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => c.phone && sendCustomWhatsapp(c.phone, message)}
                                  disabled={!c.phone}
                                  title={c.phone ? 'Send' : 'No phone number on file for this bank/UPI account'}
                                  aria-label="Send"
                                  className="btn-secondary shrink-0 !p-2 disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  <PaperAirplaneIcon size={14} />
                                </button>
                              </div>
                              {relatedHolderCards.map((h) => {
                                const holderMessage = buildHolderAllottedMessage(h)
                                return (
                                  <div key={h.key} className="flex items-center justify-between gap-2 rounded-lg p-2 pl-4" style={{ background: 'var(--hover-surface)' }}>
                                    <p className="min-w-0 truncate text-xs" style={{ color: 'var(--ink-secondary)' }}>
                                      Notify {h.holderName} · {h.totalLots} lot{h.totalLots === 1 ? '' : 's'}
                                    </p>
                                    <button
                                      type="button"
                                      onClick={() => h.phone && sendCustomWhatsapp(h.phone, holderMessage)}
                                      disabled={!h.phone}
                                      title={h.phone ? 'Send' : 'No phone number on file for this account'}
                                      aria-label="Send"
                                      className="btn-secondary shrink-0 !p-1.5 disabled:cursor-not-allowed disabled:opacity-50"
                                    >
                                      <PaperAirplaneIcon size={12} />
                                    </button>
                                  </div>
                                )
                              })}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })
          })()}
        </section>
      )}

      {loading && <InlineSpinner />}
    </div>
  )
}

function SellReminderSection({
  title,
  when,
  cards,
}: {
  title: string
  when: 'today' | 'tomorrow'
  cards: SellReminderCard[]
}) {
  // Send is async now — it resolves the platform's how-to-sell PDF to a
  // signed URL before opening WhatsApp, so the button shows a brief busy
  // state while that round trip happens.
  const [sending, setSending] = useState<string | null>(null)

  async function send(c: SellReminderCard) {
    if (!c.phone) return
    setSending(c.key)
    const pdfUrl = await resolveSellPdfUrl(c.details.platform)
    const message = buildSellReminderText({
      holderName: c.holderName,
      ipoName: c.ipoName,
      lots: c.totalLots,
      listingPhrase: `lists ${when}`,
      details: c.details,
      pdfUrl,
    })
    sendCustomWhatsapp(c.phone, message)
    setSending(null)
  }

  return (
    <section>
      <h2 className="mb-2 flex items-center gap-1.5 text-sm font-semibold" style={{ color: 'var(--ink-secondary)' }}>
        {title}
        <InfoTooltip
          text={`One card per account holder per IPO whose allotted shares list ${when} — a reminder that we'll be selling around 10 AM, with the holder's login details and the how-to-sell PDF for their platform. Only shows up ${when === 'today' ? 'on listing day' : 'the day before listing'}.`}
        />
      </h2>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {cards.map((c) => (
          <div key={c.key} className="card stagger-item flex items-center justify-between gap-2 p-3">
            <div className="min-w-0">
              <p className="truncate font-medium" style={{ color: 'var(--ink-primary)' }}>
                {c.holderName}
              </p>
              <p className="truncate text-xs" style={{ color: 'var(--ink-muted)' }}>
                {firstIpoWord(c.ipoName)} · {c.totalLots} lot(s) · lists {when}
              </p>
            </div>
            <button
              type="button"
              onClick={() => send(c)}
              disabled={!c.phone || sending === c.key}
              title={sending === c.key ? 'Preparing…' : c.phone ? 'Send' : 'No phone number on file for this account'}
              aria-label={sending === c.key ? 'Preparing' : 'Send'}
              className="btn-secondary shrink-0 !p-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {sending === c.key ? (
                <span
                  className="inline-block animate-spin rounded-full border-2"
                  style={{ width: 14, height: 14, borderColor: 'var(--border-strong)', borderTopColor: 'var(--accent)' }}
                  role="status"
                  aria-hidden="true"
                />
              ) : (
                <PaperAirplaneIcon size={14} />
              )}
            </button>
          </div>
        ))}
      </div>
    </section>
  )
}
