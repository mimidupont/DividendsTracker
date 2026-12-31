'use client'
/**
 * useAppData — centralised, cached Supabase data store.
 *
 * All queries are filtered by the active profile_id.
 * When the profile changes (divvy:profile-change event), the cache is
 * invalidated and data is re-fetched automatically.
 */
import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { registerExchanges } from './useMarketData'
import {
  supabase, supabaseConfigError,
  Holding, DividendProjection, DividendReceived, BankAccount, CryptoHolding, RealEstate,
  Transaction, AssetMetadata, BondHolding, BankInterestReceived, HoldingLot,
} from '@/lib/supabase'
import { getStoredProfileId } from '@/lib/profile'

const CACHE_TTL = 5 * 60 * 1000

export interface AppData {
  holdings: Holding[]
  /** Fully sold positions, kept for their lots and average cost (ledger backfill). */
  soldHoldings: Holding[]
  projections: DividendProjection[]
  dividendsReceived: DividendReceived[]
  bankAccounts: BankAccount[]
  cryptoHoldings: CryptoHolding[]
  realEstate: RealEstate[]
  // ── v2 ──
  transactions: Transaction[]
  assetMetadata: AssetMetadata[]
  // ── v3 ──
  bondHoldings: BondHolding[]
  bankInterest: BankInterestReceived[]
  holdingLots: HoldingLot[]
  cachedAt: number
  profileId: string | null
  /** Non-null when one or more queries failed — totals would be understated. */
  error: string | null
  /** v2 tables that do not exist yet, i.e. migrations that have not been run. */
  missingTables: string[]
}

// Cache is keyed by profile ID so switching profiles gets fresh data
const cacheByProfile: Record<string, AppData> = {}
// In-flight requests are keyed too: a shared promise handed to a second profile
// would have resolved with the first profile's rows.
const inFlightByProfile: Record<string, Promise<AppData>> = {}
// Bumped by every request; only the newest one for a profile may write the cache.
const generationByProfile: Record<string, number> = {}
const subscribers = new Set<(d: AppData) => void>()

function notify(d: AppData) {
  subscribers.forEach(fn => fn(d))
}

function isCacheValid(profileId: string | null): boolean {
  if (!profileId) return false
  const c = cacheByProfile[profileId]
  return !!c && !c.error && Date.now() - c.cachedAt < CACHE_TTL
}

const PAGE = 1000
type Rows = { data: any[] | null; error: { code?: string; message: string } | null }
/** Every row of a table: PostgREST returns at most 1 000 per request and says nothing about the rest. */
export async function allRows(table: string, profileId: string, orderBy: string, ascending: boolean): Promise<Rows> {
  const data: NonNullable<Rows['data']> = []
  for (let from = 0; ; from += PAGE) {
    const res = await supabase.from(table).select('*').eq('profile_id', profileId)
      .order(orderBy, { ascending }).order('id').range(from, from + PAGE - 1)
    if (res.error) return { data: null, error: res.error }
    data.push(...(res.data ?? []))
    if (!res.data || res.data.length < PAGE) return { data, error: null }
  }
}

