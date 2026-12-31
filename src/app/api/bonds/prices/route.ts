import { NextRequest, NextResponse } from 'next/server'
import { fetchBondQuotes, isIsin } from '@/lib/bondquotes'
import { todayInZone } from '@/lib/date'

export const dynamic = 'force-dynamic'
const MAX_ISINS = 50

// POST /api/bonds/prices  { isins: string[] }  → { quotes: Record<isin, BondQuote | {error}> }
// Read-only scrape, like /api/market; writes nothing.
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({})) as { isins?: unknown }
  const isins = Array.isArray(body.isins)
    ? body.isins.filter((s): s is string => typeof s === 'string').map(s => s.trim().toUpperCase())
    : []
  if (isins.length === 0) return NextResponse.json({ error: 'isins array required' }, { status: 400 })
  if (isins.length > MAX_ISINS) return NextResponse.json({ error: `at most ${MAX_ISINS} ISINs` }, { status: 400 })
  // One mistyped ISIN is that bond's problem, not everyone's.
  const quotes = await fetchBondQuotes(isins, todayInZone())
  for (const isin of isins) if (!isIsin(isin)) quotes[isin] = { isin, error: 'invalid ISIN' }
  return NextResponse.json({ quotes, fetchedAt: new Date().toISOString() })
}