import { randomBytes } from 'node:crypto'
import { Types } from 'mongoose'
import { env } from '../config/env.js'
import { getMarket, marketFor } from '../config/markets.js'
import {
  ACTIVE_RESERVATION_STATUSES,
  Business,
  LoyaltyTransaction,
  Offer,
  Reservation,
  Review,
  Reward,
  RewardRedemption,
  User,
  effectivePriceMinor,
  paymentModeOf,
  type IBusiness,
  type IReservation,
  type CollectedVia,
  type ReservationDoc,
  type DeliveryMessageKey,
  COURIER_MESSAGES,
  CUSTOMER_MESSAGES,
} from '../models/index.js'
import { ApiError } from '../utils/ApiError.js'
import { serializeReservation } from '../utils/serializers.js'
import { pickupCode, pickupCodeVariants } from '../utils/text.js'
import { runAtomically } from '../utils/transaction.js'
import type { CreateReservationInput, ReservationListQuery } from '../validators/reservation.validators.js'
import { distanceMeters, fromPoint } from '../utils/geo.js'
import { assertBusinessAccess, assertWorksAt, hasPermission, isAdmin, workplaceIds, worksAt, type Actor } from './access.service.js'
import { audit } from './audit.service.js'
import { notify } from './notification.service.js'
import { sendReservationTicket } from './ticket.service.js'
import * as promotions from './promotion.service.js'
import { loyaltyConfig, rewardPickup, welcomeDiscountPercent } from './loyalty.service.js'

/** Shown as the "promo code" of an invited friend's first bag. */
const WELCOME_CODE = 'PREPORUKA'
import { dispatchReservationEvent } from './integration.service.js'
import { quantityHeldBy } from './offer.service.js'
import { notifyIfAvailable } from './waitlist.service.js'
import * as payments from './payment.service.js'

const market = () => getMarket(env.DEFAULT_MARKET)
type BusinessWithId = IBusiness & { _id: Types.ObjectId }
type ReservationWithId = IReservation & { _id: Types.ObjectId }

const isActive = (r: IReservation) => ACTIVE_RESERVATION_STATUSES.includes(r.status)

/** Customers can cancel until the market's cutoff before pickup; the business any time while active. */
function canCancel(r: IReservation, actor: Actor, business: BusinessWithId) {
  if (!isActive(r)) return false
  // An unpaid hold can always be dropped by the customer (bags go back on sale).
  if (r.status === 'pending_payment' && r.user.toString() === actor.id) return true
  const isStaff = worksAt(business, actor)
  if (isStaff) return true
  // The courier is already on the way.
  if (r.delivery?.stage === 'on_the_way') return false
  return Date.now() < r.pickupStart.getTime() - market().cancellationCutoffMinutes * 60_000
}

export async function toDto(reservations: ReservationWithId[], actor: Actor) {
  const ids = [...new Set(reservations.map((r) => r.business.toString()))]
  const businesses = new Map((await Business.find({ _id: { $in: ids } })).map((b) => [b.id as string, b as BusinessWithId]))
  const isStaffFor = (business: BusinessWithId) => worksAt(business, actor) || hasPermission(actor, 'reservations.view')

  // Staff need the customer's name at the counter; customers never see other users.
  const staffUserIds = reservations.filter((r) => isStaffFor(businesses.get(r.business.toString())!)).map((r) => r.user)
  // Phone too: couriers call the customer at the door.
  const customers = new Map(
    (staffUserIds.length ? await User.find({ _id: { $in: staffUserIds } }).select('name phone').lean() : []).map((u) => [u._id.toString(), { name: u.name, phone: u.phone }]),
  )
  const collectedIds = reservations.filter((r) => r.status === 'collected').map((r) => r._id)
  const reviewed = new Set(
    (collectedIds.length ? await Review.find({ reservation: { $in: collectedIds } }).select('reservation').lean() : []).map((r) => r.reservation.toString()),
  )

  return reservations.map((r) => {
    const business = businesses.get(r.business.toString())!
    const customer = isStaffFor(business) ? customers.get(r.user.toString()) : undefined
    return { ...serializeReservation(r, business, canCancel(r, actor, business), customer, r.user.toString() === actor.id), reviewed: reviewed.has(r._id.toString()) }
  })
}

/** Pickup code that is unique among the business's active reservations. */
async function uniquePickupCode(businessId: Types.ObjectId) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = pickupCode()
    // Typed codes match regardless of prefix, so the 4 characters must be unique among active ones.
    const taken = await Reservation.exists({ business: businessId, code: { $in: pickupCodeVariants(code.slice(-4)) }, status: { $in: ACTIVE_RESERVATION_STATUSES } })
    if (!taken) return code
  }
  throw new ApiError(503, 'CODE_GENERATION_FAILED', 'Pokušajte ponovo.')
}

/** Explains why the atomic reservation update matched nothing. `held`: bags this customer already has from the offer. */
async function unavailableReason(offerId: string, quantity: number, held: number) {
  const offer = await Offer.findById(offerId)
  if (!offer || offer.status === 'archived') return ApiError.notFound('Ponuda nije pronađena.')
  if (offer.status !== 'active') return ApiError.conflict('Ponuda trenutno nije dostupna.', 'OFFER_UNAVAILABLE')
  if (offer.pickupEnd <= new Date()) return ApiError.conflict('Vreme preuzimanja je isteklo.', 'OFFER_EXPIRED')
  if (held > 0 && held + quantity > offer.maxPerReservation) {
    const left = Math.max(0, offer.maxPerReservation - held)
    return ApiError.conflict(
      left > 0
        ? `Iz ove ponude možeš uzeti najviše ${offer.maxPerReservation} po kupcu. Već imaš ${held}, pa možeš još ${left}.`
        : `Iz ove ponude možeš uzeti najviše ${offer.maxPerReservation} po kupcu, a već ih imaš ${held}.`,
      'PER_CUSTOMER_LIMIT',
    )
  }
  if (quantity > offer.maxPerReservation)
    return ApiError.badRequest(`Možete rezervisati najviše ${offer.maxPerReservation}.`, 'INVALID_QUANTITY')
  return ApiError.conflict(
    offer.quantityAvailable === 0 ? 'Rasprodato.' : `Dostupno je još samo ${offer.quantityAvailable}.`,
    'SOLD_OUT',
  )
}

/**
 * Reserve bags without overselling: the stock check and the decrement happen
 * in ONE conditional update (`quantityAvailable >= quantity`), so concurrent
 * requests can never push availability below zero. With transactions the
 * reservation insert commits together with the decrement; without them, a
 * failed insert triggers a compensating increment.
 */
