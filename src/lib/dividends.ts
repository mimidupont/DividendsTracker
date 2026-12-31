import { toCZK, fxRateStrict, normalizeMoney } from './fx'
import { addDays, daysBetween } from './date'

/**
 * dividends.ts — helpers for logging and reinvesting dividends.
 */

/**
 * Shares held at the close of `date` (the ex-date): current shares minus lots
 * bought *after* it, which did not earn the payment. Lots with no purchase
 * date are assumed to be older. Never negative.
 */
export function sharesAsOf(
  holding: { shares: number },
  lots: { shares: number; purchase_date: string | null }[],
  date: string,
  /** Ledger sells and splits of this ticker. */
  ledger: { type: string; txn_date: string; quantity: number | null }[] = []
): { atDate: number; after: number } {
  const later = ledger.filter(t => t.txn_date >= date && (t.quantity ?? 0) !== 0)
  const splitsAfter = (d: string) => later.filter(t => t.type === 'split' && t.txn_date > d)
    .reduce((r, t) => r * Math.abs(t.quantity!), 1)
  // Selling on the ex-date itself keeps the dividend, so that day counts too.
  const sold = later.filter(t => t.type === 'sell')
    .reduce((s, t) => s + Math.abs(t.quantity!) * splitsAfter(t.txn_date), 0)
  const after = lots
    .filter(l => l.purchase_date != null && l.purchase_date > date)
    .reduce((s, l) => s + (Number(l.shares) || 0), 0)
  // In today's share units, then back to the units of the ex-date.
  const atDate = Math.max(0, holding.shares + sold - after) / splitsAfter(addDays(date, -1))
  return { atDate, after }
}

/**
 * Whether a payment found online is one already logged. The pay date alone is
 * not an identity: brokers credit a day or more later, and Yahoo's "last
 * dividend date" may be the ex-date. 'maybe' is for the user to decide — a
 * monthly payer's previous payment is as close as a late credit.
 */
export function loggedMatch(
  found: { payDate: string; exDate: string | null },
  logged: { payment_date: string; ex_date: string | null }[]
): 'yes' | 'maybe' | 'no' {
  if (logged.some(l => l.payment_date === found.payDate || (found.exDate && l.ex_date === found.exDate))) return 'yes'
  const gap = (l: { payment_date: string }) => Math.abs(daysBetween(found.payDate, l.payment_date))
  return logged.some(l => gap(l) <= 45) ? 'maybe' : 'no'
}


/**
 * CZK value of a logged payment, at the rate on its payment date when that
 * was recorded (migration 010), else today's rate — flagged, so the UI can say
 * the figure moves with the koruna.
 */
export function paymentCZK(
  row: { gross_amount: number; withholding_tax?: number | null; currency: string; fx_rate_czk?: number | null },
  fx: Record<string, number>,
  kind: 'gross' | 'net' = 'net'
): { czk: number; frozen: boolean } {
  const local = kind === 'gross' ? row.gross_amount : row.gross_amount - (row.withholding_tax ?? 0)
  if (row.fx_rate_czk != null && isFinite(row.fx_rate_czk) && row.fx_rate_czk > 0) {
    return { czk: local * row.fx_rate_czk, frozen: true }
  }
  return { czk: toCZK(local, row.currency, fx), frozen: false }
}

/** CZK per one *quoted* unit of `ccy` (a pence price is 1/100 of a pound) from a dated table, or null. */
function unitRate(ccy: string, rates: Record<string, number>): number | null {
  const major = fxRateStrict(ccy, rates)
  return major == null ? null : normalizeMoney(1, ccy).amount * major
}

export interface DripInput {
  sharesAtEx: number
  amountPerShare: number
  /** Currency the dividend is paid in. */
  divCurrency: string
  /** Withholding, in percent (15 = 15 %). */
  whtPct: number
  /** Price the dividend was reinvested at, in `priceCurrency` (may be a minor unit such as GBp). */
  reinvestPrice: number
  priceCurrency: string
  /** Currency the position is booked in (its avg_price unit; may be a minor unit). */
  holdingCurrency: string
  /** ECB rates on the pay date (CZK per unit). */
  payDateRates: Record<string, number>
}

export interface DripPlan {
  grossNative: number
  whtNative: number
  netCZK: number
  /** CZK per unit of the dividend currency on the pay date. */
  divRate: number
  /** CZK per unit (major) of the holding currency on the pay date — the new lot's frozen rate. */
  holdingRate: number
  reinvestShares: number
  /** Cost of each new share in the position's own currency unit. */
  dripPriceHoldingCcy: number
}

/**
 * A reinvested dividend: how many shares it bought and at what cost basis.
 *
 * Every leg uses the pay-date rate — the reinvestment happened then. Pricing
 * the shares at today's rate while the cash was converted at the pay-date
 * rate changed the share count and recorded a cost that was never paid (net
 * 50 USD at a 100 USD price bought 0.478 shares at 104.55 instead of 0.5 at
 * 100 whenever the koruna moved 4 % in between). Minor units are folded, so a
 * pence price or a pence-booked position is not off by 100×.
 *
 * Null when an input is invalid or a pay-date rate is missing: never a guess.
 */
export function dripPlan(i: DripInput): DripPlan | null {
  if (!(i.sharesAtEx > 0) || !(i.amountPerShare > 0) || !(i.reinvestPrice > 0)) return null
  if (!(i.whtPct >= 0 && i.whtPct <= 100)) return null
  const divRate = unitRate(i.divCurrency, i.payDateRates)
  const priceRate = unitRate(i.priceCurrency, i.payDateRates)
  const holdingUnit = unitRate(i.holdingCurrency, i.payDateRates)
  const holdingRate = fxRateStrict(i.holdingCurrency, i.payDateRates)
  if (divRate == null || priceRate == null || holdingUnit == null || holdingRate == null) return null
  const grossNative = i.sharesAtEx * i.amountPerShare
  const whtNative = grossNative * i.whtPct / 100
  const netCZK = (grossNative - whtNative) * divRate
  const reinvestShares = netCZK / (i.reinvestPrice * priceRate)
  return {
    grossNative, whtNative, netCZK, divRate, holdingRate, reinvestShares,
    dripPriceHoldingCcy: netCZK / holdingUnit / reinvestShares,
  }
}

/**
 * Totals per calendar month for the `months` months ending with the month of
 * `today`, oldest first, months with nothing as 0. Taking "the last 12 months
 * that had a payment" instead skipped empty months, so a chart labelled
 * "last 12 months" could span several years.
 */
export function monthlyTotals(
  entries: { date: string; amount: number }[],
  today: string,
  months = 12
): { month: string; amount: number }[] {
  const [y0, m0] = today.slice(0, 7).split('-').map(Number)
  const keys: string[] = []
  for (let i = months - 1; i >= 0; i--) {
    const idx = y0 * 12 + (m0 - 1) - i
    keys.push(`${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`)
  }
  const sums = new Map(keys.map(k => [k, 0]))
  for (const e of entries) {
    const k = e.date.slice(0, 7)
    if (sums.has(k) && isFinite(e.amount)) sums.set(k, sums.get(k)! + e.amount)
  }
  return keys.map(k => ({ month: k, amount: sums.get(k)! }))
}
