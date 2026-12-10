import { describe, expect, it } from 'vitest'
import { planSettleAll } from './settleAll'

const app = (applicationId: string, amount: number) => ({ applicationId, amount })

describe('planSettleAll', () => {
  it('logs every owed application and needs no adjustment', () => {
    expect(planSettleAll('holder', { total: 300, ipos: [app('a', 100), app('b', 200)] })).toEqual({
      side: 'holder',
      total: 300,
      applicationIds: ['a', 'b'],
      adjustment: null,
    })
  })

  it('offsets an earlier overpayment on the funder side', () => {
    const plan = planSettleAll('funder', { total: 3090, ipos: [app('a', 5000), app('b', -1910)] })
    expect(plan?.applicationIds).toEqual(['a'])
    // Money "from them" raises a funder balance: −1,910 left becomes zero.
    expect(plan?.adjustment).toEqual({ direction: 'from_person', amount: 1910 })
  })

  it('uses the mirrored direction on the holder side', () => {
    expect(planSettleAll('holder', { total: 3090, ipos: [app('a', 5000), app('b', -1910)] })?.adjustment).toEqual({
      direction: 'to_person',
      amount: 1910,
    })
  })

  it('clears a balance that only comes from a manual entry', () => {
    expect(planSettleAll('funder', { total: 500, ipos: [{ amount: 500 }] })?.adjustment).toEqual({
      direction: 'to_person',
      amount: 500,
    })
  })

  it('does nothing when the person is square or overpaid', () => {
    expect(planSettleAll('funder', { total: 0.4, ipos: [app('a', 0.4)] })).toBeNull()
    expect(planSettleAll('funder', { total: -200, ipos: [app('a', -200)] })).toBeNull()
  })
})
