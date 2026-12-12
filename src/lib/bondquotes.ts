/**
 * bondquotes.ts — clean prices for bonds, scraped from Borsa Italiana (EuroMOT).
 *
 * Prices are "% of par", matching bond_holdings.clean_price_pct. Scraped, so
 * expect gaps: a failure returns an error and the stored price is left alone.
 */
import { parseDecimal } from './parse'
import { batchedMap } from './yahoo'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const FETCH_TIMEOUT_MS = 8000

export interface BondQuote {
  isin: string
  /** Clean price, % of par. */
  pricePct: number
  /** "YYYY-MM-DD" the price refers to. */
  priceDate: string
  source: 'borsaitaliana'
  basis: 'reference' | 'official-close' | 'last'
}
export type BondQuoteResult = BondQuote | { isin: string; error: string }

export const isIsin = (s: string) => /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(s)

/** Reject obviously wrong numbers (a yield, an accrued figure) rather than store them. */
const plausible = (n: number | null): n is number => n != null && isFinite(n) && n > 20 && n < 250

const PRICE_LABELS: { re: string; basis: BondQuote['basis'] }[] = [
  { re: 'Reference price|Prezzo di riferimento', basis: 'reference' },
  { re: 'Official Close|Prezzo ufficiale', basis: 'official-close' },
  { re: 'Last Contract Price|Last Price|Ultimo prezzo|Ultimo contratto', basis: 'last' },
]

/** Pure: pull a clean price and its date out of a EuroMOT instrument page. */
export function parseBorsaItaliana(html: string, today: string): Omit<BondQuote, 'isin' | 'source'> | null {
  const text = html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')

  for (const { re, basis } of PRICE_LABELS) {
    const m = new RegExp(`(?:${re})\\s*:?\\s*(-?[\\d.,]+)`, 'i').exec(text)
    const price = m ? parseDecimal(m[1]) : null
    if (!plausible(price)) continue

    let priceDate = today
    if (basis === 'reference') {
      const d = /(?:Reference price date|Data prezzo di riferimento)\s*:?\s*(\d{2})\/(\d{2})\/(\d{4})/i.exec(text)
      if (d) priceDate = `${d[3]}-${d[2]}-${d[1]}`
    }
    return { pricePct: price, priceDate, basis }
  }
  return null
}

async function fetchOne(isin: string, today: string): Promise<BondQuoteResult> {
  const base = `https://www.borsaitaliana.it/borsa/obbligazioni/mot/euro-obbligazioni/scheda/${isin}`
  let lastError = 'not found on EuroMOT'
  for (const url of [`${base}-MOTX.html?lang=en`, `${base}.html?lang=en`]) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'en' },
        next: { revalidate: 0 },
      })
      if (!res.ok) { lastError = `HTTP ${res.status}`; continue }
      const parsed = parseBorsaItaliana(await res.text(), today)
      if (parsed) return { isin, source: 'borsaitaliana', ...parsed }
      lastError = 'page had no recognisable price'
    } catch (e) {
      lastError = String(e)
    }
  }
  return { isin, error: lastError }
}

export async function fetchBondQuotes(isins: string[], today: string): Promise<Record<string, BondQuoteResult>> {
  const unique = Array.from(new Set(isins.map(s => s.trim().toUpperCase()).filter(isIsin)))
  const results = await batchedMap(unique, 4, i => fetchOne(i, today))
  return Object.fromEntries(results.map(r => [r.isin, r]))
}