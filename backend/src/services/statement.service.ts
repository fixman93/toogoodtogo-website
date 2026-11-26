/**
 * Monthly commission statement. Customers who pay in the shop leave the money
 * with the partner, so the partner owes the platform its commission; bags
 * prepaid online (Stripe) were collected by the platform, which owes them to
 * the partner. Discounts funded by the platform (promo codes) are credited
 * back. balance > 0 → partner pays, < 0 → platform pays.
 *
 * Commission uses the rate frozen on each reservation at pickup, so changing a
 * partner's rate never rewrites months that were already settled. Finance
 * records payments per partner and month; the statement shows what is open.
 *
 * Money is always in the partner's own currency (one currency per partner,
 * see business.service) and months follow each location's timezone. Platform
 * totals are reported per currency — RSD and EUR are never added together.
 */
import type { Types } from 'mongoose'
import { env } from '../config/env.js'
import { marketFor } from '../config/markets.js'
import { Boost, Business, PartnerPayment, Reservation, User, type IPartnerPayment } from '../models/index.js'
import { ApiError } from '../utils/ApiError.js'
import { partnerLocale, type Actor } from './access.service.js'
import { audit } from './audit.service.js'
import { listForOwner as listBoosts } from './boost.service.js'

const defaultMarket = () => marketFor(env.DEFAULT_MARKET)

export const monthOf = (date: Date, timeZone = defaultMarket().timezone) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).format(date)

/** UTC window that contains the month in every supported timezone (exact month is matched per reservation). */
function monthWindow(month: string) {
  const [y, m] = month.split('-').map(Number)
  if (!y || !m || m < 1 || m > 12) throw ApiError.badRequest('Mesec mora biti u formatu YYYY-MM.')
  return { start: new Date(Date.UTC(y, m - 1, 1) - 86_400_000), end: new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) + 86_400_000) }
}

const formatAmount = (minor: number, currency: string) => `${(minor / 100).toFixed(2)} ${currency}`

interface Line {
  businessId: string
  name: string
  currency: string
  rate: number
  bags: number
  orders: number
  revenueMinor: number
  platformDiscountMinor: number
  grossMinor: number
  commissionMinor: number
  /** Paid promotions ("Istaknuto", push) bought this month. */
  boostMinor: number
  /** Prepaid online (bags + delivery), collected by the platform for the partner. */
  onlinePaidMinor: number
  /** Paid in the shop / to the courier (bags + delivery): the money is already with the partner. */
  collectedInShopMinor: number
  /** Orders paid by card vs. in the shop. */
  onlineOrders: number
  shopOrders: number
  /** Delivery fees: no commission, entirely the partner's. */
  deliveryFeesMinor: number
  /** Partner's earnings: gross − commission + delivery (default 80% of gross). */
  partnerEarningsMinor: number
  /** What the platform keeps: commission + paid promotions − discounts it paid for. */
  platformNetMinor: number
  /** The same month split by how customers paid (card through the app / in the shop). */
  card: Split
  shop: Split
  balanceMinor: number
}

/**
 * One payment channel. Card: the platform holds the money and owes the partner
 * `partnerMinor`. Shop: the partner holds it and owes the platform
 * `commissionMinor − platformDiscountMinor` (discounts the platform paid for are credited).
 */
interface Split {
  orders: number
  bags: number
  /** What customers actually paid (bags after discounts + delivery). */
  paidMinor: number
  /** Bags at the price the partner set (platform-funded discounts count as sold). */
  grossMinor: number
  platformDiscountMinor: number
  deliveryMinor: number
  commissionMinor: number
  /** Partner's part: gross − commission + delivery. */
  partnerMinor: number
  /** Card: owed to the partner. Shop: owed to the platform. */
  settleMinor: number
}

const CHANNELS = ['card', 'shop'] as const
type Channel = (typeof CHANNELS)[number]