/** Delivery details for a new reservation, or an error when this location can't deliver there. */
async function deliveryFor(offerId: string, input: CreateReservationInput['delivery']) {
  if (!input) throw ApiError.badRequest('Upiši adresu za dostavu.', 'DELIVERY_ADDRESS_REQUIRED')
  const offer = await Offer.findById(offerId).select('business').lean()
  const business = offer && (await Business.findById(offer.business).select('delivery location').lean())
  if (!business?.delivery?.enabled) throw ApiError.badRequest('Ovaj lokal trenutno ne dostavlja.', 'DELIVERY_UNAVAILABLE')
  const to = { lat: input.lat, lng: input.lng }
  const meters = distanceMeters(fromPoint(business.location), to)
  if (meters > business.delivery.radiusKm * 1000) {
    throw ApiError.badRequest(`Adresa je van zone dostave (do ${business.delivery.radiusKm} km od lokala).`, 'OUT_OF_DELIVERY_AREA')
  }
  return {
    address: input.address,
    location: { type: 'Point' as const, coordinates: [to.lng, to.lat] as [number, number] },
    note: input.note || undefined,
    feeMinor: business.delivery.feeMinor,
    freeFromMinor: business.delivery.freeFromMinor,
    distanceMeters: meters,
    stage: 'preparing' as const,
  }
}

export async function create(input: CreateReservationInput, actor: Actor) {
  const { offerId, quantity } = input
  // Checked before touching stock: zone and fee come from the location.
  const delivery = input.fulfillment === 'delivery' ? await deliveryFor(offerId, input.delivery) : null
  // Invited by a friend: first bag discounted by the platform (unless a promo code is used).
  const welcomePercent = input.promoCode ? null : await welcomeDiscountPercent(actor.id)
  // Customers prepay online unless the platform approved paying in the shop for this location.
  const offerRef = await Offer.findById(offerId).select('business').lean()
  const seller = offerRef && (await Business.findById(offerRef.business).select('payAtPickup owner').lean())
  // The owner and staff of a location can't buy its own bags: no self-made sales,
  // commission, points or reviews (and no customer notifications on the shop's phone).
  if (seller && (seller.owner.toString() === actor.id || (actor.staffOf ?? []).includes(seller._id.toString()))) {
    throw ApiError.forbidden('Ne možeš da rezervišeš kese iz svog lokala. Za probu koristi poseban nalog kupca.', 'OWN_BUSINESS')
  }
  const prepaid = !seller || paymentModeOf(seller) === 'online'
  const holdUntil = () => new Date(Date.now() + env.PAYMENT_HOLD_MINUTES * 60_000)

  const reservation = await runAtomically(async (session, onRollback) => {
    // The limit is per customer: earlier reservations of this offer count too.
    const held = await quantityHeldBy(offerId, actor.id, session)
    const offer = await Offer.findOneAndUpdate(
      {
        _id: offerId,
        status: 'active',
        pickupEnd: { $gt: new Date() },
        quantityAvailable: { $gte: quantity },
        maxPerReservation: { $gte: held + quantity },
      },
      { $inc: { quantityAvailable: -quantity, reservedCount: quantity } },
      { new: true, session },
    )
    if (!offer) throw await unavailableReason(offerId, quantity, held)
    onRollback(() => Offer.updateOne({ _id: offer._id }, { $inc: { quantityAvailable: quantity, reservedCount: -quantity } }))

    const unitPrice = effectivePriceMinor(offer)
    const subtotal = unitPrice * quantity
    // Optional promo code: validated, then counted atomically (respects maxUses).
    const promo = input.promoCode ? await promotions.resolve(input.promoCode, { businessId: offer.business, userId: actor.id, currency: offer.currency }) : null
    if (promo) {
      await promotions.consume(promo, session)
      onRollback(() => promotions.release(promo._id))
    }

    // Foodnesi Rewards: a free_bag redemption makes up to its granted bag count fully free
    // (promo codes never zero a price — see promotions.discountFor — so this bypasses it on purpose).
    let rewardDiscountMinor = 0
    if (input.rewardRedemptionId) {
      const redemption = await RewardRedemption.findOneAndUpdate(
        { _id: input.rewardRedemptionId, user: actor.id, status: 'unlocked', $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }] },
        { $set: { status: 'redeemed', redeemedAt: new Date() } },
        { new: true, session },
      )
      if (!redemption) throw ApiError.conflict('Nagrada nije dostupna za iskorišćavanje.', 'REWARD_NOT_AVAILABLE')
      onRollback(() => RewardRedemption.updateOne({ _id: redemption._id }, { $set: { status: 'unlocked' }, $unset: { redeemedAt: 1, reservation: 1 } }))
      const reward = await Reward.findById(redemption.reward).lean()
      if (!reward || reward.type !== 'free_bag') {
        throw ApiError.badRequest('Ova nagrada se ne koristi na ovaj način.', 'REWARD_NOT_APPLICABLE')
      }
      rewardDiscountMinor = Math.min(subtotal, unitPrice * reward.value)
    }

    const discountMinor =
      rewardDiscountMinor > 0
        ? rewardDiscountMinor
        : promo
          ? promotions.discountFor(promo, subtotal)
          : welcomePercent
            ? promotions.discountFor({ discountType: 'percent', value: welcomePercent }, subtotal)
            : 0

    const totalMinor = subtotal - discountMinor
    // Free from a threshold (on the bags' price after discount).
    const deliveryFeeMinor = delivery ? (delivery.freeFromMinor != null && totalMinor >= delivery.freeFromMinor ? 0 : delivery.feeMinor) : 0
    // Nothing to pay (e.g. a free reward bag) → confirmed right away, also at prepaid locations.
    const payNow = prepaid && totalMinor + deliveryFeeMinor > 0
    // Rolls the stock back right away when Stripe isn't set up, or the amount is below
    // what card payments allow (Stripe: ≈ €0.50) — a clear message instead of a failed payment page.
    if (payNow) {
      payments.assertPaymentsAvailable()
      const min = payments.minOnlineAmountMinor(offer.currency)
      if (totalMinor + deliveryFeeMinor < min) {
        throw ApiError.badRequest(
          `Iznos je premali za plaćanje karticom (najmanje ${(min / 100).toFixed(2).replace('.', ',')} ${offer.currency === 'BAM' ? 'KM' : offer.currency}). Uzmi više kesa ili izaberi drugu ponudu.`,
          'AMOUNT_TOO_SMALL',
        )
      }
    }

    const [created] = await Reservation.create(
      [
        {
          user: actor.id,
          offer: offer._id,
          business: offer.business,
          code: await uniquePickupCode(offer.business),
          quantity,
          unitPriceMinor: unitPrice,
          originalUnitPriceMinor: offer.originalPriceMinor,
          totalMinor,
          discountMinor,
          fulfillment: delivery ? 'delivery' : 'pickup',
          ...(delivery
            ? {
                delivery: {
                  address: delivery.address,
                  location: delivery.location,
                  note: delivery.note,
                  feeMinor: deliveryFeeMinor,
                  distanceMeters: delivery.distanceMeters,
                  stage: delivery.stage,
                },
              }
            : {}),
          ...(rewardDiscountMinor > 0
            ? { promoCode: 'FOODNESI-REWARD', discountFundedBy: 'platform' as const }
            : promo
              ? { promotion: promo._id, promoCode: promo.code, discountFundedBy: promo.owner ? ('partner' as const) : ('platform' as const) }
              : discountMinor > 0
                ? { promoCode: WELCOME_CODE, discountFundedBy: 'platform' as const }
                : {}),
          currency: offer.currency,
          offerTitle: offer.title,
          offerImageUrl: offer.imageUrl,
          pickupStart: offer.pickupStart,
          pickupEnd: offer.pickupEnd,
          timezone: offer.timezone,
          // Secret link to the pickup pass (used in the confirmation e-mail and "send to a friend").
          shareToken: randomBytes(18).toString('base64url'),
          // Prepaid: the bags are held until Stripe confirms the payment (webhook / return sync).
          status: payNow ? 'pending_payment' : 'confirmed',
          payment: payNow
            ? { status: 'pending', method: 'online', provider: 'stripe', amountMinor: totalMinor + deliveryFeeMinor, holdExpiresAt: holdUntil() }
            : { status: 'not_required', method: prepaid ? 'online' : 'pay_at_pickup' },
        },
      ],
      { session },
    )
    if (input.rewardRedemptionId) {
      await RewardRedemption.updateOne({ _id: input.rewardRedemptionId }, { $set: { reservation: created._id } }, { session })
    }
    return created
  })

  if (reservation.status === 'pending_payment') {
    await startCheckout(reservation, input.client)
    const [dto] = await toDto([reservation.toObject()], actor)
    return dto
  }
  const [dto] = await toDto([reservation.toObject()], actor)
  await announce(reservation)
  return dto
}

