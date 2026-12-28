export type UserRole = 'admin' | 'member'
export type ApplicationCategory = 'RETAIL' | 'SHNI' | 'BHNI' | 'SHAREHOLDER' | 'EMPLOYEE'
// PARTIALLY_SOLD (migration 0095/0096): some — not all — of an allotment's
// shares have been sold via application_sells tranches; the rest are still
// held in the demat account. Sits between ALLOTTED and SOLD. While a row is
// PARTIALLY_SOLD, applications.sell_price stays null (the tranche table is
// the source of truth); it's set to the weighted-average price only once the
// last share is sold and the row flips to SOLD.
export type ApplicationStatus = 'APPLIED' | 'ALLOTTED' | 'NOT_ALLOTTED' | 'PARTIALLY_SOLD' | 'SOLD'
export type Registrar =
  | 'MUFG_INTIME'
  | 'KFINTECH'
  | 'BIGSHARE'
  | 'CAMEO'
  | 'SKYLINE'
  | 'MAASHITLA'
  | 'OTHER'
export type NotificationType = 'APPLIED' | 'ALLOTTED' | 'SELL_REMINDER' | 'CUSTOM' | 'GMP_ALERT' | 'ROLLUP'
export type NotificationStatus = 'QUEUED' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED' | 'SIMULATED'

export interface Profile {
  id: string
  full_name: string
  phone_e164: string | null
  role: UserRole
  created_at: string
  has_seen_tour: boolean
  self_pan_hash: string | null
  self_pan_masked: string | null
}

export interface DematAccount {
  id: string
  holder_name: string
  phone_e164: string
  pan_masked: string
  pan_hash: string
  broker: string | null
  // Constrained trading platform (migration 0074) — drives which how-to-sell
  // PDF a listing-day reminder attaches. Replaces free-text application_name
  // as the "which app" field; null = not recorded.
  platform: import('../lib/platforms').DematPlatform | null
  dp_client_id: string | null
  linked_user_id: string | null
  notes: string | null
  profit_share_percent: number
  is_active: boolean
  created_at: string
  // Shared-account manager (Person X/Y) this account is assigned to, if any
  // — see migration 0079.
  account_manager_id: string | null
  // Broker-app login details — plaintext by design (no reveal step, unlike
  // PAN), all optional. Visible only to the account's own linked owner and
  // admin (same RLS grant as the rest of the row).
  application_name: string | null
  login_email: string | null
  login_password: string | null
  app_password: string | null
  t_pin: string | null
  // Free text — where/when this account has already been logged in, so a
  // fresh login/OTP isn't accidentally re-triggered. Same plaintext, no
  // reveal-step treatment as the other credential fields.
  logged_in_notes: string | null
}

export interface BankAccount {
  id: string
  demat_id: string | null
  linked_user_id: string | null
  account_holder_name: string | null
  bank_name: string | null
  last4: string | null
  upi_id: string | null
  phone_e164: string | null
  is_default: boolean
}

export interface Ipo {
  id: string
  company_name: string
  symbol: string | null
  exchange: string | null
  price_low: number | null
  price_high: number | null
  lot_size: number
  open_date: string
  close_date: string
  allotment_date: string | null
  listing_date: string | null
  registrar: Registrar
  registrar_url: string | null
  gmp_notes: string | null
  // Set by a DB trigger whenever gmp_notes changes (migration 0117).
  gmp_updated_at?: string | null
  issue_size: string | null
  retail_issue_size: string | null
  shareholder_issue_size: string | null
  retail_subscription_rate: string | null
  // Manual/admin-entered, same reasoning as shareholder_issue_size — ipoji
  // never records which listed company a shareholder quota refers to.
  parent_company_name: string | null
  parent_company_symbol: string | null
  created_at: string
  is_archived: boolean
  // Set when an admin unarchives by hand (0115): automatic archiving leaves
  // the IPO alone until an admin archives it again.
  keep_unarchived: boolean
  // null = unknown (neither "Allotment Out" nor "Allotment Awaited" seen on
  // ipoji, or never imported from there) — see deriveStatus in IposPage.tsx.
  allotment_out: boolean | null
  // Reusable parent company (parent_companies table, migration 0097) this
  // IPO's shareholder quota is via — independent of the free-text
  // parent_company_name/symbol above, which stay purely cosmetic. Null =
  // no shareholder-quota eligibility lookup configured for this IPO.
  parent_company_id: string | null
  // ipoji's own detail-page slug (migration 0099) — the stable identifier
  // ipo upserts match on before falling back to company_name, since it
  // survives ipoji renaming an IPO's display name mid-bidding (the "NSE" /
  // "National Stock Exchange of India" case). Null for manually-added IPOs
  // with no ipoji link, and for any row saved before this existed.
  ipoji_slug: string | null
}

