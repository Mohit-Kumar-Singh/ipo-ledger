import { describe, expect, it, vi } from 'vitest'

const result = vi.hoisted(() => ({ current: { data: [] as { id: string }[] | null, error: null as unknown } }))
const calls = vi.hoisted(() => ({ update: undefined as unknown, eq: [] as [string, string][] }))

vi.mock('./supabase', () => {
  const chain = {
    update: (patch: unknown) => ((calls.update = patch), chain),
    eq: (col: string, value: string) => (calls.eq.push([col, value]), chain),
    select: async () => result.current,
  }
  return { supabase: { from: () => chain } }
})

import { canMarkSold, defaultSplitWithFunder, saveSalePrice } from './markSold'

const row = { application_id: 'a1', holder_name: 'Asha', status: 'ALLOTTED' as const }

describe('canMarkSold', () => {
  it('allows the admin and the demat owner only', () => {
    expect(canMarkSold({ demat_linked_user_id: null }, true, 'u1')).toBe(true)
    expect(canMarkSold({ demat_linked_user_id: 'u1' }, false, 'u1')).toBe(true)
    expect(canMarkSold({ demat_linked_user_id: 'u2' }, false, 'u1')).toBe(false)
    expect(canMarkSold({ demat_linked_user_id: null }, false, undefined)).toBe(false)
  })
})

describe('defaultSplitWithFunder', () => {
  it('is on only for a funder other than the person accounting', () => {
    expect(defaultSplitWithFunder({ bank_account_holder_name: 'Ravi' }, 'Mohit Kumar Singh')).toBe(true)
    expect(defaultSplitWithFunder({ bank_account_holder_name: 'Mohit' }, 'Mohit Kumar Singh')).toBe(false)
    expect(defaultSplitWithFunder({ bank_account_holder_name: null }, 'Mohit')).toBe(false)
  })
})

describe('saveSalePrice', () => {
  it('rounds the price and only writes over the status that was on screen', async () => {
    calls.eq = []
    result.current = { data: [{ id: 'a1' }], error: null }
    expect(await saveSalePrice(row, 101.005 + 0.001, true)).toBeNull()
    expect(calls.update).toEqual({ sell_price: 101.01, status: 'SOLD', split_profit_with_funder: true })
    expect(calls.eq).toEqual([['id', 'a1'], ['status', 'ALLOTTED']])
  })

  it('explains a write that matched nothing', async () => {
    result.current = { data: [], error: null }
    expect(await saveSalePrice(row, 100, false)).toContain('changed in the meantime')
  })

  it('never passes a raw database error through', async () => {
    result.current = { data: null, error: { code: '42501', message: 'permission denied for table applications' } }
    expect(await saveSalePrice(row, 100, false)).toBe("You don't have permission to do that.")
  })
})
