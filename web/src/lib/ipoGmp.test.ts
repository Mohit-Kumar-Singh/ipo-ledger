import { describe, expect, it } from 'vitest'
import { oldGmpLabel } from './ipoGmp'

const now = new Date('2026-12-23T12:00:00Z')

describe('oldGmpLabel', () => {
  it('says nothing without a GMP', () => {
    expect(oldGmpLabel(null, null, now)).toBeNull()
  })

  it('calls a GMP saved before dates were tracked old', () => {
    expect(oldGmpLabel('GMP: ₹25 (25%)', null, now)).toBe('old')
  })

  it('leaves a GMP changed in the last two days unlabelled', () => {
    expect(oldGmpLabel('GMP: ₹25 (25%)', '2026-12-22T12:00:00Z', now)).toBeNull()
  })

  it('dates an older one, in Indian time', () => {
    expect(oldGmpLabel('GMP: ₹25 (25%)', '2026-12-16T20:00:00Z', now)).toBe('old, from 17 Dec')
  })
})
