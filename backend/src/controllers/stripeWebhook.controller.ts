import type { Request, Response } from 'express'
import type Stripe from 'stripe'
import { env } from '../config/env.js'
import * as payments from '../services/payment.service.js'
import * as features from '../services/feature.service.js'
import * as reservations from '../services/reservation.service.js'

/**
 * POST /api/stripe/webhook — registered with a raw body (signature check).
 *
 * The Stripe account is shared with other apps: every endpoint receives the
 * whole account's events, so anything not marked `metadata.app = STRIPE_APP`
 * is acknowledged and ignored. Errors return 500 so Stripe retries later.
 */
export async function handleStripeWebhook(req: Request, res: Response) {
  const event = payments.webhookEvent(req.body as Buffer, req.header('stripe-signature'))
  try {
    await handle(event)
  } catch (error) {
    console.error(`Stripe webhook ${event.type} (${event.id}) failed`, error)
    res.status(500).json({ error: { code: 'WEBHOOK_FAILED', message: 'Obrada nije uspela.' } })
    return
  }
  res.json({ received: true })
}

const ours = (metadata: Stripe.Metadata | null | undefined) => metadata?.app === env.STRIPE_APP && !!metadata.reservationId
/** A promotion package bought by a partner ("Izdvojeni partner"). */
const featurePurchase = (metadata: Stripe.Metadata | null | undefined) => (metadata?.app === env.STRIPE_APP ? metadata.featurePurchaseId : undefined)

async function handle(event: Stripe.Event) {
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const session = event.data.object
      const purchaseId = featurePurchase(session.metadata)
      if (purchaseId) {
        if (session.payment_status === 'paid') await features.confirmPaid(purchaseId, session.id, payments.paymentIntentId(session))
        return
      }
      if (!ours(session.metadata) || session.payment_status !== 'paid') return
      await reservations.confirmPayment(session.metadata!.reservationId!, session.id, payments.paymentIntentId(session))
      return
    }
    case 'checkout.session.expired':
    case 'checkout.session.async_payment_failed': {
      const session = event.data.object
      const purchaseId = featurePurchase(session.metadata)
      if (purchaseId) {
        await features.markExpired(purchaseId)
        return
      }
      if (!ours(session.metadata)) return
      await reservations.releaseUnpaid(session.metadata!.reservationId!, 'expired')
      return
    }
    case 'charge.refunded': {
      // Also refunds made by hand in the Stripe Dashboard. Only payments of
      // our reservations match (lookup by payment intent).
      const charge = event.data.object
      const intent = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id
      if (intent && charge.refunded) await reservations.markRefunded(intent)
      return
    }
    default:
      return
  }
}
