import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetTestDb, startTestDb, stopTestDb } from '../test/db.js'
import { makeCustomer, makeOffer, makePartner } from '../test/fixtures.js'
import { Offer, Reservation, User } from '../models/index.js'
import * as payments from './payment.service.js'
import * as reservationService from './reservation.service.js'
import { cardPayments } from './admin.service.js'
import { monthOf, partnerStatement } from './statement.service.js'

// Stripe is never called in tests: the payment service is replaced by fakes.
vi.mock('./payment.service.js', () => ({
  paymentsConfigured: () => true,
  assertPaymentsAvailable: vi.fn(),
  minOnlineAmountMinor: (currency: string) => ({ EUR: 50, BAM: 100, RSD: 6000 })[currency] ?? 50,
  createCheckout: vi.fn(async (r: { id: string }) => ({ id: `cs_test_${r.id}`, url: `https://checkout.stripe.test/${r.id}` })),
  retrieveCheckout: vi.fn(),
  closeCheckout: vi.fn(async (id: string) => ({ id, status: 'expired', payment_status: 'unpaid' })),
  refund: vi.fn(async () => ({ id: 're_test_1' })),
  webhookEvent: vi.fn(),
  paymentIntentId: (s: { payment_intent?: string }) => s.payment_intent,
}))

const stock = async (offerId: string) => (await Offer.findById(offerId).lean())!.quantityAvailable

async function onlineSetup() {
  const customer = await makeCustomer()
  const partner = await makePartner({ payment: 'online' })
  const offer = await makeOffer(partner.business)
  return { customer, partner, offer }
}

