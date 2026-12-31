'use client'
/**
 * profile.ts — lightweight profile store
 *
 * Profiles are loaded from Supabase once and cached in memory.
 * The active profile ID is persisted in localStorage so it survives
 * page refreshes.  No authentication required.
 */
import { createContext, useContext } from 'react'
import { supabase } from './supabase'

export interface Profile {
  id: string
  name: string
  display_name: string
  initials: string
  base_currency: string
}

let tabProfileId: string | null = null
const STORAGE_KEY = 'divvy_profile_id'

// ── In-memory cache ───────────────────────────────────────────────────────────
let profilesCache: Profile[] | null = null
let inFlight: Promise<Profile[]> | null = null

export async function loadProfiles(): Promise<Profile[]> {
  if (profilesCache) return profilesCache
  if (inFlight) return inFlight
  inFlight = Promise.resolve(
    supabase.from('profiles').select('*').order('created_at')
  ).then(({ data, error }) => {
    if (error) console.error('[profiles] load failed:', error.message)
    const list = (data ?? []) as Profile[]
    // Never cache a failed or empty result — doing so pins the app in a
    // profile-less state for the rest of the session, with no way to recover
    // short of a reload.
    if (list.length > 0) profilesCache = list
    return list
  }).finally(() => { inFlight = null })
  return inFlight
}

// ── localStorage helpers ──────────────────────────────────────────────────────
export function getStoredProfileId(): string | null {
  if (typeof window === 'undefined') return null
  // Fixed per tab after the first read: another tab switching profile must not
  // change what this one loads while it still writes as the old profile.
  if (tabProfileId == null) tabProfileId = localStorage.getItem(STORAGE_KEY)
  return tabProfileId
}

export function setStoredProfileId(id: string) {
  if (typeof window === 'undefined') return
  tabProfileId = id
  localStorage.setItem(STORAGE_KEY, id)
}

// ── React context ─────────────────────────────────────────────────────────────
export interface ProfileContextValue {
  profiles: Profile[]
  activeProfile: Profile | null
  setActiveProfile: (profile: Profile) => void
}

export const ProfileContext = createContext<ProfileContextValue>({
  profiles: [],
  activeProfile: null,
  setActiveProfile: () => {},
})

export const useProfile = () => useContext(ProfileContext)