async function fetchAll(profileId: string): Promise<AppData> {
  if (supabaseConfigError) {
    return { ...EMPTY, cachedAt: Date.now(), profileId, error: supabaseConfigError }
  }

  const [h, p, div, b, c, r, txn, meta, bonds, interest, lots] = await Promise.all([
    // Fully sold positions are kept at zero shares (their lots and history stay
    // attached) but are not holdings any more.
    supabase.from('holdings').select('*').eq('profile_id', profileId).order('symbol'),
    // Every year is fetched — the projections page shows a multi-year table and
    // income estimates need whichever year is currently relevant, not a single
    // hardcoded one.
    supabase.from('dividend_projections').select('*').eq('profile_id', profileId).order('year').order('projected_total', { ascending: false }),
    allRows('dividends_received', profileId, 'payment_date', false),
    supabase.from('bank_accounts').select('*').eq('profile_id', profileId).eq('is_active', true).order('balance', { ascending: false }),
    supabase.from('crypto_holdings').select('*').eq('profile_id', profileId).gt('amount', 0).order('avg_cost_usd', { ascending: false }),
    supabase.from('real_estate').select('*').eq('profile_id', profileId).order('current_value', { ascending: false }),
    allRows('transactions', profileId, 'txn_date', false),
    supabase.from('asset_metadata').select('*').eq('profile_id', profileId),
    supabase.from('bond_holdings').select('*').eq('profile_id', profileId).eq('is_active', true).order('maturity_date'),
    allRows('bank_interest_received', profileId, 'payment_date', false),
    allRows('holding_lots', profileId, 'purchase_date', true),
  ])

  // A failed query used to be indistinguishable from "you own nothing", which
  // quietly wiped an asset class out of net worth. Surface it instead.
  const failures = [h, p, div, b, c, r, lots]
    .map(res => res.error?.message)
    .filter((m): m is string => !!m)

  // A v2 table that does not exist yet is not an error — it means the migration
  // has not been run. Reported separately so the pages that need it can say
  // exactly which file to run, instead of rendering an empty state that looks
  // identical to "you have no data" and leaves the user guessing.
  const v2 = [
    ['transactions', txn], ['asset_metadata', meta], ['bond_holdings', bonds],
    ['bank_interest_received', interest],
  ] as const
  const missingTables = v2
    .filter(([, res]) => isMissingTable(res.error))
    .map(([name]) => name)
  const v2Failures = v2
    .filter(([, res]) => res.error && !isMissingTable(res.error))
    .map(([name, res]) => `${name}: ${res.error!.message}`)

  return {
    holdings:          (h.data ?? []).filter(x => x.shares > 0),
    soldHoldings:      (h.data ?? []).filter(x => !(x.shares > 0)),
    projections:       p.data   ?? [],
    dividendsReceived: div.data ?? [],
    bankAccounts:      b.data   ?? [],
    cryptoHoldings:    c.data   ?? [],
    realEstate:        r.data   ?? [],
    transactions:      txn.data  ?? [],
    assetMetadata:     meta.data ?? [],
    bondHoldings:      bonds.data ?? [],
    bankInterest:      interest.data ?? [],
    holdingLots:       lots.data ?? [],
    cachedAt:          Date.now(),
    profileId,
    error:             [...failures, ...v2Failures].join(' · ') || null,
    missingTables,
  }
}

/**
 * Postgres 42P01 / PostgREST PGRST205 both mean "that table isn't there".
 * Distinguishing this from a real failure is what lets the UI say "run
 * migration 003" rather than showing a blank page.
 */
export function isMissingTable(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false
  if (error.code === '42P01' || error.code === 'PGRST205') return true
  const msg = (error.message ?? '').toLowerCase()
  // Only a missing *relation*: "column … does not exist" is a real error and
  // must not be reported as "run migration 00X".
  return /relation .* does not exist/.test(msg) || msg.includes('could not find the table')
}

