import { describe, it, expect } from 'vitest'
import { dripPlan, sharesAsOf, paymentCZK, monthlyTotals } from './dividends'

describe('dripPlan', () => {
  const base = {
    sharesAtEx: 100, amountPerShare: 0.5, divCurrency: 'USD', whtPct: 0,
    reinvestPrice: 100, priceCurrency: 'USD', holdingCurrency: 'USD',
    payDateRates: { USD: 22, EUR: 25, GBP: 30 },
  }

  it('buys net dividend / price shares when everything is in one currency', () => {
    // 50 USD net at a 100 USD price is 0.5 shares at 100 — whatever the koruna does.
    const p = dripPlan(base)!
    expect(p.netCZK).toBeCloseTo(50 * 22, 9)
    expect(p.reinvestShares).toBeCloseTo(0.5, 12)
    expect(p.dripPriceHoldingCcy).toBeCloseTo(100, 9)
    expect(p.holdingRate).toBe(22)
  })

  it('takes withholding off before reinvesting', () => {
    const p = dripPlan({ ...base, whtPct: 15 })!
    expect(p.whtNative).toBeCloseTo(7.5, 12)
    expect(p.reinvestShares).toBeCloseTo(0.425, 12)
  })

  it('converts a different quote currency at the pay-date rate', () => {
    // 50 USD = 1 100 CZK; price 40 EUR = 1 000 CZK → 1.1 shares, booked at 1 100/22/1.1 = 45.45 USD.
    const p = dripPlan({ ...base, priceCurrency: 'EUR', reinvestPrice: 40 })!
    expect(p.reinvestShares).toBeCloseTo(1.1, 12)
    expect(p.dripPriceHoldingCcy).toBeCloseTo(1000 / 22, 9)
  })

  it('folds pence: a GBp price and a GBp-booked position are not off by 100×', () => {
    // 10 GBP net (dividend paid in GBP) at 500p = 5 GBP → 2 shares, cost 500p each.
    const p = dripPlan({ ...base, sharesAtEx: 100, amountPerShare: 0.1, divCurrency: 'GBP',
      reinvestPrice: 500, priceCurrency: 'GBp', holdingCurrency: 'GBp' })!
    expect(p.reinvestShares).toBeCloseTo(2, 12)
    expect(p.dripPriceHoldingCcy).toBeCloseTo(500, 9)
    expect(p.holdingRate).toBe(30)
  })

  it('refuses to guess when a pay-date rate is missing', () => {
    expect(dripPlan({ ...base, divCurrency: 'CHF' })).toBeNull()
    expect(dripPlan({ ...base, reinvestPrice: 0 })).toBeNull()
    expect(dripPlan({ ...base, whtPct: 120 })).toBeNull()
  })
})

describe('sharesAsOf', () => {
  it('leaves out lots bought after the ex-date; a lot on the ex-date counts', () => {
    const lots = [
      { shares: 5, purchase_date: '2026-03-02' },
      { shares: 3, purchase_date: '2026-03-01' },
    ]
    expect(sharesAsOf({ shares: 10 }, lots, '2026-03-01')).toEqual({ atDate: 5, after: 5 })
  })
})

describe('paymentCZK', () => {
  const row = { gross_amount: 100, withholding_tax: 15, currency: 'USD' }
  it('uses the frozen payment-date rate when recorded', () => {
    expect(paymentCZK({ ...row, fx_rate_czk: 23 }, { USD: 20 })).toEqual({ czk: 85 * 23, frozen: true })
  })
  it("falls back to today's rate and says so", () => {
    expect(paymentCZK({ ...row, fx_rate_czk: null }, { USD: 20 }, 'gross')).toEqual({ czk: 2000, frozen: false })
  })
})

describe('monthlyTotals', () => {
  it('is always the last N calendar months, empty ones as zero', () => {
    const r = monthlyTotals([
      { date: '2024-05-10', amount: 999 },   // outside the window
      { date: '2026-02-03', amount: 100 },
      { date: '2026-02-20', amount: 50 },
      { date: '2026-12-01', amount: 10 },
    ], '2026-12-17')
    expect(r).toHaveLength(12)
    expect(r[0].month).toBe('2026-01')
    expect(r[11]).toEqual({ month: '2026-12', amount: 10 })
    expect(r.find(x => x.month === '2026-02')?.amount).toBe(150)
    expect(r.reduce((s, x) => s + x.amount, 0)).toBe(160)
  })
  it('crosses a year boundary', () => {
    expect(monthlyTotals([], '2026-01-05', 3).map(x => x.month)).toEqual(['2025-11', '2025-12', '2026-01'])
  })
})