/** Opens the Stripe payment page for a held reservation; if Stripe fails, the bags go back on sale. */
async function startCheckout(reservation: ReservationDoc, client: 'web' | 'app' = 'web') {
  const business = await Business.findById(reservation.business).select('name').lean()
  const customer = await User.findById(reservation.user).select('email').lean()
  try {
    // Stripe needs ≥ 30 min; the hold ends with the payment page.
    const expiresAt = new Date(Math.max(Date.now() + 30 * 60_000 + 30_000, Date.now() + env.PAYMENT_HOLD_MINUTES * 60_000))
    const session = await payments.createCheckout(
      { ...reservation.toObject(), id: reservation.id as string },
      { businessName: business?.name ?? '', email: customer?.email, expiresAt, client },
    )
    reservation.set({ 'payment.providerReference': session.id, 'payment.checkoutUrl': session.url ?? undefined, 'payment.holdExpiresAt': expiresAt })
    await reservation.save()
  } catch (error) {
    console.error('Stripe checkout failed', error)
    await releaseUnpaid(reservation._id, 'failed')
    throw new ApiError(502, 'PAYMENT_START_FAILED', 'Plaćanje trenutno ne može da se pokrene. Pokušaj ponovo za par minuta.')
  }
}

/** Confirmation to the customer (push + ticket e-mail) and "new order" to the location's staff. */
async function announce(reservation: ReservationDoc) {
  const business = await Business.findById(reservation.business).select('owner name address collectionInstructions').lean()
  void dispatchReservationEvent('reservation.created', reservation)
  const paidOnline = reservation.payment.status === 'paid'
  // In-app + push; the e-mail is the ticket with the QR code (always sent — it's the customer's pass).
  void notify(
    [reservation.user],
    {
      type: 'reservation_confirmed',
      title: `${paidOnline ? 'Plaćeno i rezervisano' : 'Rezervisano'} · ${reservation.code}`,
      body: `${reservation.quantity} × ${reservation.offerTitle}${business ? ` (${business.name})` : ''}. ${reservation.delivery ? 'Dostava na tvoju adresu – pokaži QR kod dostavljaču.' : 'Pokaži QR kod na kasi.'}`,
      link: `/reservations/${reservation.id}`,
    },
    { email: false },
  )
  if (business) {
    const customer = await User.findById(reservation.user).select('email').lean()
    if (customer) void sendReservationTicket(customer.email, { ...reservation.toObject(), id: reservation.id }, business)
    // The owner and everyone working at this location (the phone at the counter).
    const staff = await User.find({ staffOf: business._id, deletedAt: null }).select('_id').lean()
    // E-mail only to those without working push on a phone (saves the daily mail quota).
    void notify(
      [business.owner, ...staff.map((s) => s._id)],
      {
        type: 'reservation_new',
        title: `${reservation.delivery ? 'Nova dostava' : 'Nova rezervacija'} · ${reservation.code}`,
        body: `${reservation.quantity} × ${reservation.offerTitle} (${business.name})${reservation.delivery ? ` → ${reservation.delivery.address}` : ''}${paidOnline ? ' · plaćeno online' : ''}`,
        link: '/business/orders',
      },
      { email: 'fallback' },
    )
  }
}

// ---------------------------------------------------------------------------
// Online prepayment (Stripe). The webhook and the customer's return from the
// payment page both end here; every step is status-guarded, so running twice is harmless.

/**
 * Stripe says the payment page was paid: hold → confirmed. If the hold was
 * already released (cancelled/expired), the money is refunded instead.
 */
export async function confirmPayment(reservationId: string, sessionId: string, paymentIntentId: string | undefined) {
  const updated = await Reservation.findOneAndUpdate(
    { _id: reservationId, status: 'pending_payment', 'payment.providerReference': sessionId },
    { $set: { status: 'confirmed', 'payment.status': 'paid', 'payment.paidAt': new Date(), 'payment.paymentIntentId': paymentIntentId }, $unset: { 'payment.checkoutUrl': 1 } },
    { new: true },
  )
  if (updated) {
    await announce(updated)
    return updated
  }
  const current = await Reservation.findOne({ _id: reservationId, 'payment.providerReference': sessionId })
  // Paid after the bags were released: give the money back.
  if (current && current.status === 'cancelled' && current.payment.method === 'online' && !['paid', 'refunded'].includes(current.payment.status)) {
    current.set({ 'payment.status': 'paid', 'payment.paidAt': new Date(), 'payment.paymentIntentId': paymentIntentId })
    await current.save()
    await refundOnline(current, 'paid_after_release')
    void notify([current.user], {
      type: 'reservation_cancelled',
      title: `Uplata vraćena · ${current.code}`,
      body: `Plaćanje je stiglo nakon što je rezervacija istekla, pa ti je novac vraćen na karticu. ${current.offerTitle}.`,
      link: `/reservations/${current.id}`,
    }, { email: 'fallback' })
  }
  return current
}

/** Unpaid hold ends (time ran out, payment page abandoned, or Stripe failed): bags back on sale. */
export async function releaseUnpaid(reservationId: Types.ObjectId | string, reason: 'expired' | 'failed' | 'customer') {
  const released = await runAtomically(async (session, onRollback) => {
    const updated = await Reservation.findOneAndUpdate(
      { _id: reservationId, status: 'pending_payment' },
      {
        $set: { status: 'cancelled', cancelledAt: new Date(), cancelledBy: reason === 'customer' ? 'customer' : 'system', 'payment.status': 'failed' },
        $unset: { 'payment.checkoutUrl': 1 },
      },
      { new: true, session },
    )
    if (!updated) return null
    onRollback(() => Reservation.updateOne({ _id: reservationId }, { $set: { status: 'pending_payment', 'payment.status': 'pending' }, $unset: { cancelledAt: 1, cancelledBy: 1 } }))
    await Offer.updateOne({ _id: updated.offer }, { $inc: { quantityAvailable: updated.quantity, reservedCount: -updated.quantity } }, { session })
    if (updated.promotion) await promotions.release(updated.promotion, session)
    // A free-bag reward used on an unpaid order can be used again.
    await RewardRedemption.updateOne({ reservation: updated._id, status: 'redeemed' }, { $set: { status: 'unlocked' }, $unset: { redeemedAt: 1, reservation: 1 } }, { session })
    return updated
  })
  if (released) void notifyIfAvailable(released.offer)
  return released
}