type ChannelAgg = { orders: number; bags: number; revenue: number; platformDiscount: number; delivery: number; ratedCommission: number; unratedGross: number }

interface Agg extends Partial<Record<`${Channel}_${keyof ChannelAgg}`, number>> {
  _id: { business: Types.ObjectId; month?: string }
  bags: number
  orders: number
  revenue: number
  platformDiscount: number
  /** Σ gross × frozen rate (reservations collected after rates were frozen). */
  ratedCommission: number
  /** Gross of older reservations without a frozen rate (use the location's current rate). */
  unratedGross: number
  onlinePaid: number
  onlineOrders: number
  deliveryFees: number
}

const isCard = { $and: [{ $eq: ['$payment.method', 'online'] }, { $eq: ['$payment.status', 'paid'] }] }

/**
 * Per-channel sums. Commission is rounded per sale (like the sales list), so the
 * statement always equals the sum of its sales.
 */
function channelSums(gross: object) {
  const rated = { $eq: [{ $type: '$commissionRate' }, 'missing'] }
  const fields: Record<string, object> = {}
  for (const channel of CHANNELS) {
    const inChannel = channel === 'card' ? isCard : { $not: [isCard] }
    const when = (value: unknown) => ({ $sum: { $cond: [inChannel, value, 0] } })
    fields[`${channel}_orders`] = when(1)
    fields[`${channel}_bags`] = when('$quantity')
    fields[`${channel}_revenue`] = when('$totalMinor')
    fields[`${channel}_platformDiscount`] = when({ $cond: [{ $eq: ['$discountFundedBy', 'platform'] }, '$discountMinor', 0] })
    fields[`${channel}_delivery`] = when({ $ifNull: ['$delivery.feeMinor', 0] })
    fields[`${channel}_ratedCommission`] = when({ $cond: [rated, 0, { $floor: { $add: [{ $multiply: [gross, '$commissionRate'] }, 0.5] } }] })
    fields[`${channel}_unratedGross`] = when({ $cond: [rated, gross, 0] })
  }
  return fields
}

/**
 * Collected reservations grouped by location (and month when `byMonth`). The
 * month is the local month of pickup in the reservation's own timezone;
 * `month` restricts the result to one month.
 */
function aggregate(match: Record<string, unknown>, options: { byMonth?: boolean; month?: string }) {
  const gross = { $add: ['$totalMinor', { $cond: [{ $eq: ['$discountFundedBy', 'platform'] }, '$discountMinor', 0] }] }
  const localMonth = { $dateToString: { format: '%Y-%m', date: '$collectedAt', timezone: { $ifNull: ['$timezone', defaultMarket().timezone] } } }
  return Reservation.aggregate<Agg>([
    { $match: { status: 'collected', ...match } },
    { $addFields: { localMonth } },
    ...(options.month ? [{ $match: { localMonth: options.month } }] : []),
    {
      $group: {
        _id: { business: '$business', ...(options.byMonth ? { month: '$localMonth' } : {}) },
        bags: { $sum: '$quantity' },
        orders: { $sum: 1 },
        revenue: { $sum: '$totalMinor' },
        platformDiscount: { $sum: { $cond: [{ $eq: ['$discountFundedBy', 'platform'] }, '$discountMinor', 0] } },
        ratedCommission: { $sum: { $cond: [{ $eq: [{ $type: '$commissionRate' }, 'missing'] }, 0, { $multiply: [gross, '$commissionRate'] }] } },
        unratedGross: { $sum: { $cond: [{ $eq: [{ $type: '$commissionRate' }, 'missing'] }, gross, 0] } },
        onlinePaid: {
          $sum: {
            $cond: [
              { $and: [{ $eq: ['$payment.method', 'online'] }, { $eq: ['$payment.status', 'paid'] }] },
              { $add: ['$totalMinor', { $ifNull: ['$delivery.feeMinor', 0] }] },
              0,
            ],
          },
        },
        onlineOrders: { $sum: { $cond: [{ $and: [{ $eq: ['$payment.method', 'online'] }, { $eq: ['$payment.status', 'paid'] }] }, 1, 0] } },
        deliveryFees: { $sum: { $ifNull: ['$delivery.feeMinor', 0] } },
        ...channelSums(gross),
      },
    },
  ])
}