async function getOrFetch(profileId: string, force = false): Promise<AppData> {
  if (!force && isCacheValid(profileId)) return cacheByProfile[profileId]
  const existing = inFlightByProfile[profileId]
  // A forced reload follows a write. Joining a request already in flight could
  // return rows read before that write, so it starts its own; the older one
  // then defers to it instead of overwriting the cache with stale rows.
  if (existing && !force) return existing

  const gen = (generationByProfile[profileId] ?? 0) + 1
  generationByProfile[profileId] = gen
  const request: Promise<AppData> = fetchAll(profileId)
    .then(data => {
      if (generationByProfile[profileId] !== gen) {
        return inFlightByProfile[profileId] ?? cacheByProfile[profileId] ?? data
      }
      cacheByProfile[profileId] = data
      notify(data)
      return data
    })
    .finally(() => { if (inFlightByProfile[profileId] === request) delete inFlightByProfile[profileId] })

  inFlightByProfile[profileId] = request
  return request
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

interface UseAppData extends AppData {
  loading: boolean
  reload: () => Promise<void>
}

const EMPTY: AppData = {
  holdings: [], soldHoldings: [], projections: [], dividendsReceived: [],
  bankAccounts: [], cryptoHoldings: [], realEstate: [],
  transactions: [], assetMetadata: [],
  bondHoldings: [], bankInterest: [], holdingLots: [],
  cachedAt: 0, profileId: null, error: null, missingTables: [],
}

export function useAppData(): UseAppData {
  // Deliberately not seeded from localStorage: the server renders with no
  // profile, so reading one during the first client render desynchronises
  // hydration. The effect below fills it in immediately after mount.
  const [data, setData]       = useState<AppData>(EMPTY)
  // Quotes are requested by ticker from many pages; tell the market hook which
  // exchange each ticker trades on so it prices the right listing. Runs for
  // cached and fresh data alike, and before the page's own quote effects.
  // Not before rows have loaded: a mounting instance starts empty, and
  // registering that wiped every ticker's exchange for the whole app.
  useEffect(() => { if (data.cachedAt > 0) registerExchanges(data.holdings) }, [data.holdings, data.cachedAt])
  const [loading, setLoading] = useState(true)
  const activeProfileRef      = useRef<string | null>(null)
  const shownRef              = useRef<string | null>(null)

  const loadForProfile = useCallback(async (pid: string, force = false) => {
    // Only while there is nothing to show. Pages swap in a loading screen for
    // `loading`, which on a reload destroyed any open form.
    if (!cacheByProfile[pid] || shownRef.current !== pid) setLoading(true)
    try {
      const d = await getOrFetch(pid, force)
      // A slow response for a profile the user has since switched away from
      // must not overwrite the current one.
      if (activeProfileRef.current === pid) { shownRef.current = pid; setData({ ...d }) }
    } finally {
      if (activeProfileRef.current === pid) setLoading(false)
    }
  }, [])

  useEffect(() => {
    // Subscribe to cache updates from other hook instances
    const sub = (d: AppData) => {
      if (d.profileId === activeProfileRef.current) {
        setData({ ...d })
      }
    }
    subscribers.add(sub)

    // Initial load
    const pid = getStoredProfileId()
    if (pid) {
      activeProfileRef.current = pid
      if (!isCacheValid(pid)) {
        loadForProfile(pid)
      } else {
        shownRef.current = pid
        setData({ ...cacheByProfile[pid] })
        setLoading(false)
      }
    } else {
      setLoading(false)
    }

    // Listen for profile switches
    const onProfileChange = (e: Event) => {
      const newPid = (e as CustomEvent<string>).detail
      if (!newPid) return
      activeProfileRef.current = newPid
      // Drop the previous profile's rows at once: rendered under the new
      // profile's name until the fetch returned, they could also be written
      // back with the new profile's id.
      shownRef.current = null
      setData({ ...EMPTY, profileId: newPid })
      loadForProfile(newPid, true)
    }
    window.addEventListener('divvy:profile-change', onProfileChange)

    return () => {
      subscribers.delete(sub)
      window.removeEventListener('divvy:profile-change', onProfileChange)
    }
  }, [loadForProfile])

  const reload = useCallback(async () => {
    const pid = activeProfileRef.current ?? getStoredProfileId()
    if (!pid) return
    activeProfileRef.current = pid
    await loadForProfile(pid, true)
  }, [loadForProfile])

  // Memoised: spreading `data` into a fresh object every render gave the hook a
  // new identity each time, so every downstream useMemo keyed on it recomputed
  // and the dashboard's snapshot effect fired on every render.
  return useMemo(() => ({ ...data, loading, reload }), [data, loading, reload])
}
