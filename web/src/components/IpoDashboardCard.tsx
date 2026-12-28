import { useEffect, useRef } from 'react'
import { Link } from 'react-router-dom'
import { CheckCircleIcon } from '@primer/octicons-react'
import { AttributionChart, AttributionLegend } from './AttributionChart'
import { IpoProgressGauge } from './IpoProgressGauge'
import { IpoTimeline } from './IpoTimeline'
import type { IpoAttribution } from '../lib/applicationAttribution'
import { ShareholderQuotaIcon } from './ShareholderQuotaIcon'
import { estimateLotProfit } from '../lib/lotProfitEstimate'
import { firstIpoWord } from '../lib/ipoDisplayName'

// One self-contained card per IPO — company name/GMP/subscription/dates up
// top, the attribution donut and the progress ring side by side below.
// Clicking specifically the "N left" badge inside the gauge (not the card
// at large) reveals that IPO's own "accounts yet to apply" list — the
// whole card used to be one big click target, which meant clicking
// anywhere near the donut/legend/dates to, say, read a name also toggled
// the expand panel as an unwanted side effect.
function inr(n: number): string {
  const r = Math.round(n)
  return `${r < 0 ? '−' : ''}₹${Math.abs(r).toLocaleString('en-IN')}`
}

export function IpoDashboardCard({
  companyName,
  openDate,
  closeDate,
  allotmentDate,
  listingDate,
  gmpNotes,
  gmpOld,
  priceHigh,
  lotSize,
  subscriptionRate,
  applied,
  totalActive,
  remainingHolderNames,
  shareholderQuotaNames,
  attribution,
  expanded,
  onToggleExpanded,
  allottedCount,
  ipoId,
  shareholderIssueSize,
  retailIssueSize,
  parentCompanyName,
  parentPrice,
  expectedProfit,
  hasShareholderQuota,
}: {
  companyName: string
  openDate: string
  closeDate: string | null
  allotmentDate: string | null
  listingDate: string | null
  gmpNotes: string | null
  // "old" / "old, from 24 Dec" when the saved GMP is out of date, else null.
  gmpOld?: string | null
  // Feed estimateLotProfit alongside gmpNotes — both null-able, since a
  // brand-new IPO can have a price band before ipoji ever reports a GMP
  // number, or vice versa. The estimate line below only renders once both
  // are actually available.
  priceHigh: number | null
  lotSize: number
  subscriptionRate: string | null
  applied: number
  totalActive: number
  remainingHolderNames: string[]
  // Accounts that hold the parent company's shares and still owe a
  // shareholder-quota application. Listed after the retail names, each with
  // the quota icon — an account owing both appears twice (plain, then icon).
  shareholderQuotaNames?: string[]
  attribution: IpoAttribution | undefined
  expanded: boolean
  onToggleExpanded: () => void
  // How many demat accounts are already marked ALLOTTED (or SOLD) for this
  // IPO — 0 hides the badge entirely rather than showing "0 allotted"
  // before anyone's marked anything yet.
  allottedCount: number
  ipoId: string
  // Shareholder-quota badge trigger + parent company display (e.g. CMPDI's
  // quota for existing Coal India shareholders) — see IposPage's IpoCard for
  // the admin-side equivalent. parentPrice is looked up by the page (one
  // batched fetch-stock-price call per load), not fetched per card.
  shareholderIssueSize?: string | null
  // The IPO's own retail issue size (e.g. "₹120 Cr") — shown inside the
  // progress gauge, under the applied/left ratio. See IpoProgressGauge.
  retailIssueSize?: string | null
  parentCompanyName?: string | null
  parentPrice?: { price: number | null; stale: boolean }
  // Set once something is allotted and unsold: overall = the whole funded
  // IPO's expected profit, mine = the viewer's own net share. Replaces the
  // generic 1-lot estimate next to the name.
  expectedProfit?: { overall: number; mine: number }
  // This IPO has a shareholder quota (a parent company is set, or a quota size
  // is listed) - shown as the bank symbol beside the name.
  hasShareholderQuota?: boolean
}) {
  const accountsLeft = Math.max(totalActive - applied, 0)
  const leftEntries: { name: string; quota: boolean }[] = [
    ...remainingHolderNames.map((name) => ({ name, quota: false })),
    ...(shareholderQuotaNames ?? []).map((name) => ({ name, quota: true })),
  ].sort((a, b) => a.name.localeCompare(b.name) || Number(a.quota) - Number(b.quota))
  // Driven by the list itself: an account that applied retail but still owes
  // its shareholder-quota application is "left" too, though the ring is full.
  const canExpand = leftEntries.length > 0
  const cardRef = useRef<HTMLDivElement>(null)
  // Indicative only — not tied to any real application/account, just "if you
  // fund one lot of this and it gets allotted, at today's GMP." Real per-
  // application numbers (once something's actually allotted) live in the
  // "Expected profit" stat tile instead, which uses each account's own
  // profit_share_percent and an actual bid_amount rather than this generic
  // default cut and a single hypothetical lot.
  const lotEstimate = estimateLotProfit(priceHigh, lotSize, gmpNotes)

  // Fires a 5s confetti shower, anchored at this card's own position (not
  // full-viewport-centered), every time this card mounts (page load/reload)
  // with every active account already applied to this IPO — deliberately
  // NOT once-ever: a reload is the reward, not a one-time surprise.
  // totalActive > 0 guards against firing on a 0/0 IPO nobody's applied to
  // at all (accountsLeft is also 0 there, but there's nothing to celebrate).
  useEffect(() => {
    if (accountsLeft !== 0 || leftEntries.length !== 0 || totalActive === 0) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    let cancelled = false
    import('canvas-confetti').then(({ default: confetti }) => {
      if (cancelled) return
      const rect = cardRef.current?.getBoundingClientRect()
      const originX = rect ? (rect.left + rect.width / 2) / window.innerWidth : 0.5
      const originY = rect ? (rect.top + rect.height / 2) / window.innerHeight : 0.4
      const myConfetti = confetti.create(undefined, { resize: true, useWorker: true })
      const palette = ['#ec4899', '#a855f7', '#8b5cf6', '#fb923c', '#facc15', '#38bdf8']
      const durationMs = 5000
      const end = Date.now() + durationMs
      ;(function frame() {
        if (cancelled) return
        myConfetti({
          particleCount: 3,
          startVelocity: 20,
          spread: 100,
          ticks: 200,
          decay: 0.92,
          gravity: 0.9,
          origin: { x: originX + (Math.random() - 0.5) * 0.2, y: originY },
          colors: palette,
          scalar: 0.9,
        })
        if (Date.now() < end) requestAnimationFrame(frame)
      })()
    })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountsLeft, totalActive, ipoId])

  return (
    <div ref={cardRef} className="glass-card stagger-item space-y-2.5 p-4">
      {/* "N left" used to sit here as its own badge — moved down into
          IpoProgressGauge itself, directly under the applied/total ratio
          it's derived from, since it's a reading of the ring, not a
          separate header-level fact. */}
      <div className="flex items-center gap-2">
        {/* First word only — full company names are the IPOs page's own
            job (see lib/ipoDisplayName.ts); every other screen, this
            Dashboard card included, uses the short form. */}
        <h3 className="truncate text-sm font-semibold" style={{ color: 'var(--ink-primary)' }} title={companyName}>
          {firstIpoWord(companyName)}
          {hasShareholderQuota && <ShareholderQuotaIcon className="ml-1.5" />}
          {/* Est. profit for 1 lot if it gets allotted (see
              estimateLotProfit) — inline right after the name rather than
              its own row, and no explanatory tooltip; the full breakdown
              this used to show on hover was more than this card needed. */}
          {allottedCount > 0 && expectedProfit ? (
            <span className="ml-1 text-xs font-normal" style={{ color: 'var(--ink-muted)' }}>
              (Overall {inr(expectedProfit.overall)} · Mine {inr(expectedProfit.mine)})
            </span>
          ) : (
            lotEstimate && (
              <span className="ml-1 text-xs font-normal" style={{ color: 'var(--ink-muted)' }}>
                (₹{Math.round(lotEstimate.yourShare).toLocaleString('en-IN')})
              </span>
            )
          )}
        </h3>
        {shareholderIssueSize && <span className="badge badge-info shrink-0 text-xs">Shareholder quota</span>}
        {allottedCount > 0 && (
          <Link
            to={`/allotment?ipo=${ipoId}`}
            onClick={(e) => e.stopPropagation()}
            title={`${allottedCount} account(s) marked allotted — open the allotment board`}
            className="badge badge-good inline-flex shrink-0 items-center gap-1 text-xs no-underline"
          >
            <CheckCircleIcon size={12} />
            {allottedCount} allotted
          </Link>
        )}
      </div>

      {/* GMP + subscription rate on one line instead of two stacked ones —
          both are short, and stacking them was one more row of height this
          card didn't need. */}
      {(gmpNotes || subscriptionRate) && (
        <div className="flex flex-wrap items-center gap-2">
          {gmpNotes && (
            <p
              className="font-mono-ipo inline-block truncate rounded-full px-2.5 py-0.5 text-xs"
              style={{ background: 'var(--hover-surface)', color: 'var(--ink-secondary)' }}
            >
              {gmpNotes}
            </p>
          )}
          {gmpOld && <span className="badge badge-warning shrink-0">GMP {gmpOld}</span>}
          {subscriptionRate && (
            <p className="font-mono-ipo truncate text-xs font-medium" style={{ color: 'var(--accent)' }}>
              Retail subscription: {subscriptionRate}
            </p>
          )}
        </div>
      )}

      {parentCompanyName && (
        <p className="font-mono-ipo truncate text-xs" style={{ color: 'var(--ink-muted)' }}>
          Parent: {parentCompanyName}
          {parentPrice?.price != null && ` · ₹${parentPrice.price}`}
          {parentPrice?.stale && ' (stale)'}
        </p>
      )}

      <IpoTimeline
        milestones={[
          { date: openDate, label: 'Open' },
          { date: closeDate, label: 'Close' },
          { date: allotmentDate, label: 'Allotment', estimated: true },
          { date: listingDate, label: 'Listing', estimated: true },
        ]}
      />

      {/* Phone: a strict 2x2 quadrant grid — pie chart / funder legend on
          row 1, progress tracker / accounts-left list on row 2 — instead of
          the desktop row, which has no room on a phone width for 3-4
          pieces side by side. The accounts-left list (quadrant 4) is always
          shown here, not gated behind a tap-to-expand — so the gauge's own
          expand toggle is disabled on phone (expanded/onToggleExpanded left
          undefined) since there's nothing left for it to reveal. Desktop/
          tablet (sm:+, hidden on phone): unchanged single row with the
          accounts list opening as a narrow sidebar next to the ring. */}
      <div className="grid grid-cols-2 gap-x-4 gap-y-4 border-t pt-4 sm:hidden" style={{ borderColor: 'var(--border)' }}>
        <div className="flex min-w-0 items-center justify-center">
          {attribution && <AttributionChart attribution={attribution} hideHeader hideLegend compact />}
        </div>
        <div className="flex min-w-0 items-center">
          {attribution && <AttributionLegend attribution={attribution} firstNameOnly />}
        </div>
        <div className="flex min-w-0 items-center">
          <IpoProgressGauge applied={applied} total={totalActive} retailIssueSize={retailIssueSize} />
        </div>
        <div className="min-w-0">
          {canExpand ? (
            <>
              <p className="mb-1 text-xs font-medium" style={{ color: 'var(--ink-muted)' }}>
                Accounts yet to apply ({leftEntries.length})
              </p>
              <ul className="max-h-32 overflow-y-auto">
                {leftEntries.map(({ name, quota }) => (
                  <li
                    key={name + (quota ? '#q' : '')}
                    className="truncate border-b py-1 text-xs last:border-b-0"
                    style={{ borderColor: 'var(--border)', color: 'var(--ink-secondary)' }}
                  >
                    {name}
                    {quota && <ShareholderQuotaIcon className="ml-1.5" />}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
              All accounts have applied
            </p>
          )}
        </div>
      </div>

      <div className="hidden items-center justify-center gap-5 border-t pt-4 sm:flex sm:flex-wrap" style={{ borderColor: 'var(--border)' }}>
        {attribution && <AttributionChart attribution={attribution} hideHeader />}
        <IpoProgressGauge
          applied={applied}
          total={totalActive}
          expanded={canExpand ? expanded : undefined}
          onToggleExpanded={canExpand ? onToggleExpanded : undefined}
          retailIssueSize={retailIssueSize}
        />

        {/* max-width only, not conditional mounting — animates open/closed
            instead of snapping, same technique the old side panel used.
            Each card manages this independently (expanded is per-ipoId from
            the caller's Set, not one shared boolean), so several cards can
            be open across the grid at once.
            Height is a CONSTANT 168px always, collapsed or not — not
            toggled to 0. A toggled height was exactly what made expanding
            this panel grow the whole card (168px was taller than the
            chart/gauge next to it); reserving that height permanently means
            the card's total height never changes on click. */}
        {canExpand && (
          <div
            className="overflow-hidden"
            style={{
              maxWidth: expanded ? 210 : 0,
              height: 168,
              opacity: expanded ? 1 : 0,
              transition: 'max-width 0.35s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.25s ease',
            }}
          >
            {/* h-full + flex-col so the heading stays fixed and the list
                itself is the thing that scrolls (min-h-0 + flex-1 + its own
                overflow-y-auto) — the OUTER wrapper's height stays the same
                constant 168px either way (that's what keeps the card's own
                size from changing), but now every name is actually reachable
                by scrolling instead of the list capping at 5 + "N more". */}
            <div
              className="flex h-full w-[210px] flex-col border-l pl-3"
              style={{ borderColor: 'var(--border)' }}
              onClick={(e) => e.stopPropagation()}
            >
            <p className="mb-1 shrink-0 text-xs font-medium" style={{ color: 'var(--ink-muted)' }}>
              Accounts yet to apply ({leftEntries.length})
            </p>
            <ul className="min-h-0 flex-1 overflow-y-auto">
              {leftEntries.map(({ name, quota }) => (
                <li
                  key={name + (quota ? '#q' : '')}
                  className="truncate border-b py-1.5 text-xs last:border-b-0"
                  style={{ borderColor: 'var(--border)', color: 'var(--ink-secondary)' }}
                >
                  {name}
                  {quota && <ShareholderQuotaIcon className="ml-1.5" />}
                </li>
              ))}
            </ul>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