/** Paid promotions per location (and local month when `byMonth`), restricted to `month` when given. */
async function boostTotals(businessIds: Types.ObjectId[], options: { byMonth?: boolean; month?: string; start?: Date; end?: Date }) {
  const localMonth = { $dateToString: { format: '%Y-%m', date: '$createdAt', timezone: { $ifNull: ['$timezone', defaultMarket().timezone] } } }
  return Boost.aggregate<{ _id: { business: Types.ObjectId; month?: string }; total: number }>([
    { $match: { business: { $in: businessIds }, ...(options.start ? { createdAt: { $gte: options.start, $lt: options.end } } : {}) } },
    { $addFields: { localMonth } },
    ...(options.month ? [{ $match: { localMonth: options.month } }] : []),
    { $group: { _id: { business: '$business', ...(options.byMonth ? { month: '$localMonth' } : {}) }, total: { $sum: '$priceMinor' } } },
  ])
}

type BusinessRow = { _id: Types.ObjectId; name: string; currency: string; commissionRate?: number; address: { countryCode: string } }

function toLine(b: BusinessRow, r?: Agg, boostMinor = 0): Line {
  const rate = b.commissionRate ?? marketFor(b.address.countryCode).commissionRate
  const revenue = r?.revenue ?? 0
  const platformDiscount = r?.platformDiscount ?? 0
  const split = (channel: Channel): Split => {
    const get = (k: keyof ChannelAgg) => r?.[`${channel}_${k}`] ?? 0
    const platformDiscount = get('platformDiscount')
    const grossMinor = get('revenue') + platformDiscount
    const commissionMinor = get('ratedCommission') + Math.round(get('unratedGross') * rate)
    const deliveryMinor = get('delivery')
    const partnerMinor = grossMinor - commissionMinor + deliveryMinor
    return {
      orders: get('orders'),
      bags: get('bags'),
      paidMinor: get('revenue') + deliveryMinor,
      grossMinor,
      platformDiscountMinor: platformDiscount,
      deliveryMinor,
      commissionMinor,
      partnerMinor,
      settleMinor: channel === 'card' ? partnerMinor : commissionMinor - platformDiscount,
    }
  }
  const card = split('card')
  const shop = split('shop')
  const commission = card.commissionMinor + shop.commissionMinor
  const onlinePaid = r?.onlinePaid ?? 0
  const deliveryFees = r?.deliveryFees ?? 0
  const gross = revenue + platformDiscount
  const orders = r?.orders ?? 0
  const onlineOrders = r?.onlineOrders ?? 0
  return {
    businessId: b._id.toString(),
    name: b.name,
    currency: b.currency,
    rate,
    bags: r?.bags ?? 0,
    orders,
    revenueMinor: revenue,
    platformDiscountMinor: platformDiscount,
    grossMinor: gross,
    commissionMinor: commission,
    boostMinor,
    onlinePaidMinor: onlinePaid,
    // Everything the customers paid that didn't go through the platform.
    collectedInShopMinor: revenue + deliveryFees - onlinePaid,
    onlineOrders,
    shopOrders: orders - onlineOrders,
    deliveryFeesMinor: deliveryFees,
    partnerEarningsMinor: gross - commission + deliveryFees,
    platformNetMinor: commission - platformDiscount + boostMinor,
    card,
    shop,
    balanceMinor: commission - platformDiscount + boostMinor - onlinePaid,
  }
}

const BUSINESS_FIELDS = 'name currency commissionRate owner deletedAt address.countryCode'