/**
 * Before releasing a hold, close its payment page. If the customer paid in the
 * meantime, the reservation is confirmed instead. Returns true when released.
 */
async function closeOrConfirm(r: ReservationDoc | ReservationWithId, reason: 'expired' | 'customer') {
  const sessionId = r.payment.providerReference
  if (sessionId) {
    const session = await payments.closeCheckout(sessionId)
    if (session.status === 'complete' && session.payment_status !== 'unpaid') {
      await confirmPayment(r._id.toString(), sessionId, payments.paymentIntentId(session))
      return false
    }
  }
  return !!(await releaseUnpaid(r._id, reason))
}

/** Customer is back from the payment page: ask Stripe directly (the webhook may be a few seconds late). */
export async function syncPayment(id: string, actor: Actor) {
  const reservation = await Reservation.findOne({ _id: id, user: actor.id })
  if (!reservation) throw ApiError.notFound('Rezervacija nije pronađena.')
  const sessionId = reservation.payment.providerReference
  if (reservation.status === 'pending_payment' && sessionId) {
    const session = await payments.retrieveCheckout(sessionId)
    if (session.status === 'complete' && session.payment_status === 'paid') await confirmPayment(reservation.id, sessionId, payments.paymentIntentId(session))
    else if (session.status === 'expired') await releaseUnpaid(reservation._id, 'expired')
  }
  return get(id, actor)
}

/** Refunds an online payment in full; failures are reported to the platform team (refund by hand in Stripe). */
async function refundOnline(r: ReservationDoc, reason: string) {
  if (r.payment.method !== 'online' || r.payment.status !== 'paid') return
  try {
    const refund = await payments.refund({ id: r.id as string, payment: r.payment }, reason)
    await Reservation.updateOne({ _id: r._id, 'payment.status': 'paid' }, { $set: { 'payment.status': 'refunded', 'payment.refundedAt': new Date(), 'payment.refundId': refund.id } })
    r.set({ 'payment.status': 'refunded', 'payment.refundedAt': new Date(), 'payment.refundId': refund.id })
  } catch (error) {
    console.error(`Refund failed for ${r.code}`, error)
    const team = await User.find({ role: { $in: ['admin', 'finance'] }, deletedAt: null }).select('_id').lean()
    void notify(
      team.map((u) => u._id),
      {
        type: 'integrity_alert',
        title: `Povrat novca nije uspeo · ${r.code}`,
        body: `Vrati ${(((r.payment.amountMinor ?? r.totalMinor) / 100).toFixed(2))} ${r.currency} ručno u Stripe-u (rezervacija ${r.id}).`,
        link: '/admin?tab=reservations',
      },
      { email: true },
    )
  }
}

/** Stripe refunded the payment (e.g. from the Stripe Dashboard): mirror it. */
export async function markRefunded(paymentIntentId: string, refundId?: string) {
  await Reservation.updateOne(
    { 'payment.paymentIntentId': paymentIntentId, 'payment.status': 'paid' },
    { $set: { 'payment.status': 'refunded', 'payment.refundedAt': new Date(), ...(refundId ? { 'payment.refundId': refundId } : {}) } },
  )
}

export async function list(query: ReservationListQuery, actor: Actor) {
  const filter: Record<string, unknown> = {}
  if (query.businessId) {
    await assertWorksAt(query.businessId, actor)
    filter.business = query.businessId
  } else {
    filter.user = actor.id
  }

  let sort: Record<string, 1 | -1> = { pickupStart: -1 }
  if (query.scope === 'upcoming') {
    filter.status = { $in: ACTIVE_RESERVATION_STATUSES }
    sort = { pickupStart: 1 }
  } else if (query.scope === 'history') {
    filter.status = { $nin: ACTIVE_RESERVATION_STATUSES }
  }

  const [items, total] = await Promise.all([
    Reservation.find(filter).sort(sort).skip((query.page - 1) * query.limit).limit(query.limit).lean(),
    Reservation.countDocuments(filter),
  ])
  return { items: await toDto(items, actor), meta: { page: query.page, limit: query.limit, total } }
}

/** Customer who made it, the business owner, or an admin. Others get 404 (no existence leak). */
async function loadAuthorized(id: string, actor: Actor): Promise<{ reservation: ReservationDoc; isStaff: boolean }> {
  const reservation = await Reservation.findById(id)
  if (!reservation) throw ApiError.notFound('Rezervacija nije pronađena.')
  // Staff rights come from the location, also when the same account is the customer
  // (older self-reservations): the shop can still hand the bag over.
  const business = await Business.findById(reservation.business)
  const isStaff = !!business && worksAt(business, actor)
  if (reservation.user.toString() === actor.id) return { reservation, isStaff }
  if (!isStaff) throw ApiError.notFound('Rezervacija nije pronađena.')
  return { reservation, isStaff }
}

export async function get(id: string, actor: Actor) {
  const { reservation } = await loadAuthorized(id, actor)
  const [dto] = await toDto([reservation.toObject()], actor)
  return dto
}

export async function cancel(id: string, actor: Actor) {
  let { reservation, isStaff } = await loadAuthorized(id, actor)
  // Unpaid hold: close the payment page and put the bags back. If it was paid
  // in the meantime, it is a normal (refunded) cancellation below.
  if (reservation.status === 'pending_payment') {
    const isOwner = reservation.user.toString() === actor.id
    if (!isOwner && !isStaff) throw ApiError.conflict('Rezervacija se više ne može otkazati.', 'CANCELLATION_NOT_ALLOWED')
    if (await closeOrConfirm(reservation, 'customer')) return get(id, actor)
    ;({ reservation, isStaff } = await loadAuthorized(id, actor))
  }
  const business = await Business.findById(reservation.business)
  if (!business || !canCancel(reservation, actor, business)) {
    throw ApiError.conflict('Rezervacija se više ne može otkazati.', 'CANCELLATION_NOT_ALLOWED')
  }

  const cancelled = await runAtomically(async (session, onRollback) => {
    // Status guard makes cancellation idempotent: stock is restored exactly once.
    const updated = await Reservation.findOneAndUpdate(
      { _id: reservation._id, status: { $in: ACTIVE_RESERVATION_STATUSES } },
      { $set: { status: 'cancelled', cancelledAt: new Date(), cancelledBy: isStaff && reservation.user.toString() !== actor.id ? 'business' : 'customer' } },
      { new: true, session },
    )
    if (!updated) throw ApiError.conflict('Rezervacija je već otkazana ili završena.', 'CANCELLATION_NOT_ALLOWED')
    onRollback(() => Reservation.updateOne({ _id: reservation._id }, { $set: { status: reservation.status }, $unset: { cancelledAt: 1, cancelledBy: 1 } }))

    await Offer.updateOne(
      { _id: reservation.offer },
      { $inc: { quantityAvailable: reservation.quantity, reservedCount: -reservation.quantity } },
      { session },
    )
    // A cancelled reservation gives the promo code use back.
    if (updated.promotion) await promotions.release(updated.promotion, session)
    return updated
  })
  // Prepaid online: the full amount goes back to the card.
  await refundOnline(cancelled, cancelled.cancelledBy === 'business' ? 'cancelled_by_business' : 'cancelled_by_customer')

  if (cancelled.cancelledBy === 'business') void flagArrivals([cancelled._id], 'arrived_cancelled')
  if (cancelled.cancelledBy === 'business') {
    void notify([cancelled.user], {
      type: 'reservation_cancelled',
      title: `${business.name} je otkazao rezervaciju`,
      body: `${cancelled.quantity} × ${cancelled.offerTitle}. ${cancelled.payment.status === 'refunded' ? 'Novac ti je vraćen na karticu (vidljiv za 5–10 dana). ' : ''}Izvini zbog neprijatnosti.`,
      link: `/reservations/${cancelled.id}`,
    }, { email: 'fallback' })
  } else {
    void notify(
      [business.owner],
      {
        type: 'reservation_cancelled',
        title: `Otkazana rezervacija · ${cancelled.code}`,
        body: `${cancelled.quantity} × ${cancelled.offerTitle} se vraća na stanje.`,
        link: '/business/orders',
      },
      { email: 'fallback' },
    )
  }
  void notifyIfAvailable(cancelled.offer)
  void dispatchReservationEvent('reservation.cancelled', cancelled)

  const [dto] = await toDto([cancelled.toObject()], actor)
  return dto
}

