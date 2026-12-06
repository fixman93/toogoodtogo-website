import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetTestDb, startTestDb, stopTestDb } from '../test/db.js'
import { makeCustomer, makeOffer, makePartner } from '../test/fixtures.js'
import { Business, FeaturePurchase, Reservation } from '../models/index.js'
import * as featureService from './feature.service.js'
import * as businessService from './business.service.js'
import * as offerService from './offer.service.js'

// Stripe is never called in tests.
vi.mock('./payment.service.js', () => ({
  paymentsConfigured: () => true,
  assertPaymentsAvailable: vi.fn(),
  minOnlineAmountMinor: (currency: string) => ({ EUR: 50, BAM: 100, RSD: 6000 })[currency] ?? 50,
  createFeatureCheckout: vi.fn(async (p: { id: string }) => ({ id: `cs_feat_${p.id}`, url: `https://checkout.stripe.test/${p.id}` })),
  retrieveCheckout: vi.fn(),
  paymentIntentId: (s: { payment_intent?: string }) => s.payment_intent,
}))

const DAY = 86_400_000

async function setup() {
  const admin = (await makeCustomer()).actor
  admin.role = 'admin'
  const partner = await makePartner({ payment: 'online' })
  const pkg = await featureService.createPackage({ name: 'Nedelja', days: 7, priceMinor: 150000, currency: 'RSD' }, admin)
  return { admin, partner, pkg }
}

describe('featured partners ("Izdvojeni partner")', () => {
  beforeAll(startTestDb, 60_000)
  beforeEach(() => vi.clearAllMocks())
  afterEach(resetTestDb)
  afterAll(stopTestDb)

  it('activates a paid package once (webhook + return page) and extends a running period', async () => {
    const { partner, pkg } = await setup()
    const first = await featureService.checkout({ businessId: partner.business.id, packageId: pkg.id }, partner.actor)
    expect(first.checkoutUrl).toContain(first.purchaseId)
    expect((await Business.findById(partner.business.id).lean())!.featuredUntil).toBeUndefined()

    await featureService.confirmPaid(first.purchaseId, 'cs_1', 'pi_1')
    await featureService.confirmPaid(first.purchaseId, 'cs_1', 'pi_1')
    const afterFirst = (await Business.findById(partner.business.id).lean())!.featuredUntil!
    expect(afterFirst.getTime() - Date.now()).toBeGreaterThan(6.9 * DAY)
    expect(afterFirst.getTime() - Date.now()).toBeLessThanOrEqual(7 * DAY)

    // A second package starts when the first ends.
    const second = await featureService.checkout({ businessId: partner.business.id, packageId: pkg.id }, partner.actor)
    await featureService.confirmPaid(second.purchaseId, 'cs_2', 'pi_2')
    const afterSecond = (await Business.findById(partner.business.id).lean())!.featuredUntil!
    expect(afterSecond.getTime() - afterFirst.getTime()).toBe(7 * DAY)
    expect(await FeaturePurchase.findById(second.purchaseId).lean()).toMatchObject({ status: 'paid', startsAt: afterFirst, endsAt: afterSecond })
  })

  it('rejects packages in another currency and other partners’ locations', async () => {
    const { admin, partner } = await setup()
    const eur = await featureService.createPackage({ name: 'EUR', days: 7, priceMinor: 1500, currency: 'EUR' }, admin)
    await expect(featureService.checkout({ businessId: partner.business.id, packageId: eur.id }, partner.actor)).rejects.toMatchObject({ code: 'CURRENCY_MISMATCH' })
    const other = await makePartner()
    const rsd = (await featureService.partnerOverview(partner.actor)).packages[0]
    await expect(featureService.checkout({ businessId: partner.business.id, packageId: rsd.id }, other.actor)).rejects.toMatchObject({ status: 403 })
  })

  it('lists a featured partner’s bags first and in "Izdvojeni partneri"; revoke ends it', async () => {
    const { admin, partner } = await setup()
    const plain = await makePartner()
    await makeOffer(plain.business)
    await makeOffer(partner.business)

    await featureService.grant(partner.business.id, 3, admin)
    const offers = await offerService.list({ sort: 'pickup', page: 1, limit: 10 } as Parameters<typeof offerService.list>[0])
    expect(offers.items[0]).toMatchObject({ businessId: partner.business.id, boosted: true })
    expect(offers.items[1]).toMatchObject({ businessId: plain.business.id, boosted: false })
    const featured = await businessService.list({ sort: 'name', featured: true, page: 1, limit: 10 })
    expect(featured.items.map((b) => b.id)).toEqual([partner.business.id])

    await featureService.revoke(partner.business.id, admin)
    expect((await businessService.list({ sort: 'name', featured: true, page: 1, limit: 10 })).items).toHaveLength(0)
  })

  it('reports reservations during a promotion next to the same span before it', async () => {
    const { admin, partner } = await setup()
    const customer = await makeCustomer()
    const offer = await makeOffer(partner.business)
    const base = { user: customer.user._id, offer: offer._id, business: partner.business._id, quantity: 2, totalMinor: 60000, currency: 'RSD' }
    await featureService.grant(partner.business.id, 7, admin)
    const purchase = (await FeaturePurchase.findOne({ business: partner.business._id }).lean())!
    // Back-date the period to 2 days ago so there is a "before" window.
    const start = new Date(Date.now() - 2 * DAY)
    await FeaturePurchase.updateOne({ _id: purchase._id }, { $set: { startsAt: start, endsAt: new Date(start.getTime() + 7 * DAY) } })
    const make = (createdAt: Date, status = 'collected') => Reservation.collection.insertOne({ ...base, code: `C${Math.random()}`, status, createdAt } as never)
    await make(new Date(Date.now() - DAY))
    await make(new Date(Date.now() - DAY / 2))
    await make(new Date(Date.now() - DAY / 2), 'cancelled')
    await make(new Date(Date.now() - 3 * DAY))

    const [row] = (await featureService.partnerOverview(partner.actor)).purchases
    expect(row.report).toMatchObject({ state: 'running', during: { reservations: 2, bags: 4, revenueMinor: 120000, customers: 1 }, before: { reservations: 1 } })

    await featureService.revoke(partner.business.id, admin)
    const [after] = (await featureService.partnerOverview(partner.actor)).purchases
    expect(after.status).toBe('revoked')
    expect(after.report?.state).toBe('finished')
  })

  it('"Novi partneri" only shows locations that joined in the last weeks', async () => {
    const fresh = await makePartner()
    const old = await makePartner()
    await Business.collection.updateOne({ _id: old.business._id }, { $set: { createdAt: new Date(Date.now() - 60 * DAY) } })
    const list = await businessService.list({ sort: 'new', page: 1, limit: 10 })
    expect(list.items.map((b) => b.id)).toEqual([fresh.business.id])
  })
})