async function lines(businessFilter: Record<string, unknown>, month: string) {
  const { start, end } = monthWindow(month)
  const businesses = await Business.find(businessFilter).select(BUSINESS_FIELDS).lean()
  const ids = businesses.map((b) => b._id)
  const [rows, boosts] = await Promise.all([aggregate({ business: { $in: ids }, collectedAt: { $gte: start, $lt: end } }, { month }), boostTotals(ids, { month, start, end })])
  const byBusiness = new Map(rows.map((r) => [r._id.business.toString(), r]))
  const boostBy = new Map(boosts.map((r) => [r._id.business.toString(), r.total]))
  return businesses
    .map((b) => ({ owner: b.owner.toString(), deleted: !!b.deletedAt, line: toLine(b, byBusiness.get(b._id.toString()), boostBy.get(b._id.toString()) ?? 0) }))
    .filter((x) => !x.deleted || x.line.orders > 0 || x.line.boostMinor > 0)
}

const sum = (items: Line[], key: keyof Line) => items.reduce((s, l) => s + (l[key] as number), 0)
const sumSplit = (items: Line[], channel: Channel): Split => {
  const out = { orders: 0, bags: 0, paidMinor: 0, grossMinor: 0, platformDiscountMinor: 0, deliveryMinor: 0, commissionMinor: 0, partnerMinor: 0, settleMinor: 0 }
  for (const l of items) for (const k of Object.keys(out) as (keyof Split)[]) out[k] += l[channel][k]
  return out
}
const totals = (items: Line[]) => ({
  card: sumSplit(items, 'card'),
  shop: sumSplit(items, 'shop'),
  platformNetMinor: sum(items, 'platformNetMinor'),
  bags: sum(items, 'bags'),
  orders: sum(items, 'orders'),
  revenueMinor: sum(items, 'revenueMinor'),
  platformDiscountMinor: sum(items, 'platformDiscountMinor'),
  grossMinor: sum(items, 'grossMinor'),
  commissionMinor: sum(items, 'commissionMinor'),
  boostMinor: sum(items, 'boostMinor'),
  onlinePaidMinor: sum(items, 'onlinePaidMinor'),
  collectedInShopMinor: sum(items, 'collectedInShopMinor'),
  onlineOrders: sum(items, 'onlineOrders'),
  shopOrders: sum(items, 'shopOrders'),
  deliveryFeesMinor: sum(items, 'deliveryFeesMinor'),
  partnerEarningsMinor: sum(items, 'partnerEarningsMinor'),
  balanceMinor: sum(items, 'balanceMinor'),
})

export type SettlementStatus = 'none' | 'unpaid' | 'partial' | 'paid' | 'overpaid'

/** What was paid against a balance and what is still open (same sign convention as balance). */
export function settlement(balanceMinor: number, payments: Pick<IPartnerPayment, 'amountMinor' | 'direction'>[]) {
  const settledMinor = payments.reduce((s, p) => s + (p.direction === 'to_platform' ? p.amountMinor : -p.amountMinor), 0)
  const remainingMinor = balanceMinor - settledMinor
  const status: SettlementStatus =
    balanceMinor === 0 && settledMinor === 0
      ? 'none'
      : remainingMinor === 0
        ? 'paid'
        : settledMinor === 0
          ? 'unpaid'
          : Math.sign(remainingMinor) === Math.sign(balanceMinor)
            ? 'partial'
            : 'overpaid'
  return { settledMinor, remainingMinor, status }
}

function serializePayment(p: IPartnerPayment & { _id: Types.ObjectId }, recordedBy?: string) {
  return {
    id: p._id.toString(),
    month: p.month,
    amountMinor: p.amountMinor,
    currency: p.currency ?? defaultMarket().currency,
    direction: p.direction,
    method: p.method,
    paidAt: p.paidAt.toISOString(),
    note: p.note,
    recordedBy: recordedBy ?? null,
    createdAt: p.createdAt.toISOString(),
  }
}