// A listed parent/associate company whose existing shareholders get a
// quota in IPOs of its group companies — reusable across every such IPO,
// unlike ipos.parent_company_name/symbol which are re-typed per IPO. See
// migration 0097 and lib/parentCompanyPnl.ts.
export interface ParentCompany {
  id: string
  name: string
  symbol: string | null
  notes: string | null
  created_at: string
  // Upcoming/watched IPO names this company's shareholder quota could apply
  // to (migration 0098) — e.g. Coal India shareholders being separately
  // eligible for both an "MCL" and a "SECL" IPO. Plain labels, not linked
  // to real ipos rows (see ipos.parent_company_id for that, once one
  // actually exists).
  watched_ipo_names: string[]
}

export type HoldingStatus = 'HELD' | 'SOLD'

// One purchase lot of a parent company's shares, bought to qualify for its
// shareholder quota. See migration 0097 for the funder_id/loss_bearer_id
// reasoning.
export interface ParentCompanyHolding {
  id: string
  parent_company_id: string
  demat_id: string
  quantity: number
  buy_price: number
  funder_id: string | null
  loss_bearer_id: string | null
  status: HoldingStatus
  sell_price: number | null
  created_at: string
  // Optional (migration 0100) — when the purchase itself happened, distinct
  // from created_at (when this row was entered into the ledger, often well
  // after the fact for older holdings).
  bought_at: string | null
}

export interface Application {
  id: string
  ipo_id: string
  demat_id: string
  bank_account_id: string | null
  // Independent of bank_account_id — that's "which UPI literally paid
  // ipoji" (stays tied to mandate approval, never touched by this field).
  // This is "who gets funding credit," settable only by hand, for the case
  // where the real funder handed money over off-app and someone else's own
  // UPI placed the actual bid. Every funder-credit consumer prefers this
  // over bank_account_id when set; the ipoji sync never writes to it.
  funder_override_id: string | null
  category: ApplicationCategory
  lots: number
  bid_amount: number | null
  status: ApplicationStatus
  applied_at: string
  status_changed_at: string
  changed_by: string | null
  sell_price: number | null
  is_backdated: boolean
  imported_from_ipoji: boolean
  ipoji_app_number: string | null
  created_by: string | null
  mandate_status: MandateStatus
  mandate_marked_by: string | null
  mandate_marked_at: string | null
  mandate_marked_by_ipoji: boolean
  ipoji_status_text: string | null
}

export type MandateStatus = 'PENDING' | 'APPROVED' | 'CANCELLED'

// One logged money movement toward settling a SOLD application — see
// migration 0078 for the full reasoning behind the three kinds. Partial
// amounts are expected (a holder rarely pays the whole amountFromHolder in
// one go); "how much is still owed" is always amountFromHolder/amountToFunder
// (computeProfitSplit) minus the relevant kinds' sum, computed client-side,
// never stored — this table is only ever the log of what's actually moved.
export type SettlementPaymentKind = 'holder_to_admin' | 'admin_to_funder' | 'holder_to_funder'

export interface SettlementPayment {
  id: string
  application_id: string
  kind: SettlementPaymentKind
  amount: number
  note: string | null
  created_by: string | null
  created_at: string
  // Client-generated, one per log-payment attempt — unique-constrained
  // (migration 0084) so a retry after a timeout/error can't create a
  // second row for the same real payment. Null for any row logged before
  // this existed.
  idempotency_key: string | null
}

// A money movement not tied to any specific application — migration 0104.
// Nets into the Payouts page's per-person totals the same way a
// settlement_payment does (see lib/settlement.ts's netSettlementByParty):
// 'from_person' the same direction as holder_to_admin, 'to_person' the same
// as admin_to_funder. Admin-only via plain RLS (no RPC — there's no
// paid-flag or archive state to keep in sync), audited into
// financial_change_log by a trigger rather than per-call-site inserts.
export type ManualTransactionDirection = 'from_person' | 'to_person'
export type ManualTransactionSide = 'funder' | 'holder'

export interface ManualTransaction {
  id: string
  person_name: string
  direction: ManualTransactionDirection
  // Which Payouts side this nets against (migration 0113) — null lets the
  // app decide from where the person appears; set when correcting an
  // overpaid balance, where direction alone points at the wrong side.
  side: ManualTransactionSide | null
  amount: number
  note: string | null
  created_by: string | null
  created_at: string
}

