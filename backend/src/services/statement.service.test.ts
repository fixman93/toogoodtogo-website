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

    // Split by how customers paid.
    expect(s.card).toMatchObject({ orders: 1, bags: 2, paidMinor: 70000, grossMinor: 60000, commissionMinor: 12000, deliveryMinor: 10000, partnerMinor: 58000, settleMinor: 58000 })
    expect(s.shop).toMatchObject({ orders: 1, bags: 1, paidMinor: 30000, grossMinor: 40000, platformDiscountMinor: 10000, commissionMinor: 8000, partnerMinor: 32000, settleMinor: -2000 })
    // Foodnesi owes 580 for card sales; for the shop sale it owes 20 more (its promo, 100, is bigger than the commission, 80).
    expect(s.card.settleMinor - s.shop.settleMinor).toBe(-s.balanceMinor)
    // Foodnesi keeps: commission 200 − the 100 promo it paid for.
    expect(s.platformNetMinor).toBe(10000)

    const sales = await salesFor(actor.id, monthOf(new Date(), 'Europe/Belgrade'))
    expect(sales).toHaveLength(2)
    expect(sales.map((x) => x.payment).sort()).toEqual(['online', 'shop'])
    expect(sales.reduce((a, x) => a + x.partnerShareMinor, 0)).toBe(s.partnerEarningsMinor)
    expect(sales.reduce((a, x) => a + x.commissionMinor, 0)).toBe(s.commissionMinor)
  })

  it('mixed rates and channels: card 1 KM at 15%, shop 1 KM at 20% → Foodnesi pays the partner 0,65 KM', async () => {
    const { user: customer } = await makeCustomer()
    const { business, actor } = await makePartner()
    const offer = await makeOffer(business)
    const base = { user: customer._id, offer: offer._id, business: business._id, currency: 'BAM', unitPriceMinor: 100, totalMinor: 100 }
    await collected({ ...base, commissionRate: 0.15, payment: { method: 'online', status: 'paid' } })
    await collected({ ...base, commissionRate: 0.2, payment: { method: 'pay_at_pickup', status: 'paid' } })

    const s = await partnerStatement(actor, monthOf(new Date(), 'Europe/Belgrade'))
    expect(s).toMatchObject({ grossMinor: 200, commissionMinor: 35, partnerEarningsMinor: 165, platformNetMinor: 35, balanceMinor: -65 })
    expect(s.card).toMatchObject({ partnerMinor: 85, commissionMinor: 15, settleMinor: 85 })
    expect(s.shop).toMatchObject({ partnerMinor: 80, commissionMinor: 20, settleMinor: 20 })
  })

  it('rounds the commission per sale, so the statement equals the sum of its sales', async () => {
    const { user: customer } = await makeCustomer()
    const { business, actor } = await makePartner()
    const offer = await makeOffer(business)
    // 2,99 × 20% = 0,598 → 0,60 per sale; three sales → 1,80 (not round(1,794) = 1,79).
    for (let i = 0; i < 3; i++) await collected({ user: customer._id, offer: offer._id, business: business._id, unitPriceMinor: 299, totalMinor: 299, payment: { method: 'pay_at_pickup', status: 'paid' } })
    const month = monthOf(new Date(), 'Europe/Belgrade')
    const s = await partnerStatement(actor, month)
    const sales = await salesFor(actor.id, month)
    expect(s.commissionMinor).toBe(180)
    expect(sales.reduce((a, x) => a + x.commissionMinor, 0)).toBe(180)
  })
})