async function paymentsFor(filter: Record<string, unknown>) {
  const rows = await PartnerPayment.find(filter).sort({ paidAt: 1 }).lean()
  const names = new Map((await User.find({ _id: { $in: rows.map((r) => r.recordedBy) } }).select('name').lean()).map((u) => [u._id.toString(), u.name]))
  return rows.map((r) => ({ owner: r.owner.toString(), raw: r, dto: serializePayment(r, names.get(r.recordedBy.toString())) }))
}

export async function partnerStatement(actor: Actor, month: string) {
  const items = (await lines({ owner: actor.id }, month)).map((x) => x.line)
  const payments = await paymentsFor({ owner: actor.id, month })
  const t = totals(items)
  const { start, end } = monthWindow(month)
  const boosts = (await listBoosts(actor.id, start, end)).filter((b) => monthOf(new Date(b.createdAt), b.timezone) === month)
  return {
    month,
    currency: items[0]?.currency ?? (await partnerLocale(actor.id)).currency,
    ...t,
    ...settlement(t.balanceMinor, payments.map((p) => p.raw)),
    payments: payments.map((p) => p.dto),
    businesses: items,
    boosts,
  }
}

/** Finance view: one row per partner (owner) with their locations and payments. */
export async function platformStatement(month: string) {
  const items = await lines({}, month)
  const payments = await paymentsFor({ month })
  const ownerIds = [...new Set([...items.map((i) => i.owner), ...payments.map((p) => p.owner)])]
  const users = new Map((await User.find({ _id: { $in: ownerIds } }).select('name email partnerStatus').lean()).map((u) => [u._id.toString(), u]))
  const currencyOf = new Map<string, string>()
  for (const i of items) currencyOf.set(i.owner, i.line.currency)
  for (const p of payments) if (!currencyOf.has(p.owner)) currencyOf.set(p.owner, p.dto.currency)

  const partners = ownerIds
    .map((ownerId) => {
      const ls = items.filter((i) => i.owner === ownerId).map((i) => i.line)
      const ps = payments.filter((p) => p.owner === ownerId)
      const t = totals(ls)
      const user = users.get(ownerId)
      return {
        ownerId,
        name: user?.name ?? '—',
        email: user?.email ?? '',
        partnerStatus: user?.partnerStatus ?? 'active',
        currency: currencyOf.get(ownerId) ?? defaultMarket().currency,
        ...t,
        ...settlement(t.balanceMinor, ps.map((p) => p.raw)),
        payments: ps.map((p) => p.dto),
        businesses: ls,
      }
    })
    .sort((a, b) => b.grossMinor - a.grossMinor)

  // Totals per currency. Open amounts per direction (one partner's overpayment doesn't hide another's debt).
  const currencies = [...new Set(partners.map((p) => p.currency))].sort().map((currency) => {
    const group = partners.filter((p) => p.currency === currency)
    return {
      currency,
      ...totals(items.filter((i) => i.line.currency === currency).map((i) => i.line)),
      settledMinor: group.reduce((s, p) => s + p.settledMinor, 0),
      owedToPlatformMinor: group.reduce((s, p) => s + Math.max(p.remainingMinor, 0), 0),
      owedToPartnersMinor: group.reduce((s, p) => s + Math.max(-p.remainingMinor, 0), 0),
    }
  })
  return {
    month,
    currencies,
    paidPartners: partners.filter((p) => p.status === 'paid').length,
    openPartners: partners.filter((p) => p.status === 'unpaid' || p.status === 'partial' || p.status === 'overpaid').length,
    partners,
  }
}

/**
 * Everything still open, across all months: per partner the months whose
 * balance isn't fully settled. The current month is listed but flagged as in
 * progress (it isn't due yet).
 */
