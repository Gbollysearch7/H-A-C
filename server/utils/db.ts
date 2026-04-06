// Database wrapper using Supabase REST API (PostgREST + RPC)
// Works from Vercel serverless — no direct Postgres connection needed.

import { createHash } from 'crypto'

const config = useRuntimeConfig()

// ---- Hashing ---------------------------------------------------------------

export function hashValue(value: string): string {
  return createHash('sha256')
    .update(value + (config.ipHashSalt || 'easter2026-salt'))
    .digest('hex')
}

// ---- Supabase REST helpers -------------------------------------------------

function supabaseHeaders() {
  return {
    'Content-Type': 'application/json',
    'apikey': config.supabaseServiceRoleKey,
    'Authorization': `Bearer ${config.supabaseServiceRoleKey}`,
    'Prefer': 'return=representation',
  }
}

function restUrl(table: string, query = '') {
  return `${config.supabaseUrl}/rest/v1/${table}${query ? '?' + query : ''}`
}

async function restGet<T>(table: string, query = ''): Promise<T[]> {
  const res = await fetch(restUrl(table, query), {
    headers: supabaseHeaders(),
  })
  if (!res.ok) {
    const err = await res.text()
    throw new Error(`Supabase GET ${table} failed: ${err}`)
  }
  return res.json()
}