/**
 * Hand-over at the counter. Status-guarded, so scanning the same code twice
 * can't collect twice. "Pay at pickup" reservations are recorded as paid.
 */
async function markCollected(reservation: ReservationDoc, actor: Actor, via: CollectedVia) {
  // Same default as the monthly statement (statement.service).
  const business = await Business.findById(reservation.business).select('commissionRate address.countryCode').lean()
  const commissionRate = business?.commissionRate ?? marketFor(business?.address.countryCode).commissionRate
  const updated = await Reservation.findOneAndUpdate(
    { _id: reservation._id, status: 'confirmed' },
    {
      $set: {
        status: 'collected',
        collectedAt: new Date(),
        collectedVia: via,
        commissionRate,
        ...(reservation.payment.method === 'pay_at_pickup' ? { 'payment.status': 'paid' } : {}),
        // Delivered at the door: the courier's position is no longer shared.
        ...(reservation.delivery ? { 'delivery.stage': 'delivered', 'delivery.deliveredAt': new Date() } : {}),
      },
      ...(reservation.delivery ? { $unset: { 'delivery.courierLocation': 1 } } : {}),
    },
    { new: true },
  )
  if (!updated) throw collectError(await Reservation.findById(reservation._id))
  await rewardPickup(updated.user, updated.quantity, updated._id)
  void dispatchReservationEvent('reservation.collected', updated)
  void notify([updated.user], {
    type: 'reservation_collected',
    title: updated.delivery ? 'Dostavljeno – prijatno!' : 'Preuzeto – prijatno!',
    body: `${updated.offerTitle}. Kako ti se dopalo? Ostavi ocenu.`,
    link: `/reservations/${updated.id}`,
  })
  const [dto] = await toDto([updated.toObject()], actor)
  return dto
}

function collectError(r: IReservation | null) {
  switch (r?.status) {
    case 'collected':
      return ApiError.conflict('Ova rezervacija je već preuzeta.', 'ALREADY_COLLECTED')
    case 'cancelled':
      return ApiError.conflict('Ova rezervacija je otkazana.', 'RESERVATION_CANCELLED')
    case 'expired':
      return ApiError.conflict('Ova rezervacija je istekla.', 'RESERVATION_EXPIRED')
    case 'pending_payment':
      return ApiError.conflict('Rezervacija još nije plaćena.', 'PAYMENT_PENDING')
    default:
      return ApiError.notFound('Rezervacija nije pronađena.')
  }
}

/** Business marks a reservation as handed over (from its reservation list). */
export async function collect(id: string, actor: Actor) {
  const { reservation, isStaff } = await loadAuthorized(id, actor)
  if (!isStaff) throw ApiError.forbidden('Samo partner može potvrditi preuzimanje.')
  return markCollected(reservation, actor, 'list')
}

/**
 * Scan-to-collect. `reservationId` comes from the QR code (exact match);
 * typing only the short code is the fallback. Lookups are limited to the
 * caller's own businesses, so a code from another shop is simply "not found".
 */
export async function collectByCode(input: { code: string; reservationId?: string; via?: 'qr' | 'code' }, actor: Actor) {
  const filter: Record<string, unknown> = { code: { $in: pickupCodeVariants(input.code) } }
  if (input.reservationId) filter._id = input.reservationId
  if (!isAdmin(actor)) filter.business = { $in: await workplaceIds(actor) }

  const matches = await Reservation.find(filter).sort({ pickupStart: -1 }).limit(10)
  if (matches.length === 0) throw ApiError.notFound('Kod nije pronađen u vašim lokalima.', 'CODE_NOT_FOUND')
  const collectable = matches.filter((r) => r.status === 'confirmed')
  if (collectable.length > 1) throw ApiError.conflict('Više rezervacija ima isti kod. Skenirajte QR kod.', 'AMBIGUOUS_CODE')
  if (collectable.length === 0) throw collectError(matches[0])
  return markCollected(collectable[0], actor, input.via ?? (input.reservationId ? 'qr' : 'code'))
}

export type ScanVerdict =
  | 'valid'
  | 'early'
  | 'late'
  | 'already_collected'
  | 'cancelled'
  | 'expired'
  | 'not_paid'
  | 'not_found'
  | 'other_location'
  | 'ambiguous'

/**
 * Counter check of a scanned/typed code WITHOUT handing the bag over: is it
 * valid here and now, and if not, why. Never throws for a bad code — the
 * answer is the verdict. `early`/`late` can still be handed over.
 */
export async function verifyCode(input: { code: string; reservationId?: string }, actor: Actor) {
  const filter: Record<string, unknown> = { code: { $in: pickupCodeVariants(input.code) } }
  if (input.reservationId) filter._id = input.reservationId
  const found = await Reservation.find(filter).sort({ pickupStart: -1 }).limit(20)
  if (!found.length) return { verdict: 'not_found' as ScanVerdict }

  const mine = isAdmin(actor) ? null : new Set(await workplaceIds(actor))
  const here = mine ? found.filter((r) => mine.has(r.business.toString())) : found
  if (!here.length) {
    // Another location of the same partner: say which one; otherwise reveal nothing.
    const other = await Business.findById(found[0].business).select('name owner').lean()
    const myOwners = mine ? await Business.distinct('owner', { _id: { $in: [...mine] } }) : []
    const sameOwner = !!other && myOwners.some((o) => o.toString() === other.owner.toString())
    return { verdict: 'other_location' as ScanVerdict, businessName: sameOwner ? other!.name : undefined }
  }

  const open = here.filter((r) => r.status === 'confirmed')
  if (!input.reservationId && open.length > 1) return { verdict: 'ambiguous' as ScanVerdict }
  const r = open[0] ?? here[0]
  const now = Date.now()
  const verdict: ScanVerdict =
    r.status === 'collected'
      ? 'already_collected'
      : r.status === 'cancelled'
        ? 'cancelled'
        : r.status === 'expired'
          ? 'expired'
          : r.status === 'pending_payment'
            ? 'not_paid'
            : now < r.pickupStart.getTime()
              ? 'early'
              : now > r.pickupEnd.getTime()
                ? 'late'
                : 'valid'
  const [reservation] = await toDto([r.toObject()], actor)
  return { verdict, reservation }
}

