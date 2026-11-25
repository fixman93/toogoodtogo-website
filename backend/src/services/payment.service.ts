/**
 * Stripe: online prepayment of bags (Stripe Checkout, one-time payment).
 *
 * The Stripe account is shared with the company's other apps, so everything
 * created here carries `metadata.app = env.STRIPE_APP` and the webhook ignores
 * events of other apps. Reservation logic (stock, status) lives in
 * reservation.service; this file only talks to Stripe.
 */
import Stripe from 'stripe'
import { env } from '../config/env.js'
import type { IReservation } from '../models/index.js'
import { ApiError } from '../utils/ApiError.js'

let client: Stripe | undefined

export const paymentsConfigured = () => !!env.STRIPE_SECRET_KEY

function stripe() {
  if (!env.STRIPE_SECRET_KEY) throw new ApiError(503, 'PAYMENTS_UNAVAILABLE', 'Online plaćanje trenutno nije dostupno. Pokušaj malo kasnije.')
  client ??= new Stripe(env.STRIPE_SECRET_KEY)
  return client
}

/**
 * Smallest online payment: €1 or its equivalent (Stripe itself needs ≈ €0.50).
 * Minor units — 100 = 1,00 (cents / feninga / para / deni).
 */
const MIN_ONLINE_MINOR: Record<string, number> = { EUR: 100, BAM: 200, RSD: 12000, MKD: 6200 }
export const minOnlineAmountMinor = (currency: string) => MIN_ONLINE_MINOR[currency.toUpperCase()] ?? 100

/** Throws 503 before any stock is touched when online payment can't work. */
export function assertPaymentsAvailable() {
  stripe()
}

type ReservationRef = Pick<IReservation, 'code' | 'quantity' | 'offerTitle' | 'totalMinor' | 'currency' | 'delivery' | 'offerImageUrl'> & {
  id: string
  user: { toString(): string }
  business: { toString(): string }
}

const appMetadata = (r: ReservationRef) => ({ app: env.STRIPE_APP, reservationId: r.id, reservationCode: r.code, businessId: r.business.toString(), userId: r.user.toString() })

/** Hosted payment page for a held reservation: the bags (after discounts) plus the delivery fee. */
export async function createCheckout(r: ReservationRef, options: { businessName: string; email?: string; expiresAt: Date; client?: 'web' | 'app' }) {
  const currency = r.currency.toLowerCase()
  const metadata = appMetadata(r)
  const fee = r.delivery?.feeMinor ?? 0
  const line_items: Stripe.Checkout.SessionCreateParams.LineItem[] = [
    {
      quantity: 1,
      price_data: {
        currency,
        // The discount (promo code, reward, referral) is already in totalMinor.
        unit_amount: r.totalMinor,
        product_data: {
          name: `${r.quantity} × ${r.offerTitle}`,
          description: options.businessName,
          ...(r.offerImageUrl && /^https:\/\//.test(r.offerImageUrl) ? { images: [r.offerImageUrl] } : {}),
          metadata: { app: env.STRIPE_APP },
        },
      },
    },
  ]
  if (fee > 0) {
    line_items.push({ quantity: 1, price_data: { currency, unit_amount: fee, product_data: { name: 'Dostava', metadata: { app: env.STRIPE_APP } } } })
  }
  // The app's in-app browser comes back through /app-return, which opens foodnesi://… (back into the app).
  const back = options.client === 'app' ? `${env.APP_URL}/app-return/reservations/${r.id}` : `${env.APP_URL}/reservations/${r.id}`
  return stripe().checkout.sessions.create(
    {
      mode: 'payment',
      line_items,
      client_reference_id: r.id,
      ...(options.email ? { customer_email: options.email } : {}),
      metadata,
      payment_intent_data: { metadata, description: `Foodnesi ${r.code} · ${options.businessName}` },
      expires_at: Math.floor(options.expiresAt.getTime() / 1000),
      success_url: `${back}?payment=success`,
      cancel_url: `${back}?payment=cancel`,
    },
    // A retried request returns the same session instead of a second one.
    { idempotencyKey: `foodnesi-checkout-${r.id}` },
  )
}

export const retrieveCheckout = (sessionId: string) => stripe().checkout.sessions.retrieve(sessionId)

/**
 * Closes an unpaid payment page so it can't be paid after the bags were
 * released. Returns the session as it is now: `complete` means the customer
 * paid in the meantime and the reservation must be confirmed instead.
 */
export async function closeCheckout(sessionId: string) {
  const session = await retrieveCheckout(sessionId)
  if (session.status !== 'open') return session
  try {
    return await stripe().checkout.sessions.expire(sessionId)
  } catch {
    // Completed between the two calls.
    return retrieveCheckout(sessionId)
  }
}

/** Full refund of an online payment (idempotent per reservation). */
export function refund(r: { id: string; payment: { paymentIntentId?: string } }, reason: string) {
  if (!r.payment.paymentIntentId) throw new Error(`Reservation ${r.id} has no payment intent to refund`)
  return stripe().refunds.create(
    { payment_intent: r.payment.paymentIntentId, reason: 'requested_by_customer', metadata: { app: env.STRIPE_APP, reservationId: r.id, reason } },
    { idempotencyKey: `foodnesi-refund-${r.id}` },
  )
}

/** Verifies the signature of a webhook call (raw body). */
export function webhookEvent(rawBody: Buffer, signature: string | undefined) {
  if (!env.STRIPE_WEBHOOK_SECRET) throw new ApiError(503, 'WEBHOOK_NOT_CONFIGURED', 'Stripe webhook nije podešen.')
  if (!signature) throw ApiError.badRequest('Nedostaje Stripe potpis.', 'INVALID_SIGNATURE')
  try {
    return stripe().webhooks.constructEvent(rawBody, signature, env.STRIPE_WEBHOOK_SECRET)
  } catch {
    throw ApiError.badRequest('Neispravan Stripe potpis.', 'INVALID_SIGNATURE')
  }
}

export const paymentIntentId = (session: Stripe.Checkout.Session) =>
  typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id