// One partial-sell tranche against an application — migration 0096. Entered
// in shares (not lots). Triggers keep the parent application's status /
// sell_price in sync. Written only via the add/update/delete_application_sell
// RPCs (admin-only, audited into financial_change_log).
export interface ApplicationSell {
  id: string
  application_id: string
  shares: number
  price: number
  sold_on: string
  note: string | null
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface Notification {
  id: string
  application_id: string | null
  demat_id: string | null
  ipo_id: string | null
  type: NotificationType
  to_phone: string
  template_name: string
  variables: Record<string, unknown>
  wa_message_id: string | null
  status: NotificationStatus
  error_detail: string | null
  created_at: string
  updated_at: string
  is_archived: boolean
}

export interface AllotmentBoardRow {
  application_id: string
  ipo_id: string
  demat_id: string
  company_name: string
  listing_date: string | null
  holder_name: string
  pan_masked: string
  phone_e164: string
  // Genuinely nullable at runtime, not just in principle — demat_accounts
  // has no funder-visibility RLS policy (only linked_user_id = auth.uid()),
  // so for a funder-only viewer querying a row they didn't personally
  // link, v_allotment_board's join to demat_accounts is silently blocked
  // and this comes back null (unlike holder_name, which survives via a
  // separate RLS-bypassing resolver function). Confirmed live: an
  // unguarded `r.profit_share_percent` read let JS's null/100 = 0 coercion
  // silently skip the demat holder's cut in a funder's own payout math.
  profit_share_percent: number | null
  bank_name: string | null
  last4: string | null
  lots: number
  bid_amount: number | null
  status: ApplicationStatus
  sell_price: number | null
  lot_size: number
  split_profit_with_funder: boolean
  demat_cut_paid: boolean
  funder_share_paid: boolean
  upi_id: string | null
  bank_account_holder_name: string | null
  bank_account_phone: string | null
  mandate_status: MandateStatus
  ipo_is_archived: boolean
  // Funding credit for this application was manually reassigned to a
  // different bank/UPI account (funder_override_id, migration 0063) — i.e.
  // someone else transferred money in rather than the applicant's own UPI
  // paying. See migration 0067.
  is_funder_override: boolean
  // The IPO's own close_date — used to tell apart a PENDING mandate that
  // can still be approved (before 4:50pm IST that day) from one sitting
  // PENDING after the bidding cutoff, where approving no longer does
  // anything. See migration 0069.
  close_date: string
  // Who owns (is linked to) the demat account this row is about — used to
  // tell apart "this viewer owns this account" (can mark Allotted/Not
  // allotted; applications' own RLS write policy only allows the owner or
  // an admin) from "this viewer merely funded it" (read-only). See
  // migration 0071.
  demat_linked_user_id: string | null
  // Which portal user owns the FUNDING bank account (migration 0090).
  // Needed to tell "an application I funded" apart from "an application on
  // my own demat account that somebody else funded" — a demat owner can
  // select the latter (p_apps_member_write is `for ALL`), and attributing
  // its funder's balance to them would be a money-misattribution bug.
  bank_account_linked_user_id: string | null
  // When this row's status last changed — used to drop a NOT_ALLOTTED
  // application out of the Dashboard's IPO progress cards a day after the
  // result came in, rather than leaving it visible until the IPO's
  // listing date. See migration 0072.
  status_changed_at: string
  // The IPO's own GMP notes — shown alongside the account on the Sold
  // status & payouts cards. See migration 0073.
  gmp_notes: string | null
  // The demat holder's trading platform — drives which how-to-sell PDF a
  // listing-day sell reminder attaches. See migration 0074.
  platform: import('../lib/platforms').DematPlatform | null
  // Shared-account manager (Person X/Y) this account is assigned to, if any
  // — see migration 0079. When set, this account's profit-share cut and
  // applied/allotted messages route to this person instead of the literal
  // PAN holder.
  account_manager_id: string | null
  account_manager_name: string | null
  account_manager_phone: string | null
  account_manager_case_type: AccountManagerCaseType | null
  // Appended at the end of the view's select list, same convention as every
  // other addition here (0090) — RETAIL is the overwhelming default and
  // deliberately left unbadged wherever this is displayed; only a
  // non-RETAIL category (chiefly SHAREHOLDER, migration 0097) gets a tag.
  category: ApplicationCategory
  // Exchange application number (migration 0110) — null for applications
  // entered by hand without one.
  ipoji_app_number: string | null
  // The holder will sell these shares themselves (migration 0111) — toggled
  // by double-tapping the card on the Allotment board.
  self_sell: boolean
  // Free-text note for this one application, shown on its Allotment board
  // card next to the application number (migration 0112).
  card_note: string | null
}

// "Shared accounts" — a demat account sourced by someone else (Person X/Y),
// who gets a cut of the profit and receives the applied/allotted messages
// for it instead of the account's literal PAN holder. See migration 0079
// and CLAUDE.md-adjacent reasoning in that migration file.
export type AccountManagerCaseType = 'CASE_1' | 'CASE_2'

export interface AccountManager {
  id: string
  full_name: string
  phone_e164: string | null
  upi_id: string | null
  case_type: AccountManagerCaseType
  cut_percent: number
  // Sub-portion of cut_percent that's tax, bookkeeping display only.
  tax_percent: number | null
  linked_user_id: string | null
  notes: string | null
  is_active: boolean
  created_at: string
}

export interface RegistrarLink {
  registrar: Registrar
  check_url: string
}

export type LinkRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED'

export interface DematLinkRequest {
  id: string
  member_id: string
  demat_id: string
  status: LinkRequestStatus
  requested_at: string
  decided_by: string | null
  decided_at: string | null
}

export interface BankLinkRequest {
  id: string
  member_id: string
  bank_account_id: string
  status: LinkRequestStatus
  requested_at: string
  decided_by: string | null
  decided_at: string | null
}

export interface ApplicationAttributionRow {
  application_id: string
  ipo_id: string
  company_name: string
  open_date: string
  demat_id: string
  holder_name: string
  bank_account_id: string | null
  funder_user_id: string | null
  funder_name: string | null
  created_by: string | null
}

// Minimal Database type so supabase-js generics resolve without full codegen.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Database = any