async function restPost<T>(table: string, body: object): Promise<T[]> {
  const res = await fetch(restUrl(table), {
    method: 'POST',
    headers: supabaseHeaders(),
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const err = await res.text()
    throw new Error(`Supabase POST ${table} failed: ${err}`)
  }
  const text = await res.text()
  return text ? JSON.parse(text) : []
}

async function restPatch<T>(table: string, query: string, body: object): Promise<T[]> {
  const res = await fetch(restUrl(table, query), {
    method: 'PATCH',
    headers: supabaseHeaders(),
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const err = await res.text()
    throw new Error(`Supabase PATCH ${table} failed: ${err}`)
  }
  const text = await res.text()
  return text ? JSON.parse(text) : []
}

async function rpc<T>(fn: string, params: object): Promise<T[]> {
  const res = await fetch(`${config.supabaseUrl}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: supabaseHeaders(),
    body: JSON.stringify(params),
  })
  if (!res.ok) {
    const err = await res.text()
    throw new Error(`Supabase RPC ${fn} failed: ${err}`)
  }
  const text = await res.text()
  return text ? JSON.parse(text) : []
}

// ---- Rate limiting ----------------------------------------------------------

export async function checkRateLimit(ipHash: string, maxPerMinute = 5): Promise<boolean> {
  const oneMinuteAgo = new Date(Date.now() - 60_000).toISOString()
  const rows = await restGet<{ count: string }>(
    'rate_limit_log',
    `select=count&ip_hash=eq.${encodeURIComponent(ipHash)}&created_at=gte.${oneMinuteAgo}`
  )
  // PostgREST count via head
  const countRes = await fetch(restUrl('rate_limit_log', `ip_hash=eq.${encodeURIComponent(ipHash)}&created_at=gte.${oneMinuteAgo}&select=id`), {
    method: 'HEAD',
    headers: { ...supabaseHeaders(), 'Prefer': 'count=exact' },
  })
  const count = parseInt(countRes.headers.get('content-range')?.split('/')[1] ?? '0')
  return count < maxPerMinute
}

export async function logRateLimitHit(ipHash: string): Promise<void> {
  await restPost('rate_limit_log', { ip_hash: ipHash })
}

// ---- Duplicate detection ----------------------------------------------------

export interface DuplicateCheckResult {
  isDuplicate: boolean
  isFingerprintAbuse: boolean
}

export async function checkDuplicate(
  emailNormalized: string,
  fingerprintHash: string,
  ipHash: string
): Promise<DuplicateCheckResult> {
  // Check email
  const emailMatch = await restGet(
    'crack_attempts',
    `email_normalized=eq.${encodeURIComponent(emailNormalized)}&select=id&limit=1`
  )
  if (emailMatch.length > 0) return { isDuplicate: true, isFingerprintAbuse: false }

  // Check fingerprint
  const fpMatch = await restGet(
    'crack_attempts',
    `fingerprint_hash=eq.${encodeURIComponent(fingerprintHash)}&abuse_flagged=eq.false&select=email_normalized&limit=1`
  )
  if (fpMatch.length > 0) return { isDuplicate: true, isFingerprintAbuse: true }

  // Check IP — max 10 per 24h during testing (lower to 2 before full launch)
  const oneDayAgo = new Date(Date.now() - 86_400_000).toISOString()
  const ipCountRes = await fetch(restUrl('crack_attempts', `ip_hash=eq.${encodeURIComponent(ipHash)}&created_at=gte.${oneDayAgo}&select=id`), {
    method: 'HEAD',
    headers: { ...supabaseHeaders(), 'Prefer': 'count=exact' },
  })
  const ipCount = parseInt(ipCountRes.headers.get('content-range')?.split('/')[1] ?? '0')
  if (ipCount >= 2) return { isDuplicate: true, isFingerprintAbuse: false }

  return { isDuplicate: false, isFingerprintAbuse: false }
}

// ---- Prize inventory (atomic decrement via RPC) ----------------------------

export async function decrementInventory(prizeId: string): Promise<boolean> {
  // First check if inventory available
  const rows = await restGet<{ prize_id: string; remaining_inventory: number | null }>(
    'prize_inventory',
    `prize_id=eq.${encodeURIComponent(prizeId)}&active=eq.true&or=(remaining_inventory.is.null,remaining_inventory.gt.0)&select=prize_id,remaining_inventory&limit=1`
  )
  if (rows.length === 0) return false

  const current = rows[0].remaining_inventory
  if (current === null) return true // unlimited — no decrement needed

  // Atomic-ish decrement: PATCH with the exact current value as a guard
  const updated = await restPatch<{ prize_id: string }>(
    'prize_inventory',
    `prize_id=eq.${encodeURIComponent(prizeId)}&remaining_inventory=eq.${current}&active=eq.true`,
    { remaining_inventory: current - 1, updated_at: new Date().toISOString() }
  )
  return updated.length > 0
}

export async function getActivePrizeIds(segment: string): Promise<Set<string>> {
  const rows = await restGet<{ prize_id: string }>(
    'prize_inventory',
    `segment=eq.${encodeURIComponent(segment)}&active=eq.true&or=(remaining_inventory.is.null,remaining_inventory.gt.0)&select=prize_id`
  )
  return new Set(rows.map(r => r.prize_id))
}

// ---- Crack attempt storage --------------------------------------------------

export interface CrackAttemptRecord {
  id?: string
  email: string
  email_normalized: string
  fingerprint_hash: string
  ip_hash: string
  segment: string
  prize_id: string
  prize_tier: number
  prize_name: string
  woo_coupon_code: string
  woo_coupon_id?: number | null
  gdpr_consent: boolean
  consent_timestamp?: string | null
  abuse_flagged?: boolean
  abuse_reason?: string
}

export async function saveCrackAttempt(record: CrackAttemptRecord): Promise<string> {
  const rows = await restPost<{ id: string }>('crack_attempts', {
    email: record.email,
    email_normalized: record.email_normalized,
    fingerprint_hash: record.fingerprint_hash,
    ip_hash: record.ip_hash,
    segment: record.segment,
    prize_id: record.prize_id,
    prize_tier: record.prize_tier,
    prize_name: record.prize_name,
    woo_coupon_code: record.woo_coupon_code,
    woo_coupon_id: record.woo_coupon_id ?? null,
    gdpr_consent: record.gdpr_consent,
    consent_timestamp: record.consent_timestamp ?? (record.gdpr_consent ? new Date().toISOString() : null),
    abuse_flagged: record.abuse_flagged ?? false,
    abuse_reason: record.abuse_reason ?? null,
  })
  return rows[0].id
}

// ---- Referral system --------------------------------------------------------

export async function createReferralCode(referrerEmail: string): Promise<string> {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let code = ''
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  for (const b of bytes) code += chars[b % chars.length]

  await restPost('referral_rewards', {
    referrer_email: referrerEmail,
    referral_code: code,
  })
  return code
}

export async function linkReferral(referralCode: string, referredEmail: string): Promise<boolean> {
  const rows = await restPatch<{ id: number }>(
    'referral_rewards',
    `referral_code=eq.${encodeURIComponent(referralCode)}&status=eq.pending&referrer_email=neq.${encodeURIComponent(referredEmail)}`,
    { referred_email: referredEmail }
  )
  return rows.length > 0
}

export async function creditReferralOnRedemption(referredEmail: string): Promise<string | null> {
  const rows = await restPatch<{ referrer_email: string }>(
    'referral_rewards',
    `referred_email=eq.${encodeURIComponent(referredEmail)}&status=eq.pending`,
    { status: 'credited', credited_at: new Date().toISOString() }
  )
  return rows[0]?.referrer_email ?? null
}

// ---- Egg credits system -----------------------------------------------------
// Everyone starts with 2 free cracks.
// +1 crack when a referred friend redeems their prize.
// +1 crack when you yourself redeem a prize code.

export async function getEggCredits(email: string): Promise<{ earned: number; used: number }> {
  const rows = await restGet<{ credits_earned: number; credits_used: number }>(
    'egg_credits',
    `email=eq.${encodeURIComponent(email)}&select=credits_earned,credits_used&limit=1`
  )
  if (rows.length === 0) return { earned: 2, used: 0 }
  return { earned: rows[0].credits_earned, used: rows[0].credits_used }
}

export async function hasAvailableCrack(email: string): Promise<boolean> {
  const { earned, used } = await getEggCredits(email)
  return used < earned
}

export async function consumeCrack(email: string): Promise<boolean> {
  const existing = await restGet<{ credits_earned: number; credits_used: number }>(
    'egg_credits',
    `email=eq.${encodeURIComponent(email)}&select=credits_earned,credits_used&limit=1`
  )

  if (existing.length === 0) {
    await restPost('egg_credits', {
      email,
      credits_earned: 2,
      credits_used: 1,
      updated_at: new Date().toISOString(),
    })
    return true
  }

  const { credits_earned, credits_used } = existing[0]
  if (credits_used >= credits_earned) return false

  await restPatch('egg_credits', `email=eq.${encodeURIComponent(email)}`, {
    credits_used: credits_used + 1,
    updated_at: new Date().toISOString(),
  })
  return true
}

export async function addEarnedCrack(email: string): Promise<void> {
  const existing = await restGet<{ credits_earned: number }>(
    'egg_credits',
    `email=eq.${encodeURIComponent(email)}&select=credits_earned&limit=1`
  )

  if (existing.length === 0) {
    await restPost('egg_credits', {
      email,
      credits_earned: 3,
      credits_used: 0,
      updated_at: new Date().toISOString(),
    })
  } else {
    await restPatch('egg_credits', `email=eq.${encodeURIComponent(email)}`, {
      credits_earned: existing[0].credits_earned + 1,
      updated_at: new Date().toISOString(),
    })
  }
}

export async function flagAbuseAttempt(
  emailNormalized: string,
  fingerprintHash: string,
  ipHash: string,
  reason: string
): Promise<void> {
  await restPost('crack_attempts', {
    email: emailNormalized,
    email_normalized: emailNormalized,
    fingerprint_hash: fingerprintHash,
    ip_hash: ipHash,
    segment: 'unknown',
    prize_id: 'cold-reset-20pct',
    prize_tier: 1,
    prize_name: 'none',
    woo_coupon_code: 'ABUSE-BLOCKED',
    gdpr_consent: false,
    abuse_flagged: true,
    abuse_reason: reason,
  })
}
