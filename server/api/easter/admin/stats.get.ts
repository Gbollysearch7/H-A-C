export default defineEventHandler(async (event) => {
  const config = useRuntimeConfig()

  // Auth check
  const authHeader = getRequestHeader(event, 'authorization')
  if (!authHeader || authHeader !== `Bearer ${config.adminApiKey}`) {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })
  }

  const base = config.supabaseUrl
  const key = config.supabaseServiceRoleKey
  const headers = {
    'apikey': key,
    'Authorization': `Bearer ${key}`,
    'Content-Type': 'application/json',
    'Prefer': 'count=exact',
  }

  const [totalRes, segmentRes, tierRes, redemptionRes, inventoryRes, jackpotRes, abuseRes] = await Promise.all([
    fetch(`${base}/rest/v1/crack_attempts?abuse_flagged=eq.false&select=id`, { method: 'HEAD', headers }),
    fetch(`${base}/rest/v1/crack_attempts?abuse_flagged=eq.false&select=segment`, { headers }),
    fetch(`${base}/rest/v1/crack_attempts?abuse_flagged=eq.false&select=prize_tier`, { headers }),
    fetch(`${base}/rest/v1/crack_attempts?abuse_flagged=eq.false&select=redeemed`, { headers }),
    fetch(`${base}/rest/v1/prize_inventory?total_inventory=not.is.null&select=prize_id,prize_name,segment,total_inventory,remaining_inventory,active&order=segment,prize_id`, { headers }),
    fetch(`${base}/rest/v1/crack_attempts?prize_tier=eq.7&abuse_flagged=eq.false&select=id`, { method: 'HEAD', headers }),
    fetch(`${base}/rest/v1/crack_attempts?abuse_flagged=eq.true&select=id`, { method: 'HEAD', headers }),
  ])

  const total = parseInt(totalRes.headers.get('content-range')?.split('/')[1] ?? '0')
  const jackpots = parseInt(jackpotRes.headers.get('content-range')?.split('/')[1] ?? '0')
  const abuseFlagged = parseInt(abuseRes.headers.get('content-range')?.split('/')[1] ?? '0')

  const cracksRaw: { segment: string }[] = await segmentRes.json()
  const tiersRaw: { prize_tier: number }[] = await tierRes.json()
  const redemptionsRaw: { redeemed: boolean }[] = await redemptionRes.json()
  const inventory: any[] = await inventoryRes.json()

  const bySegment = cracksRaw.reduce((acc, r) => {
    acc[r.segment] = (acc[r.segment] ?? 0) + 1
    return acc
  }, {} as Record<string, number>)

  const byTier = tiersRaw.reduce((acc, r) => {
    const k = `tier_${r.prize_tier}`
    acc[k] = (acc[k] ?? 0) + 1
    return acc
  }, {} as Record<string, number>)

  const redeemedCount = redemptionsRaw.filter(r => r.redeemed).length
  const totalCount = redemptionsRaw.length

  return {
    summary: {
      total_cracks: total,
      jackpot_wins: jackpots,
      abuse_attempts_blocked: abuseFlagged,
      redemption_rate: totalCount > 0 ? `${((redeemedCount / totalCount) * 100).toFixed(1)}%` : '0%',
    },
    by_segment: bySegment,
    by_tier: byTier,
    inventory: inventory.map(r => ({
      prize_id: r.prize_id,
      prize_name: r.prize_name,
      segment: r.segment,
      total: r.total_inventory,
      remaining: r.remaining_inventory,
      claimed: r.total_inventory != null ? r.total_inventory - (r.remaining_inventory ?? 0) : 0,
      active: r.active,
    })),
    generated_at: new Date().toISOString(),
  }
})