/** Partner "Narudžbine": all reservations at the partner's locations for one local day. */
export async function listForPartner(actor: Actor, query: { start: Date; end: Date; status?: string; businessId?: string }) {
  const businessIds = query.businessId ? [(await assertWorksAt(query.businessId, actor))._id.toString()] : await workplaceIds(actor)
  const filter: Record<string, unknown> = {
    business: { $in: businessIds },
    pickupStart: { $gte: query.start, $lt: query.end },
  }
  // Unpaid holds aren't orders yet: the partner sees them once paid.
  if (query.status === 'active') filter.status = 'confirmed'
  else if (query.status) filter.status = query.status
  else filter.status = { $ne: 'pending_payment' }
  // Abandoned payments (never paid) aren't the partner's business either.
  filter['payment.status'] = { $ne: 'failed' }
  const items = await Reservation.find(filter).sort({ pickupStart: 1, createdAt: 1 }).limit(500).lean()
  return toDto(items, actor)
}

// ---------------------------------------------------------------------------
// Own delivery: a staff member takes the order, their phone shares its position.

async function loadDelivery(id: string, actor: Actor) {
  const { reservation, isStaff } = await loadAuthorized(id, actor)
  if (!isStaff) throw ApiError.forbidden('Samo osoblje lokala može da dostavlja.')
  if (!reservation.delivery) throw ApiError.badRequest('Ova rezervacija nije za dostavu.', 'NOT_DELIVERY')
  if (reservation.status !== 'confirmed') throw collectError(reservation)
  return reservation
}

/** "Krećem": this staff member becomes the courier; the customer gets a push with the tracking link. */
export async function startDelivery(id: string, actor: Actor) {
  const reservation = await loadDelivery(id, actor)
  const courier = await User.findById(actor.id).select('name').lean()
  const firstStart = reservation.delivery!.stage !== 'on_the_way'
  reservation.set({
    'delivery.stage': 'on_the_way',
    'delivery.courier': actor.id,
    'delivery.courierName': courier?.name.split(/\s+/)[0],
    'delivery.startedAt': reservation.delivery!.startedAt ?? new Date(),
  })
  await reservation.save()
  if (firstStart) {
    const business = await Business.findById(reservation.business).select('name').lean()
    void notify([reservation.user], {
      type: 'delivery_started',
      title: 'Dostava je krenula',
      body: `${reservation.offerTitle}${business ? ` (${business.name})` : ''} stiže. Prati dostavljača na mapi.`,
      link: `/reservations/${reservation.id}`,
    })
  }
  const [dto] = await toDto([reservation.toObject()], actor)
  return dto
}

/** Courier: "Stigao sam" — the customer gets a push to come to the door. */
export async function courierArrived(id: string, actor: Actor) {
  const reservation = await loadDelivery(id, actor)
  if (reservation.delivery!.stage !== 'on_the_way') throw ApiError.conflict('Prvo pokreni dostavu.', 'DELIVERY_NOT_STARTED')
  const first = !reservation.delivery!.arrivedAt
  reservation.set('delivery.arrivedAt', new Date())
  await reservation.save()
  if (first) {
    void notify([reservation.user], {
      type: 'delivery_arrived',
      title: 'Dostavljač je stigao',
      body: `${reservation.delivery!.courierName ?? 'Dostavljač'} je ispred. Pripremi QR kod ${reservation.code}.`,
      link: `/reservations/${reservation.id}`,
    })
  }
  const [dto] = await toDto([reservation.toObject()], actor)
  return dto
}

const MESSAGE_TEXT: Record<DeliveryMessageKey, string> = {
  late_10: 'Kasnim oko 10 minuta.',
  cant_find: 'Ne mogu da nađem ulaz – izađi ili me pozovi.',
  calling: 'Zovem te.',
  coming_down: 'Silazim!',
  wait_5: 'Sačekaj me 5 minuta, molim te.',
  call_me: 'Pozovi me kad stigneš.',
}

/** Quick message between courier and customer (preset texts only). */
export async function deliveryMessage(id: string, key: DeliveryMessageKey, actor: Actor) {
  const { reservation, isStaff } = await loadAuthorized(id, actor)
  const d = reservation.delivery
  if (!d || reservation.status !== 'confirmed' || d.stage !== 'on_the_way') throw ApiError.conflict('Dostava nije u toku.', 'DELIVERY_NOT_ACTIVE')
  const fromCustomer = reservation.user.toString() === actor.id
  const allowed: readonly string[] = fromCustomer ? CUSTOMER_MESSAGES : COURIER_MESSAGES
  if (!allowed.includes(key) || (!fromCustomer && !isStaff)) throw ApiError.badRequest('Ova poruka nije dostupna.', 'INVALID_MESSAGE')
  if (d.messages.length >= 30) throw ApiError.conflict('Previše poruka – pozovi telefonom.', 'TOO_MANY_MESSAGES')
  reservation.delivery!.messages.push({ from: fromCustomer ? 'customer' : 'courier', key, at: new Date() })
  await reservation.save()
  const to = fromCustomer ? (d.courier ? [d.courier] : []) : [reservation.user]
  void notify(to, {
    type: 'delivery_message',
    title: fromCustomer ? `Kupac · ${reservation.code}` : `${d.courierName ?? 'Dostavljač'} · dostava`,
    body: MESSAGE_TEXT[key],
    link: fromCustomer ? `/business/deliveries/${reservation.id}` : `/reservations/${reservation.id}`,
  }, { email: false })
  const [dto] = await toDto([reservation.toObject()], actor)
  return dto
}

