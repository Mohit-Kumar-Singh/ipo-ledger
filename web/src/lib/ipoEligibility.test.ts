import { describe, expect, it } from 'vitest'
import { isImportEligible } from './ipoEligibility'

const base = { open_date: '2026-12-09', close_date: '2026-12-11', lot_size: 100, gmp: 'GMP: ₹3 (1%)' }

describe('isImportEligible', () => {
  it('leaves out a new IPO below the GMP floor', () => {
    expect(isImportEligible(base, false)).toBe(false)
  })
  it('still updates a saved IPO below the floor', () => {
    expect(isImportEligible(base, true)).toBe(true)
  })
  it('takes a new IPO with high or unknown GMP', () => {
    expect(isImportEligible({ ...base, gmp: 'GMP: ₹30 (23%)' }, false)).toBe(true)
    expect(isImportEligible({ ...base, gmp: null }, false)).toBe(true)
  })
  it('needs dates and lot size even for a saved IPO', () => {
    expect(isImportEligible({ ...base, lot_size: null }, true)).toBe(false)
  })
})
