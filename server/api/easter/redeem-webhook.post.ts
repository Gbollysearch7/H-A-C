// WooCommerce order.completed webhook
// Set this up in WooCommerce → Settings → Advanced → Webhooks
// Topic: Order completed  |  URL: https://your-domain.com/api/easter/redeem-webhook
// Secret: same as ADMIN_API_KEY env var

import { createHmac, timingSafeEqual } from 'crypto'
import { creditReferralOnRedemption, addEarnedCrack } from '../../utils/db'
import { sendReferralCreditEmail, sendRedemptionCrackEmail } from '../../utils/email'

export default defineEventHandler(async (event) => {
  const config = useRuntimeConfig()

  // Verify WooCommerce HMAC-SHA256 signature
  const signature = getRequestHeader(event, 'x-wc-webhook-signature')
  const rawBody = await readRawBody(event)
  if (!rawBody) return { ok: false }

  if (config.adminApiKey && config.adminApiKey !== 'change-this-before-deploy') {
    const expected = createHmac('sha256', config.adminApiKey)
      .update(rawBody)
      .digest('base64')
    if (!signature || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
      throw createError({ statusCode: 401, message: 'Invalid signature' })
    }
  }

  let order: any
  try {
    order = JSON.parse(rawBody)
  } catch {
    return { ok: false }
  }

  // Extract the coupon codes used in this order
  const couponLines: { code: string }[] = order.coupon_lines ?? []
  const billingEmail: string = order.billing?.email?.trim().toLowerCase() ?? ''

  for (const coupon of couponLines) {
    const code = coupon.code?.toUpperCase() ?? ''
    // Only process HATCH- campaign coupons
    if (!code.startsWith('HATCH-')) continue

    if (billingEmail) {
      // Credit the referrer if this person was referred — they earn a new crack
      const referrerEmail = await creditReferralOnRedemption(billingEmail).catch(() => null)
      if (referrerEmail) {
        await addEarnedCrack(referrerEmail).catch(() => null)
        sendReferralCreditEmail(referrerEmail).catch(err =>
          console.error('[Webhook] Referral credit email failed:', err)
        )
      }

      // Credit the redeemer themselves — redeeming always unlocks a new crack
      await addEarnedCrack(billingEmail).catch(() => null)
      sendRedemptionCrackEmail(billingEmail).catch(err =>
        console.error('[Webhook] Redemption crack email failed:', err)
      )
    }
  }

  return { ok: true }
})
