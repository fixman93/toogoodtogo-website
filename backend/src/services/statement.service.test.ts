import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { resetTestDb, startTestDb, stopTestDb } from '../test/db.js'
import { makeCustomer, makeOffer, makePartner } from '../test/fixtures.js'
import { Reservation } from '../models/index.js'
import { monthOf, partnerStatement, salesFor } from './statement.service.js'

async function collected(fields: Record<string, unknown>) {
  const now = new Date()
  return Reservation.create({
    code: `FN-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
    quantity: 1,
    unitPriceMinor: 0,
    originalUnitPriceMinor: 60000,
    discountMinor: 0,
    currency: 'RSD',
    offerTitle: 'Mix peciva',
    pickupStart: now,
    pickupEnd: now,
    timezone: 'Europe/Belgrade',
    status: 'collected',
    collectedAt: now,
    commissionRate: 0.2,
    ...fields,
  })
}

describe('monthly statement: partner earnings (default 80/20)', () => {
  beforeAll(startTestDb, 60_000)
  afterEach(resetTestDb)
  afterAll(stopTestDb)

  it('splits earnings, card vs. shop money and the balance, and the sales list adds up', async () => {
    const { user: customer } = await makeCustomer()
    const { business, actor } = await makePartner()
    const offer = await makeOffer(business)
    const base = { user: customer._id, offer: offer._id, business: business._id }

    // Card: 2 bags × 300 = 600 RSD + 100 RSD delivery, paid online.
    await collected({ ...base, quantity: 2, unitPriceMinor: 30000, totalMinor: 60000, payment: { method: 'online', status: 'paid' }, fulfillment: 'delivery', delivery: { address: 'Test 2', location: { type: 'Point', coordinates: [20.46, 44.8] }, feeMinor: 10000, distanceMeters: 500, stage: 'delivered' } })
    // Shop: 1 bag at 400, customer paid 300 thanks to a 100 RSD promo funded by Foodnesi.
    await collected({ ...base, unitPriceMinor: 40000, totalMinor: 30000, discountMinor: 10000, discountFundedBy: 'platform', promoCode: 'FOODNESI', payment: { method: 'pay_at_pickup', status: 'paid' } })

    const s = await partnerStatement(actor, monthOf(new Date(), 'Europe/Belgrade'))
    expect(s).toMatchObject({
      bags: 3,
      orders: 2,
      onlineOrders: 1,
      shopOrders: 1,
      grossMinor: 100000, // 600 + 400 (the promo is credited, not lost)
      commissionMinor: 20000, // 20%
      deliveryFeesMinor: 10000,
      partnerEarningsMinor: 90000, // 80% of 1000 + 100 delivery
      onlinePaidMinor: 70000, // with Foodnesi: 600 + 100 delivery
      collectedInShopMinor: 30000, // already with the partner
      balanceMinor: -60000, // Foodnesi pays the partner 600 RSD
    })
    // Earnings = what's already with the partner + what Foodnesi pays out.
    expect(s.partnerEarningsMinor).toBe(s.collectedInShopMinor - s.balanceMinor)

    const sales = await salesFor(actor.id, monthOf(new Date(), 'Europe/Belgrade'))
    expect(sales).toHaveLength(2)
    expect(sales.map((x) => x.payment).sort()).toEqual(['online', 'shop'])
    expect(sales.reduce((a, x) => a + x.partnerShareMinor, 0)).toBe(s.partnerEarningsMinor)
    expect(sales.reduce((a, x) => a + x.commissionMinor, 0)).toBe(s.commissionMinor)
  })
})
