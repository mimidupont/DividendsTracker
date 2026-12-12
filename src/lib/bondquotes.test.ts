import { describe, it, expect } from 'vitest'
import { parseBorsaItaliana, isIsin } from './bondquotes'

describe('parseBorsaItaliana', () => {
  it('reads the reference price and its date', () => {
    const html = '<td>Official Close</td><td>105.72</td><td>Reference price</td><td>106.3</td>' +
      '<td>Reference price date</td><td>29/05/2026</td><td>Net yield to maturity</td><td>3.39</td>'
    expect(parseBorsaItaliana(html, '2026-12-11')).toEqual({ pricePct: 106.3, priceDate: '2026-05-29', basis: 'reference' })
  })
  it('accepts a decimal comma and falls back to official close, dated today', () => {
    expect(parseBorsaItaliana('Prezzo ufficiale 102,58', '2026-12-11'))
      .toEqual({ pricePct: 102.58, priceDate: '2026-12-11', basis: 'official-close' })
  })
  it('rejects implausible numbers and empty pages', () => {
    expect(parseBorsaItaliana('Reference price 3.39', 'x')).toBeNull()
    expect(parseBorsaItaliana('<html></html>', 'x')).toBeNull()
  })
  it('validates ISINs', () => {
    expect(isIsin('FR0010773192')).toBe(true)
    expect(isIsin('nope')).toBe(false)
  })
})