describe('online prepayment (Stripe)', () => {
  beforeAll(startTestDb, 60_000)
  beforeEach(() => vi.clearAllMocks())
  afterEach(resetTestDb)
  afterAll(stopTestDb)

  it('holds the bags as pending_payment and hands back the payment page', async () => {
    const { customer, partner, offer } = await onlineSetup()
    const r = await reservationService.create({ offerId: offer.id, quantity: 2, fulfillment: 'pickup' }, customer.actor)

    expect(r.status).toBe('pending_payment')
    expect(r.payment).toMatchObject({ status: 'pending', method: 'online', amountMinor: 60000, checkoutUrl: `https://checkout.stripe.test/${r.id}` })
    expect(r.amountDueMinor).toBe(0)
    expect(await stock(offer.id)).toBe(8)
    // Not an order for the partner yet, and the code can't be handed over.
    const today = { start: new Date(Date.now() - 86_400_000), end: new Date(Date.now() + 86_400_000) }
    expect(await reservationService.listForPartner(partner.actor, today)).toHaveLength(0)
    await expect(reservationService.collectByCode({ code: r.code.slice(-4) }, partner.actor)).rejects.toMatchObject({ code: 'PAYMENT_PENDING' })
  })

  it('confirms once Stripe reports the payment (idempotent)', async () => {
    const { customer, partner, offer } = await onlineSetup()
    const r = await reservationService.create({ offerId: offer.id, quantity: 1, fulfillment: 'pickup' }, customer.actor)

    await reservationService.confirmPayment(r.id, `cs_test_${r.id}`, 'pi_1')
    await reservationService.confirmPayment(r.id, `cs_test_${r.id}`, 'pi_1')

    const saved = await Reservation.findById(r.id).lean()
    expect(saved).toMatchObject({ status: 'confirmed', payment: { status: 'paid', paymentIntentId: 'pi_1' } })
    expect(saved!.payment.checkoutUrl).toBeUndefined()
    const collected = await reservationService.collectByCode({ code: r.code.slice(-4) }, partner.actor)
    expect(collected.status).toBe('collected')
    expect(collected.payment.status).toBe('paid')
  })

  it('releases an unpaid hold after the time runs out and puts the bags back', async () => {
    const { customer, offer } = await onlineSetup()
    const r = await reservationService.create({ offerId: offer.id, quantity: 3, fulfillment: 'pickup' }, customer.actor)
    await Reservation.updateOne({ _id: r.id }, { $set: { 'payment.holdExpiresAt': new Date(Date.now() - 1000) } })

    expect(await reservationService.releaseExpiredHolds()).toBe(1)
    expect(payments.closeCheckout).toHaveBeenCalledWith(`cs_test_${r.id}`)
    expect(await Reservation.findById(r.id).lean()).toMatchObject({ status: 'cancelled', cancelledBy: 'system', payment: { status: 'failed' } })
    expect(await stock(offer.id)).toBe(10)
  })

  it('confirms instead of releasing when the customer paid at the last second', async () => {
    const { customer, offer } = await onlineSetup()
    const r = await reservationService.create({ offerId: offer.id, quantity: 1, fulfillment: 'pickup' }, customer.actor)
    await Reservation.updateOne({ _id: r.id }, { $set: { 'payment.holdExpiresAt': new Date(Date.now() - 1000) } })
    vi.mocked(payments.closeCheckout).mockResolvedValueOnce({ id: `cs_test_${r.id}`, status: 'complete', payment_status: 'paid', payment_intent: 'pi_2' } as never)

    expect(await reservationService.releaseExpiredHolds()).toBe(0)
    expect(await Reservation.findById(r.id).lean()).toMatchObject({ status: 'confirmed', payment: { status: 'paid' } })
    expect(await stock(offer.id)).toBe(9)
  })

  it('refunds a paid reservation the customer cancels in time', async () => {
    const { customer, offer } = await onlineSetup()
    await Offer.updateOne({ _id: offer.id }, { $set: { pickupStart: new Date(Date.now() + 3 * 3_600_000), pickupEnd: new Date(Date.now() + 4 * 3_600_000) } })
    const r = await reservationService.create({ offerId: offer.id, quantity: 1, fulfillment: 'pickup' }, customer.actor)
    await reservationService.confirmPayment(r.id, `cs_test_${r.id}`, 'pi_3')

    const cancelled = await reservationService.cancel(r.id, customer.actor)
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.payment.status).toBe('refunded')
    expect(payments.refund).toHaveBeenCalledTimes(1)
    expect(await stock(offer.id)).toBe(10)
  })

  it('refunds a payment that arrives after the hold was released', async () => {
    const { customer, offer } = await onlineSetup()
    const r = await reservationService.create({ offerId: offer.id, quantity: 1, fulfillment: 'pickup' }, customer.actor)
    await reservationService.releaseUnpaid(r.id, 'expired')

    await reservationService.confirmPayment(r.id, `cs_test_${r.id}`, 'pi_4')
    expect(payments.refund).toHaveBeenCalledTimes(1)
    expect(await Reservation.findById(r.id).lean()).toMatchObject({ status: 'cancelled', payment: { status: 'refunded', paymentIntentId: 'pi_4' } })
  })

  it('gives the bags back when Stripe cannot open the payment page', async () => {
    const { customer, offer } = await onlineSetup()
    vi.mocked(payments.createCheckout).mockRejectedValueOnce(new Error('stripe down'))
    await expect(reservationService.create({ offerId: offer.id, quantity: 2, fulfillment: 'pickup' }, customer.actor)).rejects.toMatchObject({ code: 'PAYMENT_START_FAILED' })
    expect(await stock(offer.id)).toBe(10)
  })

  it('owes online-paid bags to the partner in the monthly statement (minus commission)', async () => {
    const { customer, partner, offer } = await onlineSetup()
    const r = await reservationService.create({ offerId: offer.id, quantity: 2, fulfillment: 'pickup' }, customer.actor)
    await reservationService.confirmPayment(r.id, `cs_test_${r.id}`, 'pi_5')
    await reservationService.collectByCode({ code: r.code.slice(-4) }, partner.actor)

    const statement = await partnerStatement(partner.actor, monthOf(new Date(), 'Europe/Belgrade'))
    // 2 × 300 RSD paid online, 20% commission → the platform owes the partner 480 RSD.
    expect(statement).toMatchObject({ revenueMinor: 60000, commissionMinor: 12000, onlinePaidMinor: 60000, balanceMinor: -48000 })
  })

  it('gives the payment page to the customer even when they are platform staff (admin)', async () => {
    const { customer, offer } = await onlineSetup()
    await User.updateOne({ _id: customer.user._id }, { $set: { role: 'admin' } })
    const admin = { ...customer.actor, role: 'admin' } as typeof customer.actor
    const r = await reservationService.create({ offerId: offer.id, quantity: 1, fulfillment: 'pickup' }, admin)
    expect(r.payment.checkoutUrl).toBe(`https://checkout.stripe.test/${r.id}`)
    expect((await reservationService.get(r.id, admin)).payment.holdExpiresAt).toBeTruthy()
  })

  it('sends customers who pay in the iOS/Android app back into the app', async () => {
    const { customer, offer } = await onlineSetup()
    await reservationService.create({ offerId: offer.id, quantity: 1, fulfillment: 'pickup', client: 'app' }, customer.actor)
    expect(vi.mocked(payments.createCheckout).mock.calls[0][1]).toMatchObject({ client: 'app' })
  })

  it('refuses amounts below the card minimum with a clear message, and keeps the bags on sale', async () => {
    const customer = await makeCustomer()
    const partner = await makePartner({ payment: 'online' })
    const offer = await makeOffer(partner.business, { priceMinor: 5000 })
    await Offer.updateOne({ _id: offer.id }, { $set: { currency: 'RSD' } })
    await expect(reservationService.create({ offerId: offer.id, quantity: 1, fulfillment: 'pickup' }, customer.actor)).rejects.toMatchObject({ code: 'AMOUNT_TOO_SMALL' })
    expect(await stock(offer.id)).toBe(10)
    expect(payments.createCheckout).not.toHaveBeenCalled()
  })

  it("doesn't let a partner or their staff reserve their own location's bags", async () => {
    const { partner, offer } = await onlineSetup()
    await expect(reservationService.create({ offerId: offer.id, quantity: 1, fulfillment: 'pickup' }, partner.actor)).rejects.toMatchObject({ code: 'OWN_BUSINESS' })
    const staff = await makeCustomer()
    const staffActor = { ...staff.actor, role: 'staff' as const, staffOf: [partner.business.id as string] }
    await expect(reservationService.create({ offerId: offer.id, quantity: 1, fulfillment: 'pickup' }, staffActor)).rejects.toMatchObject({ code: 'OWN_BUSINESS' })
    expect(await stock(offer.id)).toBe(10)
  })

  it('lets the shop hand over a reservation its own account made earlier (before self-reservations were blocked)', async () => {
    const { partner, offer } = await onlineSetup()
    const r = await reservationService.create({ offerId: offer.id, quantity: 1, fulfillment: 'pickup' }, (await makeCustomer()).actor)
    await reservationService.confirmPayment(r.id, `cs_test_${r.id}`, 'pi_self')
    await Reservation.updateOne({ _id: r.id }, { $set: { user: partner.user._id } })
    expect((await reservationService.collect(r.id, partner.actor)).status).toBe('collected')
  })

  it('lists card payments for the super admin (test vs. live, paid vs. unpaid) with Stripe links', async () => {
    const { customer, offer } = await onlineSetup()
    const paid = await reservationService.create({ offerId: offer.id, quantity: 1, fulfillment: 'pickup' }, customer.actor)
    await reservationService.confirmPayment(paid.id, `cs_test_${paid.id}`, 'pi_hist')
    const unpaid = await reservationService.create({ offerId: offer.id, quantity: 2, fulfillment: 'pickup' }, customer.actor)

    const all = await cardPayments({ filter: 'all', live: false, limit: 50 })
    expect(all.items.map((i) => i.code).sort()).toEqual([paid.code, unpaid.code].sort())
    const row = all.items.find((i) => i.code === paid.code)!
    expect(row).toMatchObject({ live: false, paymentStatus: 'paid', amountMinor: 30000, paymentIntentId: 'pi_hist', stripeUrl: 'https://dashboard.stripe.com/test/payments/pi_hist' })
    expect((await cardPayments({ filter: 'unpaid', live: false, limit: 50 })).items.map((i) => i.code)).toEqual([unpaid.code])
    // Live view and totals only count real money: these were test-mode sessions.
    expect(await cardPayments({ filter: 'all', live: true, limit: 50 })).toEqual({ totals: [], items: [] })
  })

  it('keeps paying in the shop where the platform approved it', async () => {
    const customer = await makeCustomer()
    const partner = await makePartner({ payment: 'pay_at_pickup' })
    const offer = await makeOffer(partner.business)
    const r = await reservationService.create({ offerId: offer.id, quantity: 1, fulfillment: 'pickup' }, customer.actor)
    expect(r.status).toBe('confirmed')
    expect(r.payment).toMatchObject({ status: 'not_required', method: 'pay_at_pickup' })
    expect(r.amountDueMinor).toBe(30000)
    expect(payments.createCheckout).not.toHaveBeenCalled()
  })
})