export async function outstanding(ownerFilter?: string) {
  const businesses = await Business.find(ownerFilter ? { owner: ownerFilter } : {}).select(`${BUSINESS_FIELDS} timezone`).lean()
  const businessById = new Map(businesses.map((b) => [b._id.toString(), b]))
  const ownerLocale = new Map(businesses.map((b) => [b.owner.toString(), { currency: b.currency, timezone: b.timezone }]))
  const rows = await aggregate({ business: { $in: businesses.map((b) => b._id) } }, { byMonth: true })
  const boosts = await boostTotals(businesses.map((b) => b._id), { byMonth: true })
  const payments = await PartnerPayment.find(ownerFilter ? { owner: ownerFilter } : {}).lean()

  // owner → month → balance
  const balances = new Map<string, Map<string, number>>()
  const add = (owner: string, month: string, value: number) => {
    const months = balances.get(owner) ?? new Map<string, number>()
    months.set(month, (months.get(month) ?? 0) + value)
    balances.set(owner, months)
  }
  for (const r of rows) {
    const b = businessById.get(r._id.business.toString())
    if (b && r._id.month) add(b.owner.toString(), r._id.month, toLine(b, r).balanceMinor)
  }
  for (const r of boosts) {
    const b = businessById.get(r._id.business.toString())
    if (b && r._id.month) add(b.owner.toString(), r._id.month, r.total)
  }
  for (const p of payments) add(p.owner.toString(), p.month, 0)

  const users = new Map((await User.find({ _id: { $in: [...balances.keys()] } }).select('name email partnerStatus').lean()).map((u) => [u._id.toString(), u]))
  const partners = [...balances.entries()]
    .map(([ownerId, months]) => {
      const locale = ownerLocale.get(ownerId) ?? { currency: defaultMarket().currency, timezone: defaultMarket().timezone }
      const current = monthOf(new Date(), locale.timezone)
      const open = [...months.entries()]
        .map(([month, balanceMinor]) => ({
          month,
          balanceMinor,
          inProgress: month >= current,
          ...settlement(balanceMinor, payments.filter((p) => p.owner.toString() === ownerId && p.month === month)),
        }))
        .filter((m) => m.remainingMinor !== 0)
        .sort((a, b) => b.month.localeCompare(a.month))
      const due = open.filter((m) => !m.inProgress)
      const user = users.get(ownerId)
      return {
        ownerId,
        name: user?.name ?? '—',
        email: user?.email ?? '',
        partnerStatus: user?.partnerStatus ?? 'active',
        currency: locale.currency,
        /** Due (completed months) the partner still owes the platform; negative = platform owes. */
        dueMinor: due.reduce((s, m) => s + m.remainingMinor, 0),
        months: open,
      }
    })
    .filter((p) => p.months.length > 0)
    .sort((a, b) => b.dueMinor - a.dueMinor)

  const currencies = [...new Set(partners.map((p) => p.currency))].sort().map((currency) => {
    const group = partners.filter((p) => p.currency === currency)
    return {
      currency,
      owedToPlatformMinor: group.reduce((s, p) => s + Math.max(p.dueMinor, 0), 0),
      owedToPartnersMinor: group.reduce((s, p) => s + Math.max(-p.dueMinor, 0), 0),
    }
  })
  return { currentMonth: monthOf(new Date()), currencies, partners }
}

export async function recordPayment(
  input: { ownerId: string; month: string; amountMinor: number; direction: 'to_platform' | 'to_partner'; method: 'bank' | 'cash' | 'other'; paidAt?: Date; note?: string },
  actor: Actor,
) {
  monthWindow(input.month)
  if (input.month > monthOf(new Date())) throw ApiError.badRequest('Ne možeš evidentirati uplatu za budući mesec.', 'FUTURE_MONTH')
  const owner = await User.findById(input.ownerId).select('name email').lean()
  if (!owner || !(await Business.exists({ owner: owner._id }))) throw ApiError.notFound('Partner nije pronađen.')
  const { currency } = await partnerLocale(owner._id)
  const payment = await PartnerPayment.create({
    owner: owner._id,
    month: input.month,
    amountMinor: input.amountMinor,
    currency,
    direction: input.direction,
    method: input.method,
    paidAt: input.paidAt ?? new Date(),
    note: input.note,
    recordedBy: actor.id,
  })
  const amount = formatAmount(input.amountMinor, currency)
  void audit(actor, {
    action: 'payment.record',
    targetType: 'user',
    targetId: owner._id,
    summary: `${input.direction === 'to_platform' ? 'Uplata od' : 'Isplata za'} ${owner.name} · ${input.month} · ${amount}`,
  })
  return serializePayment(payment.toObject())
}