/** Courier's phone reports where it is (every few seconds while delivering). */
export async function updateCourierLocation(id: string, point: { lat: number; lng: number; heading?: number | null }, actor: Actor) {
  const updated = await Reservation.updateOne(
    { _id: id, status: 'confirmed', 'delivery.stage': 'on_the_way', 'delivery.courier': actor.id },
    { $set: { 'delivery.courierLocation': { lat: point.lat, lng: point.lng, heading: point.heading ?? undefined, at: new Date() } } },
  )
  if (!updated.matchedCount) {
    // Delivered, cancelled, or another staff member took over: the phone stops sending.
    throw ApiError.conflict('Dostava više nije aktivna za tebe.', 'DELIVERY_NOT_ACTIVE')
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// "Send to a friend": a secret link with the pickup pass (QR + code).

/** Create (or return) the share link token for the customer's reservation. */
export async function share(id: string, actor: Actor) {
  const reservation = await Reservation.findOne({ _id: id, user: actor.id })
  if (!reservation) throw ApiError.notFound('Rezervacija nije pronađena.')
  if (!ACTIVE_RESERVATION_STATUSES.includes(reservation.status)) throw ApiError.conflict('Rezervacija više nije aktivna.', 'NOT_ACTIVE')
  if (reservation.status === 'pending_payment') throw ApiError.conflict('Rezervacija još nije plaćena.', 'PAYMENT_PENDING')
  if (!reservation.shareToken) {
    reservation.shareToken = randomBytes(18).toString('base64url')
    await reservation.save()
  }
  return { token: reservation.shareToken }
}

/** Public pickup pass behind the share link — only what's needed at the counter. */
export async function sharedPass(token: string) {
  const reservation = await Reservation.findOne({ shareToken: token })
  if (!reservation) throw ApiError.notFound('Link nije važeći.')
  const business = await Business.findById(reservation.business)
  if (!business) throw ApiError.notFound('Link nije važeći.')
  return {
    reservationId: reservation.id,
    code: reservation.code,
    status: reservation.status,
    quantity: reservation.quantity,
    offerTitle: reservation.offerTitle,
    totalMinor: reservation.totalMinor,
    currency: reservation.currency,
    pickupStart: reservation.pickupStart.toISOString(),
    pickupEnd: reservation.pickupEnd.toISOString(),
    timezone: reservation.timezone,
    business: {
      id: business.id,
      name: business.name,
      address: business.address,
      location: { lat: business.location.coordinates[1], lng: business.location.coordinates[0] },
      collectionInstructions: business.collectionInstructions,
      logoUrl: business.logoUrl,
    },
  }
}

// ---------------------------------------------------------------------------
// Arrival check: the customer's phone at the shop during the pickup window.

/** "At the shop": within 50 m, plus up to 50 m of the phone's own GPS uncertainty. */
const NEAR_M = 50
const MAX_ACCURACY_BONUS_M = 50
/** Arrival counts this long before/after the pickup window. */
const PRESENCE_MARGIN_MS = 15 * 60_000

export async function recordPresence(id: string, point: { lat: number; lng: number; accuracy: number }, actor: Actor) {
  const reservation = await Reservation.findOne({ _id: id, user: actor.id })
  if (!reservation) throw ApiError.notFound('Rezervacija nije pronađena.')
  const now = Date.now()
  const inWindow = now >= reservation.pickupStart.getTime() - PRESENCE_MARGIN_MS && now <= reservation.pickupEnd.getTime() + PRESENCE_MARGIN_MS
  if (reservation.status !== 'confirmed' || reservation.delivery || !inWindow) return { near: false, recorded: false }
  const business = await Business.findById(reservation.business).select('location').lean()
  if (!business) return { near: false, recorded: false }
  const distance = distanceMeters(fromPoint(business.location), point)
  const near = distance <= NEAR_M + Math.min(point.accuracy, MAX_ACCURACY_BONUS_M)
  if (!near) return { near: false, recorded: false, distanceMeters: Math.round(distance) }
  const at = new Date()
  const p = reservation.presence
  reservation.set('presence', {
    firstAt: p?.firstAt ?? at,
    lastAt: at,
    minDistanceMeters: Math.min(p?.minDistanceMeters ?? Infinity, distance),
    // Accuracy of the closest reading.
    accuracyMeters: !p || distance < p.minDistanceMeters ? point.accuracy : p.accuracyMeters,
    pings: (p?.pings ?? 0) + 1,
  })
  await reservation.save()
  return { near: true, recorded: true, distanceMeters: Math.round(distance), firstAt: reservation.presence!.firstAt.toISOString() }
}

/**
 * Integrity warnings: the customer was at the shop, yet the bag wasn't
 * recorded (expired) or the partner cancelled it. The platform team is told.
 */
async function flagArrivals(ids: Types.ObjectId[], kind: 'arrived_not_scanned' | 'arrived_cancelled') {
  if (!ids.length) return
  const at = new Date()
  const flagged = await Reservation.find({ _id: { $in: ids }, 'presence.firstAt': { $exists: true }, integrityAlert: { $exists: false } }).lean()
  if (!flagged.length) return
  await Reservation.updateMany({ _id: { $in: flagged.map((r) => r._id) }, integrityAlert: { $exists: false } }, { $set: { integrityAlert: { kind, at } } })
  const names = new Map((await Business.find({ _id: { $in: flagged.map((r) => r.business) } }).select('name').lean()).map((b) => [b._id.toString(), b.name]))
  const team = await User.find({ role: { $in: ['admin', 'operations'] }, deletedAt: null }).select('_id').lean()
  for (const r of flagged) {
    void notify(
      team.map((u) => u._id),
      {
        type: 'integrity_alert',
        title: `${kind === 'arrived_cancelled' ? 'Otkazano, a kupac je bio u lokalu' : 'Kupac bio u lokalu, nije skenirano'} · ${r.code}`,
        body: `${names.get(r.business.toString()) ?? ''}: ${r.quantity} × ${r.offerTitle}. Kupac je bio ~${Math.round(r.presence!.minDistanceMeters)} m od lokala.`,
        link: '/admin?tab=integrity',
      },
      { email: false },
    )
  }
}

/** Platform: latest arrival warnings with the evidence. */
export async function integrityAlerts(actor: Actor, limit = 100) {
  const rows = await Reservation.find({ integrityAlert: { $exists: true } }).sort({ 'integrityAlert.at': -1 }).limit(limit).lean()
  return toDto(rows, actor)
}

/** Housekeeping: mark unclaimed reservations as expired. Run periodically. */
/** Housekeeping: release bags held for payments that never came (page closed / time ran out). */
export async function releaseExpiredHolds(now = new Date()) {
  const due = await Reservation.find({ status: 'pending_payment', 'payment.holdExpiresAt': { $lt: now } }).limit(200)
  let released = 0
  for (const r of due) {
    try {
      if (await closeOrConfirm(r, 'expired')) released++
    } catch (error) {
      console.error(`Releasing unpaid hold ${r.code} failed`, error)
    }
  }
  return released
}

export async function expireStale(now = new Date()) {
  const cutoff = new Date(now.getTime() - market().expiryGraceMinutes * 60_000)
  // A delivery that is on its way is not "unclaimed".
  const due = await Reservation.find({ status: 'confirmed', pickupEnd: { $lt: cutoff }, 'delivery.stage': { $ne: 'on_the_way' } }).select('_id').lean()
  if (!due.length) return 0
  const ids = due.map((r) => r._id)
  const result = await Reservation.updateMany(
    { _id: { $in: ids }, status: 'confirmed' },
    { $set: { status: 'expired', 'pickupCheck.askedAt': now } },
  )
  // Customer was at the shop but nothing was recorded → integrity warning.
  await flagArrivals(ids, 'arrived_not_scanned')
  // Ask each customer whether they actually got the bag (see answerPickupCheck).
  const expired = await Reservation.find({ _id: { $in: ids }, status: 'expired', 'pickupCheck.askedAt': now }).lean()
  const names = new Map((await Business.find({ _id: { $in: expired.map((r) => r.business) } }).select('name').lean()).map((b) => [b._id.toString(), b.name]))
  for (const r of expired) {
    void notify(
      [r.user],
      {
        type: 'pickup_check',
        title: 'Da li si preuzeo/la kesu?',
        body: `${r.offerTitle} · ${names.get(r.business.toString()) ?? ''}. Ako jesi, potvrdi i dobij bodove za spašenu kesu.`,
        link: `/reservations/${r._id.toString()}`,
      },
      { email: 'fallback' },
    )
  }
  return result.modifiedCount
}

// ---------------------------------------------------------------------------
// Pickup integrity: the customer confirms pickups the partner didn't scan.

/** Customers can answer this long after the pickup window ended. */
const PICKUP_CHECK_DAYS = 7
/** Partners can dispute a customer-confirmed pickup this long after it. */
const DISPUTE_DAYS = 14

/**
 * The customer's answer to "Did you pick it up?" for an expired reservation.
 * "Yes" turns it into a pickup (commission, points, review) marked as
 * confirmed by the customer, and tells the partner it should have been scanned.
 */
export async function answerPickupCheck(id: string, answer: 'collected' | 'not_collected', actor: Actor) {
  const reservation = await Reservation.findOne({ _id: id, user: actor.id })
  if (!reservation) throw ApiError.notFound('Rezervacija nije pronađena.')
  if (reservation.pickupCheck?.answer) throw ApiError.conflict('Već si odgovorio/la.', 'ALREADY_ANSWERED')
  if (reservation.status !== 'expired') throw ApiError.conflict('Ova rezervacija nije označena kao nepreuzeta.', 'NOT_EXPIRED')
  if (Date.now() - reservation.pickupEnd.getTime() > PICKUP_CHECK_DAYS * 86_400_000) throw ApiError.conflict('Rok za potvrdu je istekao.', 'TOO_LATE')

  const now = new Date()
  if (answer === 'not_collected') {
    reservation.set({ 'pickupCheck.answer': 'not_collected', 'pickupCheck.answeredAt': now })
    await reservation.save()
    const [dto] = await toDto([reservation.toObject()], actor)
    return dto
  }

  const business = await Business.findById(reservation.business).select('owner name commissionRate address.countryCode').lean()
  const commissionRate = business?.commissionRate ?? marketFor(business?.address.countryCode).commissionRate
  const updated = await Reservation.findOneAndUpdate(
    { _id: reservation._id, status: 'expired', 'pickupCheck.answer': { $exists: false } },
    {
      $set: {
        status: 'collected',
        // Counted in the month of the pickup window, not of the answer.
        collectedAt: reservation.pickupEnd,
        collectedVia: 'customer',
        commissionRate,
        'pickupCheck.answer': 'collected',
        'pickupCheck.answeredAt': now,
        ...(reservation.payment.method === 'pay_at_pickup' ? { 'payment.status': 'paid' } : {}),
      },
    },
    { new: true },
  )
  if (!updated) throw ApiError.conflict('Već si odgovorio/la.', 'ALREADY_ANSWERED')
  await rewardPickup(updated.user, updated.quantity, updated._id)
  void dispatchReservationEvent('reservation.collected', updated)
  if (business) {
    void notify([business.owner], {
      type: 'pickup_confirmed_by_customer',
      title: `Kupac je potvrdio preuzimanje · ${updated.code}`,
      body: `${updated.quantity} × ${updated.offerTitle} (${business.name}) nije skenirano, a kupac kaže da je preuzeto. Uračunato je u obračun – uvek skeniraj QR kod.`,
      link: '/business/pickups',
    }, { email: 'fallback' })
  }
  const [dto] = await toDto([updated.toObject()], actor)
  return dto
}

/** The partner (owner) says a customer-confirmed pickup didn't happen; the platform team decides. */
export async function openDispute(id: string, reason: string, actor: Actor) {
  const reservation = await Reservation.findById(id)
  if (!reservation) throw ApiError.notFound('Rezervacija nije pronađena.')
  const business = await assertBusinessAccess(reservation.business, actor)
  if (reservation.collectedVia !== 'customer' || reservation.status !== 'collected') {
    throw ApiError.conflict('Osporiti se može samo preuzimanje koje je potvrdio kupac.', 'NOT_DISPUTABLE')
  }
  if (reservation.dispute) throw ApiError.conflict('Ovo preuzimanje je već osporeno.', 'ALREADY_DISPUTED')
  if (Date.now() - (reservation.pickupCheck?.answeredAt ?? reservation.pickupEnd).getTime() > DISPUTE_DAYS * 86_400_000) {
    throw ApiError.conflict('Rok za osporavanje je istekao.', 'TOO_LATE')
  }
  reservation.dispute = { status: 'open', reason, openedAt: new Date(), openedBy: new Types.ObjectId(actor.id) }
  await reservation.save()
  const team = await User.find({ role: { $in: ['admin', 'operations'] }, deletedAt: null }).select('_id').lean()
  void notify(
    team.map((u) => u._id),
    { type: 'pickup_dispute', title: `Osporeno preuzimanje · ${reservation.code}`, body: `${business.name}: ${reason}`, link: '/admin?tab=integrity' },
    { email: false },
  )
  const [dto] = await toDto([reservation.toObject()], actor)
  return dto
}

/**
 * Platform decision on a dispute. Upheld → back to "not collected" (no
 * commission; the customer's points for it are taken back). Rejected → stays
 * a pickup.
 */
export async function resolveDispute(id: string, decision: 'upheld' | 'rejected', note: string | undefined, actor: Actor) {
  const reservation = await Reservation.findOne({ _id: id, 'dispute.status': 'open' })
  if (!reservation) throw ApiError.notFound('Otvoren spor nije pronađen.')
  const now = new Date()
  reservation.set({ 'dispute.status': decision, 'dispute.resolvedAt': now, 'dispute.resolvedBy': actor.id, 'dispute.note': note })
  if (decision === 'upheld') {
    reservation.set({ status: 'expired', collectedAt: undefined, commissionRate: undefined })
    const lostPoints = reservation.quantity * (await loyaltyConfig()).pointsPerBag
    const reverted = await User.findOneAndUpdate(
      { _id: reservation.user },
      [{ $set: { points: { $max: [0, { $subtract: ['$points', lostPoints] }] }, totalVerifiedPickups: { $max: [0, { $subtract: ['$totalVerifiedPickups', reservation.quantity] }] } } }],
      { new: true },
    ).select('points').lean()
    // Already-unlocked/redeemed rewards are not clawed back — only the raw counters move.
    if (reverted) {
      await LoyaltyTransaction.create({
        user: reservation.user,
        kind: 'dispute_reversal',
        points: -lostPoints,
        pickupDelta: -reservation.quantity,
        reservation: reservation._id,
        balanceAfter: reverted.points,
      }).catch((error) => {
        if ((error as { code?: number })?.code !== 11000) console.error('Dispute reversal ledger write failed', error)
      })
    }
  }
  await reservation.save()
  const business = await Business.findById(reservation.business).select('owner name').lean()
  if (business) {
    void notify([business.owner], {
      type: 'pickup_dispute',
      title: decision === 'upheld' ? `Spor prihvaćen · ${reservation.code}` : `Spor odbijen · ${reservation.code}`,
      body: decision === 'upheld' ? 'Rezervacija se vodi kao nepreuzeta i ne ulazi u obračun.' : `Preuzimanje ostaje u obračunu.${note ? ` ${note}` : ''}`,
      link: '/business/pickups',
    }, { email: 'fallback' })
  }
  void audit(actor, {
    action: `dispute.${decision}`,
    targetType: 'business',
    targetId: reservation.business,
    summary: `${decision === 'upheld' ? 'Prihvaćen' : 'Odbijen'} spor ${reservation.code}${business ? ` (${business.name})` : ''}`,
  })
  const [dto] = await toDto([reservation.toObject()], actor)
  return dto
}
