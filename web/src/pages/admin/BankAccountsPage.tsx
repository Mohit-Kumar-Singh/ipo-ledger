import { friendlyError } from '../../lib/friendlyError'
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { LawIcon, LinkIcon, PlusIcon } from '@primer/octicons-react'
import { supabase } from '../../lib/supabase'
import { useBankAccounts, useDematAccounts, queryKeys } from '../../lib/queries'
import { useAuth } from '../../contexts/AuthContext'
import { showToast } from '../../lib/toast'
import { confirmDialog } from '../../lib/confirmDialog'
import { normalizeIndianPhoneDigits } from '../../lib/phone'
import type { BankAccount, Profile } from '../../types/database'
import { InlineSpinner } from '../../components/PageSpinner'

interface EditingBank {
  id: string
  holderName: string
  upi: string
  bankName: string
  phoneDigits: string
  isDefault: boolean
}

export function BankAccountsPage() {
  const { session, profile } = useAuth()
  const isAdmin = profile?.role === 'admin'
  const queryClient = useQueryClient()
  // Shared cache (lib/queries.ts) — bank_accounts is also read in full by
  // ApplicationsPage; demat_accounts (used here just for the name->phone
  // suggestion map below) is read in full by Accounts/Applications/
  // SharedAccounts/Dashboard too. Both used to be independent fetches per
  // page; now every page reads the same cache entry.
  const banksQuery = useBankAccounts()
  const banks = useMemo(
    () =>
      [...(banksQuery.data ?? [])].sort(
        (a, b) => Number(b.is_default) - Number(a.is_default) || (a.account_holder_name ?? '').localeCompare(b.account_holder_name ?? ''),
      ),
    [banksQuery.data],
  )
  const dematAccountsQuery = useDematAccounts()
  const dematPhoneByName = useMemo(() => {
    const map: Record<string, string> = {}
    for (const d of dematAccountsQuery.data ?? []) map[d.holder_name] = d.phone_e164 ?? ''
    return map
  }, [dematAccountsQuery.data])
  const [linkableMembers, setLinkableMembers] = useState<Profile[]>([])
  const loading = banksQuery.isPending
  const [showForm, setShowForm] = useState(false)
  const [editing, setEditing] = useState<EditingBank | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [linking, setLinking] = useState<string | null>(null)
  // Which funder card currently has its "add UPI" form open.
  const [addingFor, setAddingFor] = useState<string | null>(null)

  // One card per funder: accounts linked to the same portal member are one
  // funder; unlinked ones are grouped by holder name.
  const groups = useMemo(() => {
    const map = new Map<string, { key: string; name: string; linkedUserId: string | null; phoneDigits: string; items: BankAccount[] }>()
    for (const b of banks) {
      const key = b.linked_user_id ? `u:${b.linked_user_id}` : `n:${(b.account_holder_name ?? '').trim().toLowerCase()}`
      let g = map.get(key)
      if (!g) {
        g = {
          key,
          name:
            (b.linked_user_id ? linkableMembers.find((m) => m.id === b.linked_user_id)?.full_name : null) ??
            b.account_holder_name ??
            'Unnamed',
          linkedUserId: b.linked_user_id,
          phoneDigits: b.phone_e164?.replace(/^\+91/, '') ?? '',
          items: [],
        }
        map.set(key, g)
      }
      if (!g.phoneDigits && b.phone_e164) g.phoneDigits = b.phone_e164.replace(/^\+91/, '')
      g.items.push(b)
    }
    return [...map.values()]
  }, [banks, linkableMembers])

  // Was part of the same Promise.all as the bank_accounts fetch — now just
  // invalidates the shared cache so this page (and Applications, which reads
  // the same bank_accounts cache) picks up the change.
  async function load() {
    await queryClient.invalidateQueries({ queryKey: queryKeys.bankAccounts })
  }

  async function linkMember(bankAccountId: string, userId: string) {
    setLinking(bankAccountId)
    const { error } = await supabase.from('bank_accounts').update({ linked_user_id: userId }).eq('id', bankAccountId)
    setLinking(null)
    if (error) {
      showToast(friendlyError(error), 'critical')
      return
    }
    load()
  }

  async function unlinkMember(bankAccountId: string) {
    setLinking(bankAccountId)
    const { error } = await supabase.from('bank_accounts').update({ linked_user_id: null }).eq('id', bankAccountId)
    setLinking(null)
    if (error) {
      showToast(friendlyError(error), 'critical')
      return
    }
    load()
  }

  // Members list is page-local — nothing else reads it, and none of this
  // page's mutations (bank account link/unlink/save/delete) can change who
  // holds the 'member' role, so it only ever needs the one initial fetch.
  useEffect(() => {
    supabase
      .from('profiles')
      .select('*')
      .eq('role', 'member')
      .then(({ data }) => setLinkableMembers((data ?? []) as Profile[]))
  }, [])

  function startEdit(b: BankAccount) {
    setShowForm(false)
    setEditing({
      id: b.id,
      holderName: b.account_holder_name ?? '',
      upi: b.upi_id ?? '',
      bankName: b.bank_name ?? '',
      phoneDigits: b.phone_e164?.replace(/^\+91/, '') ?? '',
      isDefault: b.is_default,
    })
  }

  // How many applications still point at each of these accounts (as the
  // funding account OR the manual funder override) — the database refuses to
  // delete any account that's referenced (applications_bank_account_id_fkey /
  // funder_override_id), so checking first lets the page explain why instead
  // of surfacing the raw Postgres foreign-key error.
  async function applicationCounts(ids: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>()
    if (ids.length === 0) return counts
    const list = ids.join(',')
    const { data } = await supabase
      .from('applications')
      .select('bank_account_id, funder_override_id')
      .or(`bank_account_id.in.(${list}),funder_override_id.in.(${list})`)
    for (const row of data ?? []) {
      for (const id of new Set([row.bank_account_id, row.funder_override_id])) {
        if (id && ids.includes(id)) counts.set(id, (counts.get(id) ?? 0) + 1)
      }
    }
    return counts
  }

  // Two accounts saved with the same UPI ID are almost always an accidental
  // duplicate — only one of them usually has the applications attached, and
  // it's the OTHER (unused) one that should be deleted.
  function sameUpiSiblings(b: BankAccount): BankAccount[] {
    const key = b.upi_id?.trim().toLowerCase()
    if (!key) return []
    return banks.filter((o) => o.id !== b.id && o.upi_id?.trim().toLowerCase() === key)
  }

  async function deleteBank(id: string) {
    const bank = banks.find((b) => b.id === id)
    const siblings = bank ? sameUpiSiblings(bank) : []
    const counts = await applicationCounts([id, ...siblings.map((s) => s.id)])
    const inUse = counts.get(id) ?? 0
    if (inUse > 0) {
      const unusedDuplicates = siblings.filter((s) => !counts.get(s.id))
      showToast(
        `Can't remove ${bank?.account_holder_name ?? 'this account'} — ${inUse} application${inUse === 1 ? '' : 's'} still use it.` +
          (unusedDuplicates.length > 0
            ? ` It has a duplicate with the same UPI and no applications (${unusedDuplicates
                .map((d) => d.account_holder_name ?? 'unnamed')
                .join(', ')}) — delete that one instead.`
            : ' Re-point those applications to another account first.'),
        'critical',
      )
      return
    }
    if (!(await confirmDialog('Remove this bank/UPI account?', { tone: 'critical', confirmLabel: 'Remove' }))) return
    const { error } = await supabase.from('bank_accounts').delete().eq('id', id)
    if (error) {
      showToast(
        error.code === '23503' ? "Can't remove this account — applications or requests still reference it." : friendlyError(error),
        'critical',
      )
      return
    }
    load()
  }

  function toggleSelected(id: string) {
    setSelected((s) => {
      const next = new Set(s)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleSelectAll() {
    setSelected((s) => (s.size === banks.length ? new Set() : new Set(banks.map((b) => b.id))))
  }

  async function bulkDelete() {
    if (selected.size === 0) return
    const ids = Array.from(selected)
    const counts = await applicationCounts(ids)
    const blocked = banks.filter((b) => selected.has(b.id) && (counts.get(b.id) ?? 0) > 0)
    if (blocked.length > 0) {
      showToast(
        `Can't remove ${blocked
          .map((b) => `${b.account_holder_name ?? 'unnamed'} (${counts.get(b.id)} application${counts.get(b.id) === 1 ? '' : 's'})`)
          .join(', ')} — still in use. Deselect ${blocked.length === 1 ? 'it' : 'them'} and try again; nothing was removed.`,
        'critical',
      )
      return
    }
    if (!(await confirmDialog(`Remove ${selected.size} bank/UPI account(s)?`, { tone: 'critical', confirmLabel: 'Remove' }))) return
    const { error } = await supabase.from('bank_accounts').delete().in('id', ids)
    if (error) {
      showToast(
        error.code === '23503' ? "Can't remove one or more of these — applications or requests still reference them." : friendlyError(error),
        'critical',
      )
      return
    }
    setSelected(new Set())
    load()
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="page-title" style={{ color: 'var(--ink-primary)' }}>
            Bank / UPI accounts
          </h1>
          <p className="text-sm" style={{ color: 'var(--ink-muted)' }}>
            {groups.length} funder{groups.length === 1 ? '' : 's'} · {banks.length} UPI / bank account{banks.length === 1 ? '' : 's'}
          </p>
        </div>
        {/* Select-all/bulk-delete lives here now, next to the Add button,
            instead of its own separate row below — one place to look for
            every page-level action instead of two. */}
        <div className="flex flex-wrap items-center gap-3">
          {banks.length > 0 && (
            <>
              <label className="flex items-center gap-2 text-sm" style={{ color: 'var(--ink-secondary)' }}>
                <input
                  type="checkbox"
                  checked={selected.size > 0 && selected.size === banks.length}
                  ref={(el) => {
                    if (el) el.indeterminate = selected.size > 0 && selected.size < banks.length
                  }}
                  onChange={toggleSelectAll}
                />
                Select all
              </label>
              {selected.size > 0 && (
                <button
                  onClick={bulkDelete}
                  className="text-sm font-medium hover:underline"
                  style={{ color: 'var(--critical)' }}
                >
                  Delete {selected.size} selected
                </button>
              )}
            </>
          )}
          <button
            onClick={() => {
              setEditing(null)
              setAddingFor(null)
              setShowForm((s) => !s)
            }}
            className="icon-btn"
            aria-label={showForm ? 'Cancel adding a funder' : 'Add a new funder'}
            title={showForm ? 'Cancel' : 'Add new funder'}
            style={showForm ? { transform: 'rotate(45deg)' } : undefined}
          >
            <PlusIcon size={18} />
          </button>
        </div>
      </div>

      {showForm && session && (
        <BankForm
          userId={session.user.id}
          isAdmin={isAdmin}
          dematPhoneByName={dematPhoneByName}
          linkableMembers={linkableMembers}
          onCancel={() => setShowForm(false)}
          onDone={() => {
            setShowForm(false)
            load()
          }}
        />
      )}

      {editing && session && (
        <BankForm
          userId={session.user.id}
          isAdmin={isAdmin}
          dematPhoneByName={dematPhoneByName}
          linkableMembers={linkableMembers}
          existing={editing}
          onCancel={() => setEditing(null)}
          onDone={() => {
            setEditing(null)
            load()
          }}
        />
      )}

      {loading ? (
        <InlineSpinner />
      ) : banks.length === 0 ? (
        <p className="card p-8 text-center text-sm" style={{ color: 'var(--ink-muted)' }}>
          No bank/UPI accounts yet.
        </p>
      ) : (
        <>
          <div className="space-y-4">
            {groups.map((g) => (
              <div key={g.key} className="card stagger-item overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 p-4">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="icon-badge icon-badge-good shrink-0" style={{ width: '2.25rem', height: '2.25rem' }}>
                      <LawIcon size={16} />
                    </div>
                    <div className="min-w-0">
                      <p className="truncate font-semibold" style={{ color: 'var(--ink-primary)' }}>
                        {g.name}
                      </p>
                      <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
                        {g.items.length} UPI ID{g.items.length === 1 ? '' : 's'}
                        {g.phoneDigits ? ` · +91 ${g.phoneDigits}` : ''}
                      </p>
                    </div>
                  </div>
                  <button
                    onClick={() => {
                      setShowForm(false)
                      setEditing(null)
                      setAddingFor(addingFor === g.key ? null : g.key)
                    }}
                    className="link-accent text-xs font-medium"
                  >
                    {addingFor === g.key ? 'Cancel' : '+ Add UPI ID'}
                  </button>
                </div>
                {addingFor === g.key && session && (
                  <div className="px-4 pb-4">
                    <BankForm
                      userId={session.user.id}
                      isAdmin={isAdmin}
                      dematPhoneByName={dematPhoneByName}
                      linkableMembers={linkableMembers}
                      prefill={{ holderName: g.items[0]?.account_holder_name ?? g.name, phoneDigits: g.phoneDigits, linkedUserId: g.linkedUserId ?? '' }}
                      onCancel={() => setAddingFor(null)}
                      onDone={() => {
                        setAddingFor(null)
                        load()
                      }}
                    />
                  </div>
                )}
                <div className="divide-y" style={{ borderColor: 'var(--border)', borderTop: '1px solid var(--border)' }}>
                  {g.items.map((b) => (
            <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 p-4">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                <input
                  type="checkbox"
                  checked={selected.has(b.id)}
                  onChange={() => toggleSelected(b.id)}
                  aria-label={`Select ${b.account_holder_name}`}
                />
                {b.upi_id ? (
                  <span className="break-all font-medium" style={{ color: 'var(--ink-primary)' }}>
                    {b.upi_id}
                  </span>
                ) : (
                  <span style={{ color: 'var(--ink-muted)' }}>No UPI ID</span>
                )}
                {b.account_holder_name && b.account_holder_name !== g.name && (
                  <span style={{ color: 'var(--ink-muted)' }}>{b.account_holder_name}</span>
                )}
                {b.bank_name && <span style={{ color: 'var(--ink-muted)' }}>{b.bank_name}</span>}
                {b.is_default && <span className="badge badge-info">default</span>}
                {sameUpiSiblings(b).length > 0 && (
                  <span
                    className="badge badge-warning"
                    title="Another account has this same UPI ID — likely a duplicate. Delete the one with no applications."
                  >
                    duplicate UPI
                  </span>
                )}
                {isAdmin && b.linked_user_id && (
                  <span className="flex items-center gap-1 text-xs" style={{ color: 'var(--good)' }}>
                    <LinkIcon size={12} />
                    {linkableMembers.find((m) => m.id === b.linked_user_id)?.full_name ?? 'linked'}
                    <button
                      onClick={() => unlinkMember(b.id)}
                      disabled={linking === b.id}
                      className="link-accent font-medium disabled:opacity-50"
                      style={{ color: 'var(--critical)' }}
                    >
                      {linking === b.id ? 'Unlinking…' : 'Unlink'}
                    </button>
                  </span>
                )}
                {isAdmin && !b.linked_user_id && linkableMembers.length > 0 && (
                  <select
                    value=""
                    disabled={linking === b.id}
                    onChange={(e) => e.target.value && linkMember(b.id, e.target.value)}
                    className="input h-7 w-auto text-xs"
                    aria-label={`Link ${b.account_holder_name} to a funder`}
                  >
                    <option value="">{linking === b.id ? 'Linking…' : 'Link to funder…'}</option>
                    {linkableMembers.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.full_name}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-3">
                {isAdmin || b.linked_user_id === session?.user.id ? (
                  <>
                    <button onClick={() => startEdit(b)} className="link-accent text-xs font-medium">
                      Edit
                    </button>
                    <button
                      onClick={() => deleteBank(b.id)}
                      className="text-xs font-medium hover:underline"
                      style={{ color: 'var(--critical)' }}
                    >
                      Delete
                    </button>
                  </>
                ) : (
                  // Not one this member created themselves — reachable only via
                  // their own linked demat account, i.e. admin added it on their
                  // behalf. They get narrow edit rights (UPI ID only), not the
                  // full form, and no delete.
                  <UpiOnlyEdit bank={b} onSaved={load} />
                )}
              </div>
            </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

function BankForm({
  userId,
  isAdmin,
  existing,
  prefill,
  dematPhoneByName,
  linkableMembers,
  onCancel,
  onDone,
}: {
  userId: string
  isAdmin: boolean
  existing?: EditingBank
  // Adding another UPI ID under a funder that already exists.
  prefill?: { holderName: string; phoneDigits: string; linkedUserId: string }
  dematPhoneByName: Record<string, string>
  linkableMembers: Profile[]
  onCancel: () => void
  onDone: () => void
}) {
  const [holderName, setHolderName] = useState(existing?.holderName ?? prefill?.holderName ?? '')
  const [upi, setUpi] = useState(existing?.upi ?? '')
  const [bankName, setBankName] = useState(existing?.bankName ?? '')
  const [phoneDigits, setPhoneDigits] = useState(existing?.phoneDigits ?? prefill?.phoneDigits ?? '')
  const [isDefault, setIsDefault] = useState(existing?.isDefault ?? false)
  // New account only — an already-existing one has its own Link/Unlink
  // control in the list, no reason to duplicate that here. Lets an admin
  // adding a new UPI ID for someone already on the portal tie it to their
  // login in the same step, instead of a mandatory separate "Link to
  // member" click right after saving.
  const [linkedUserId, setLinkedUserId] = useState(prefill?.linkedUserId ?? '')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  // Picking a name that already has a demat account fills in their phone
  // too, since it's almost always the same number — never overwrites a
  // phone the admin already typed in themselves.
  function handleHolderNameChange(name: string) {
    setHolderName(name)
    const knownPhone = dematPhoneByName[name]
    if (knownPhone && !phoneDigits) {
      setPhoneDigits(knownPhone.replace(/^\+91/, ''))
    }
  }

  const phoneValid = /^[0-9]{10}$/.test(phoneDigits)
  // Same shared cache the page itself reads — no extra request.
  const allBanks = useBankAccounts().data ?? []

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)

    if (!phoneValid) {
      setError('Phone number is required and must be exactly 10 digits.')
      return
    }

    // A second account with the same UPI ID is almost always an accidental
    // duplicate (the real case: one funder saved twice, applications on only
    // one of them, then the unused copy couldn't be told apart) — confirm
    // instead of silently creating it. Still allowed: one UPI can
    // legitimately be shared, e.g. saved under two holder names.
    const upiKey = upi.trim().toLowerCase()
    const duplicate = upiKey
      ? allBanks.find((b) => b.id !== existing?.id && b.upi_id?.trim().toLowerCase() === upiKey)
      : undefined
    if (
      duplicate &&
      !(await confirmDialog(
        `${duplicate.account_holder_name ?? 'Another account'} already uses the UPI ID ${upi.trim()}. Save this as a second account anyway?`,
        { tone: 'critical', confirmLabel: 'Save anyway' },
      ))
    ) {
      return
    }

    setSubmitting(true)

    const payload = {
      account_holder_name: holderName.trim(),
      upi_id: upi.trim() || null,
      bank_name: bankName.trim() || null,
      phone_e164: phoneDigits ? `+91${phoneDigits}` : null,
      is_default: isDefault,
    }

    // linked_user_id is only set on creation. For a member adding their own
    // bank/UPI account, that's themselves (self-service ownership for RLS
    // purposes). When admin adds one on someone else's behalf, it's left
    // unlinked UNLESS the admin explicitly picked who this new account
    // belongs to via linkedUserId — that's not a claim of ownership by the
    // admin, it's recording whose it actually is, same as the separate
    // "Link to funder" action elsewhere on this page just done inline.
    const { error } = existing
      ? await supabase.from('bank_accounts').update(payload).eq('id', existing.id)
      : await supabase
          .from('bank_accounts')
          .insert({ ...payload, linked_user_id: isAdmin ? linkedUserId || null : userId })

    setSubmitting(false)
    if (error) {
      setError(friendlyError(error))
      return
    }
    onDone()
  }

  return (
    <form onSubmit={handleSubmit} className="card grid grid-cols-1 gap-4 p-5 sm:grid-cols-2">
      <Field label="Account holder name" hint="pick an existing demat holder, or type a new name">
        <input
          required
          list="demat-holder-names"
          value={holderName}
          onChange={(e) => handleHolderNameChange(e.target.value)}
          className="input"
        />
        <datalist id="demat-holder-names">
          {Object.keys(dematPhoneByName).map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
      </Field>
      {isAdmin && !existing && linkableMembers.length > 0 && (
        <Field label="Link to funder" hint="if this UPI belongs to someone already on the portal">
          <select value={linkedUserId} onChange={(e) => setLinkedUserId(e.target.value)} className="input">
            <option value="">Not linked</option>
            {linkableMembers.map((m) => (
              <option key={m.id} value={m.id}>
                {m.full_name}
              </option>
            ))}
          </select>
        </Field>
      )}
      <Field label="UPI ID" hint="optional">
        <input value={upi} onChange={(e) => setUpi(e.target.value)} placeholder="name@bank" className="input" />
      </Field>
      <Field label="Bank" hint="optional">
        <input value={bankName} onChange={(e) => setBankName(e.target.value)} className="input" />
      </Field>
      <Field label="Phone number" hint="sends the applied message to this holder too">
        <div className="flex items-center gap-2">
          <span
            className="rounded-md border px-3 py-2 text-sm"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--ink-muted)' }}
          >
            +91
          </span>
          <input
            required
            inputMode="numeric"
            value={phoneDigits}
            onChange={(e) => setPhoneDigits(normalizeIndianPhoneDigits(e.target.value))}
            className="input"
            placeholder="9876543210"
          />
        </div>
        {!phoneValid && phoneDigits.length > 0 && (
          <p className="mt-1 text-xs" style={{ color: 'var(--critical)' }}>
            Must be exactly 10 digits.
          </p>
        )}
      </Field>
      <label className="col-span-1 flex items-center gap-2 text-sm sm:col-span-2" style={{ color: 'var(--ink-secondary)' }}>
        <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />
        Use as default
      </label>

      {error && <p className="badge badge-critical col-span-1 w-fit sm:col-span-2">{error}</p>}

      <div className="col-span-1 flex gap-2 sm:col-span-2">
        <button type="submit" disabled={submitting} className="btn-primary flex-1 py-2.5">
          {submitting ? 'Saving…' : existing ? 'Save changes' : 'Save bank/UPI account'}
        </button>
        <button type="button" onClick={onCancel} className="btn-secondary">
          Cancel
        </button>
      </div>
    </form>
  )
}

function UpiOnlyEdit({ bank, onSaved }: { bank: BankAccount; onSaved: () => void }) {
  const [editing, setEditing] = useState(false)
  const [upi, setUpi] = useState(bank.upi_id ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function save() {
    setSaving(true)
    setError(null)
    const { error } = await supabase.rpc('update_own_bank_upi', {
      p_bank_account_id: bank.id,
      p_upi_id: upi.trim() || null,
    })
    setSaving(false)
    if (error) {
      setError(friendlyError(error))
      return
    }
    setEditing(false)
    onSaved()
  }

  if (!editing) {
    return (
      <button onClick={() => setEditing(true)} className="link-accent text-xs font-medium">
        Edit UPI
      </button>
    )
  }

  return (
    <div className="flex items-center gap-2">
      <input
        value={upi}
        onChange={(e) => setUpi(e.target.value)}
        placeholder="name@bank"
        className="input h-8 w-36 text-xs"
      />
      <button onClick={save} disabled={saving} className="link-accent text-xs font-medium disabled:opacity-50">
        {saving ? 'Saving…' : 'Save'}
      </button>
      <button onClick={() => setEditing(false)} className="text-xs font-medium" style={{ color: 'var(--ink-muted)' }}>
        Cancel
      </button>
      {error && (
        <span className="text-xs" style={{ color: 'var(--critical)' }}>
          {error}
        </span>
      )}
    </div>
  )
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block text-sm font-medium" style={{ color: 'var(--ink-secondary)' }}>
      <span className="flex items-baseline justify-between gap-2">
        {label}
        {hint && (
          <span className="text-xs font-normal" style={{ color: 'var(--ink-muted)' }}>
            {hint}
          </span>
        )}
      </span>
      <div className="mt-1">{children}</div>
    </label>
  )
}