/** Undo a wrongly recorded payment (kept in the audit log). */
export async function deletePayment(id: string, actor: Actor) {
  const payment = await PartnerPayment.findByIdAndDelete(id)
  if (!payment) throw ApiError.notFound('Uplata nije pronađena.')
  void audit(actor, {
    action: 'payment.delete',
    targetType: 'user',
    targetId: payment.owner,
    summary: `Poništena uplata · ${payment.month} · ${formatAmount(payment.amountMinor, payment.currency ?? defaultMarket().currency)}`,
  })
}

export async function setCommission(businessId: string, rate: number | null) {
  const business = await Business.findByIdAndUpdate(businessId, rate == null ? { $unset: { commissionRate: 1 } } : { $set: { commissionRate: rate } }, { new: true })
  if (!business) throw ApiError.notFound('Lokal nije pronađen.')
  return { businessId: business.id as string, commissionRate: business.commissionRate ?? null }
}

/**
 * Every collected sale of one owner in a month, with the same math as the
 * statement (frozen commission rate, platform-funded discounts credited):
 * what the customer paid, how, the commission and the partner's share.
 */
export async function salesFor(ownerId: string, month: string) {
  const { start, end } = monthWindow(month)
  const businesses = await Business.find({ owner: ownerId }).select(BUSINESS_FIELDS).lean()
  const byId = new Map(businesses.map((b) => [b._id.toString(), b]))
  const rows = await Reservation.find({ business: { $in: businesses.map((b) => b._id) }, status: 'collected', collectedAt: { $gte: start, $lt: end } })
    .select('business code quantity offerTitle unitPriceMinor totalMinor discountMinor discountFundedBy promoCode commissionRate currency collectedAt collectedVia timezone payment.method payment.status delivery.feeMinor')
    .sort({ collectedAt: 1 })
    .limit(5000)
    .lean()
  return rows
    .filter((r) => monthOf(r.collectedAt!, r.timezone) === month)
    .map((r) => {
      const b = byId.get(r.business.toString())!
      const rate = r.commissionRate ?? b.commissionRate ?? marketFor(b.address.countryCode).commissionRate
      const platformDiscount = r.discountFundedBy === 'platform' ? r.discountMinor : 0
      const gross = r.totalMinor + platformDiscount
      const commission = Math.round(gross * rate)
      const deliveryFee = r.delivery?.feeMinor ?? 0
      const online = r.payment.method === 'online' && r.payment.status === 'paid'
      return {
        id: r._id.toString(),
        code: r.code,
        collectedAt: r.collectedAt!.toISOString(),
        timezone: r.timezone,
        businessName: b.name,
        offerTitle: r.offerTitle,
        quantity: r.quantity,
        currency: r.currency,
        /** What the customer paid for the bags (after every discount). */
        paidMinor: r.totalMinor,
        discountMinor: r.discountMinor ?? 0,
        discountFundedBy: r.discountFundedBy ?? null,
        promoCode: r.promoCode ?? null,
        grossMinor: gross,
        rate,
        commissionMinor: commission,
        deliveryFeeMinor: deliveryFee,
        partnerShareMinor: gross - commission + deliveryFee,
        payment: online ? ('online' as const) : ('shop' as const),
        collectedVia: r.collectedVia ?? null,
      }
    })
}
