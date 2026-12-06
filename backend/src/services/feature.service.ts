/**
 * "Izdvojeni partner": a location and all its bags are shown first for a while.
 * - The super admin defines packages (days + price per currency) and can feature
 *   any location for free.
 * - A partner buys a package for one of its locations and pays by card (Stripe
 *   Checkout); the webhook (or the return page) activates it.
 * A new period starts when the current one ends, so buying again extends it.
 */
import { Types } from 'mongoose'
import { MARKETS } from '../config/markets.js'
import { Business, FeaturePackage, FeaturePurchase, Reservation, User, isFeatured, type FeaturePurchaseDoc, type IFeaturePackage, type IFeaturePurchase } from '../models/index.js'
import { ApiError } from '../utils/ApiError.js'
import { assertBusinessAccess, type Actor } from './access.service.js'
import { audit } from './audit.service.js'
import { notify } from './notification.service.js'
import { assertNotSuspended } from './partner-moderation.service.js'
import * as payments from './payment.service.js'

const DAY_MS = 86_400_000
export const FEATURE_CURRENCIES = [...new Set(Object.values(MARKETS).map((m) => m.currency))]

type WithId<T> = T & { _id: Types.ObjectId }

const serializePackage = (p: WithId<IFeaturePackage>) => ({
  id: p._id.toString(),
  name: p.name,
  description: p.description ?? null,
  days: p.days,
  priceMinor: p.priceMinor,
  currency: p.currency,
  isActive: p.isActive,
})

const serializePurchase = (p: WithId<IFeaturePurchase>, businessName?: string) => ({
  id: p._id.toString(),
  businessId: p.business.toString(),
  businessName: businessName ?? null,
  packageName: p.packageName,
  days: p.days,
  priceMinor: p.priceMinor,
  currency: p.currency,
  source: p.source,
  status: p.status,
  startsAt: p.startsAt?.toISOString() ?? null,
  endsAt: p.endsAt?.toISOString() ?? null,
  createdAt: p.createdAt.toISOString(),
})

async function withBusinessNames(rows: WithId<IFeaturePurchase>[]) {
  const names = new Map((await Business.find({ _id: { $in: rows.map((r) => r.business) } }).select('name').lean()).map((b) => [b._id.toString(), b.name]))
  return rows.map((r) => serializePurchase(r, names.get(r.business.toString())))
}

/**
 * Adds `days` to the location's featuring: from now, or from the end of the
 * period already running. Atomic, so two purchases landing together both count.
 */
async function extend(businessId: Types.ObjectId, days: number) {
  const now = new Date()
  const business = await Business.findOneAndUpdate(
    { _id: businessId },
    [{ $set: { featuredUntil: { $add: [{ $max: [{ $ifNull: ['$featuredUntil', now] }, now] }, days * DAY_MS] } } }],
    { new: true },
  )
  if (!business?.featuredUntil) throw ApiError.notFound('Lokal nije pronađen.')
  const endsAt = business.featuredUntil
  return { business, startsAt: new Date(endsAt.getTime() - days * DAY_MS), endsAt }
}

const dateLabel = (d: Date, timezone: string) => d.toLocaleDateString('sr-Latn', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: timezone })

// ---------------------------------------------------------------------------
// Partner

type Totals = { reservations: number; bags: number; revenueMinor: number; customers: number }

/** Reservations made at a location in [from, to): kept ones only (not cancelled, expired or unpaid). */
async function totals(businessId: Types.ObjectId, from: Date, to: Date): Promise<Totals> {
  if (to <= from) return { reservations: 0, bags: 0, revenueMinor: 0, customers: 0 }
  const [row] = await Reservation.aggregate<Totals>([
    { $match: { business: businessId, status: { $in: ['confirmed', 'collected'] }, createdAt: { $gte: from, $lt: to } } },
    { $group: { _id: null, reservations: { $sum: 1 }, bags: { $sum: '$quantity' }, revenueMinor: { $sum: '$totalMinor' }, users: { $addToSet: '$user' } } },
    { $project: { _id: 0, reservations: 1, bags: 1, revenueMinor: 1, customers: { $size: '$users' } } },
  ])
  return row ?? { reservations: 0, bags: 0, revenueMinor: 0, customers: 0 }
}

/**
 * What happened during one promotion period, next to the same number of days
 * just before it (so the partner sees what the promotion changed). A running
 * period is measured up to now, and compared with as many days before it.
 */
async function periodReport(p: WithId<IFeaturePurchase>) {
  if (!p.startsAt || !p.endsAt) return null
  const now = new Date()
  if (p.startsAt > now) return { state: 'upcoming' as const, during: null, before: null }
  const until = p.endsAt < now ? p.endsAt : now
  const span = until.getTime() - p.startsAt.getTime()
  const [during, before] = await Promise.all([totals(p.business, p.startsAt, until), totals(p.business, new Date(p.startsAt.getTime() - span), p.startsAt)])
  return { state: p.endsAt > now ? ('running' as const) : ('finished' as const), during, before }
}

/** The partner's locations, the packages in its currency and its purchases. */
export async function partnerOverview(actor: Actor) {
  const businesses = await Business.find({ owner: actor.id, deletedAt: null }).sort({ name: 1 }).lean()
  const currency = businesses[0]?.currency
  const [packages, purchases] = await Promise.all([
    currency ? FeaturePackage.find({ currency, isActive: true }).sort({ days: 1, priceMinor: 1 }).lean() : [],
    FeaturePurchase.find({ owner: actor.id, status: { $ne: 'expired' } }).sort({ createdAt: -1 }).limit(30).lean(),
  ])
  // Unfinished checkouts only for a day (then they are just noise).
  const visible = purchases.filter((p) => p.status !== 'pending' || p.createdAt.getTime() > Date.now() - DAY_MS)
  return {
    paymentsAvailable: payments.paymentsConfigured(),
    locations: businesses.map((b) => ({
      id: b._id.toString(),
      name: b.name,
      city: b.address.city,
      isActive: b.isActive,
      featuredUntil: isFeatured(b) ? b.featuredUntil!.toISOString() : null,
    })),
    packages: packages.map(serializePackage),
    purchases: await Promise.all((await withBusinessNames(visible)).map(async (row, i) => ({ ...row, report: await periodReport(visible[i]) }))),
  }
}

/** Starts a card payment for a package; the page returns to /business/promote?purchase=…. */
export async function checkout(input: { businessId: string; packageId: string; client?: 'web' | 'app' }, actor: Actor) {
  const business = await assertBusinessAccess(input.businessId, actor)
  await assertNotSuspended(business)
  if (business.deletedAt) throw ApiError.notFound('Lokal nije pronađen.')
  const pkg = Types.ObjectId.isValid(input.packageId) ? await FeaturePackage.findById(input.packageId) : null
  if (!pkg || !pkg.isActive) throw ApiError.notFound('Paket nije pronađen.')
  if (pkg.currency !== business.currency) throw ApiError.conflict('Ovaj paket nije u valuti tvog lokala.', 'CURRENCY_MISMATCH')
  if (pkg.priceMinor < payments.minOnlineAmountMinor(pkg.currency)) throw ApiError.conflict('Cena paketa je ispod minimuma za kartično plaćanje.', 'AMOUNT_TOO_LOW')
  payments.assertPaymentsAvailable()

  const purchase = await FeaturePurchase.create({
    business: business._id,
    owner: business.owner,
    package: pkg._id,
    packageName: pkg.name,
    days: pkg.days,
    priceMinor: pkg.priceMinor,
    currency: pkg.currency,
    source: 'stripe',
    status: 'pending',
    createdBy: actor.id,
  })
  try {
    const owner = await User.findById(business.owner).select('email').lean()
    const session = await payments.createFeatureCheckout(
      { id: purchase.id as string, packageName: pkg.name, days: pkg.days, priceMinor: pkg.priceMinor, currency: pkg.currency, businessId: business.id as string, ownerId: business.owner.toString() },
      { businessName: business.name, email: owner?.email, client: input.client },
    )
    purchase.stripeSessionId = session.id
    await purchase.save()
    if (!session.url) throw new Error('Stripe returned no checkout URL')
    return { purchaseId: purchase.id as string, checkoutUrl: session.url }
  } catch (error) {
    await FeaturePurchase.updateOne({ _id: purchase._id, status: 'pending' }, { $set: { status: 'expired' } })
    throw error
  }
}

/** Return page: shows the purchase, and asks Stripe in case the webhook hasn't arrived yet. */
export async function purchaseStatus(purchaseId: string, actor: Actor) {
  let purchase = Types.ObjectId.isValid(purchaseId) ? await FeaturePurchase.findById(purchaseId) : null
  if (!purchase || (purchase.owner.toString() !== actor.id && actor.role !== 'admin')) throw ApiError.notFound('Kupovina nije pronađena.')
  if (purchase.status === 'pending' && purchase.stripeSessionId && payments.paymentsConfigured()) {
    const session = await payments.retrieveCheckout(purchase.stripeSessionId)
    if (session.payment_status === 'paid') purchase = (await confirmPaid(purchase.id as string, session.id, payments.paymentIntentId(session))) ?? purchase
    else if (session.status === 'expired') purchase = (await markExpired(purchase.id as string)) ?? purchase
  }
  const [row] = await withBusinessNames([purchase.toObject()])
  return row
}

/**
 * Stripe confirmed the payment: activates the featuring. Idempotent — the
 * webhook and the return page may both call it; only the first one counts.
 */
export async function confirmPaid(purchaseId: string, sessionId: string, paymentIntentId?: string): Promise<FeaturePurchaseDoc | null> {
  const purchase = await FeaturePurchase.findOneAndUpdate(
    { _id: purchaseId, status: { $in: ['pending', 'expired'] } },
    { $set: { status: 'paid', paidAt: new Date(), stripeSessionId: sessionId, ...(paymentIntentId ? { paymentIntentId } : {}) } },
    { new: true },
  )
  if (!purchase) return FeaturePurchase.findById(purchaseId)
  const { business, startsAt, endsAt } = await extend(purchase.business, purchase.days)
  purchase.startsAt = startsAt
  purchase.endsAt = endsAt
  await purchase.save()
  void notify(
    [purchase.owner],
    {
      type: 'partner_featured',
      title: `${business.name} je izdvojen partner`,
      body: `Plaćeno: ${purchase.packageName}. Lokal i kese su na vrhu ponude do ${dateLabel(endsAt, business.timezone)}.`,
      link: '/business/promote',
    },
    { email: true },
  )
  return purchase
}

/** The checkout lapsed or failed without payment. */
export function markExpired(purchaseId: string) {
  return FeaturePurchase.findOneAndUpdate({ _id: purchaseId, status: 'pending' }, { $set: { status: 'expired' } }, { new: true })
}

// ---------------------------------------------------------------------------
// Super admin

export async function adminOverview() {
  const now = new Date()
  const [packages, featured, purchases, perCurrency] = await Promise.all([
    FeaturePackage.find().sort({ isActive: -1, currency: 1, days: 1 }).lean(),
    Business.find({ deletedAt: null, featuredUntil: { $gt: now } }).sort({ featuredUntil: 1 }).select('name address featuredUntil owner').lean(),
    FeaturePurchase.find({ status: { $in: ['paid', 'granted', 'revoked'] } }).sort({ createdAt: -1 }).limit(50).lean(),
    Business.aggregate<{ _id: string; n: number }>([{ $match: { deletedAt: null } }, { $group: { _id: '$currency', n: { $sum: 1 } } }]),
  ])
  // A partner only sees packages in its own currency: show how many locations each currency reaches.
  const locations = new Map(perCurrency.map((c) => [c._id, c.n]))
  return {
    packages: packages.map(serializePackage),
    currencies: FEATURE_CURRENCIES.map((code) => ({ code, locations: locations.get(code) ?? 0 })).sort((a, b) => b.locations - a.locations),
    featured: featured.map((b) => ({ id: b._id.toString(), name: b.name, city: b.address.city, featuredUntil: b.featuredUntil!.toISOString() })),
    purchases: await withBusinessNames(purchases),
  }
}

export type PackageInput = { name: string; description?: string; days: number; priceMinor: number; currency: string; isActive?: boolean }

export async function createPackage(input: PackageInput, actor: Actor) {
  if (!FEATURE_CURRENCIES.includes(input.currency)) throw ApiError.badRequest('Valuta nije podržana.', 'INVALID_CURRENCY')
  if (input.priceMinor < payments.minOnlineAmountMinor(input.currency)) throw ApiError.badRequest('Cena je ispod minimuma za kartično plaćanje.', 'AMOUNT_TOO_LOW')
  const pkg = await FeaturePackage.create({ ...input, createdBy: actor.id })
  void audit(actor, { action: 'feature.package.create', targetType: 'feature_package', targetId: pkg._id, summary: `Paket promocije: ${pkg.name} · ${pkg.days} d · ${pkg.priceMinor / 100} ${pkg.currency}` })
  return serializePackage(pkg.toObject())
}

export async function updatePackage(id: string, input: Partial<PackageInput>, actor: Actor) {
  const pkg = Types.ObjectId.isValid(id) ? await FeaturePackage.findById(id) : null
  if (!pkg) throw ApiError.notFound('Paket nije pronađen.')
  if (input.currency && !FEATURE_CURRENCIES.includes(input.currency)) throw ApiError.badRequest('Valuta nije podržana.', 'INVALID_CURRENCY')
  pkg.set(input)
  if (pkg.priceMinor < payments.minOnlineAmountMinor(pkg.currency)) throw ApiError.badRequest('Cena je ispod minimuma za kartično plaćanje.', 'AMOUNT_TOO_LOW')
  await pkg.save()
  void audit(actor, { action: 'feature.package.update', targetType: 'feature_package', targetId: pkg._id, summary: `Paket promocije izmenjen: ${pkg.name}${pkg.isActive ? '' : ' (neaktivan)'}` })
  return serializePackage(pkg.toObject())
}

/** Features a location for free (e.g. a launch partner). Adds to a period already running. */
export async function grant(businessId: string, days: number, actor: Actor) {
  const existing = Types.ObjectId.isValid(businessId) ? await Business.findOne({ _id: businessId, deletedAt: null }) : null
  if (!existing) throw ApiError.notFound('Lokal nije pronađen.')
  const { business, startsAt, endsAt } = await extend(existing._id, days)
  await FeaturePurchase.create({
    business: business._id,
    owner: business.owner,
    packageName: 'Foodnesi tim',
    days,
    priceMinor: 0,
    currency: business.currency,
    source: 'admin',
    status: 'granted',
    startsAt,
    endsAt,
    createdBy: actor.id,
  })
  void audit(actor, { action: 'business.feature.grant', targetType: 'business', targetId: business._id, summary: `Izdvojen partner · ${business.name} · ${days} d (do ${dateLabel(endsAt, business.timezone)})` })
  void notify(
    [business.owner],
    {
      type: 'partner_featured',
      title: `${business.name} je izdvojen partner`,
      body: `Foodnesi tim je izdvojio tvoj lokal: lokal i kese su na vrhu ponude do ${dateLabel(endsAt, business.timezone)}.`,
      link: '/business/promote',
    },
    { email: true },
  )
  return { id: business.id as string, featuredUntil: endsAt.toISOString() }
}

/** Ends the featuring now. Paid periods are not refunded automatically (do it in Stripe if needed). */
export async function revoke(businessId: string, actor: Actor) {
  const business = Types.ObjectId.isValid(businessId) ? await Business.findOneAndUpdate({ _id: businessId }, { $unset: { featuredUntil: 1 } }) : null
  if (!business) throw ApiError.notFound('Lokal nije pronađen.')
  // Cut the periods at "now" (queued ones become empty), so reports show what really ran.
  const now = new Date()
  await FeaturePurchase.updateMany({ business: business._id, status: { $in: ['paid', 'granted'] }, endsAt: { $gt: now } }, [
    { $set: { status: 'revoked', startsAt: { $min: ['$startsAt', now] }, endsAt: now } },
  ])
  void audit(actor, { action: 'business.feature.revoke', targetType: 'business', targetId: business._id, summary: `Uklonjeno izdvajanje · ${business.name}` })
  return { id: business.id as string, featuredUntil: null }
}

// ---------------------------------------------------------------------------
// Catalog

/** Locations featured right now (to list their bags first). */
export async function featuredBusinessIds() {
  return (await Business.find({ featuredUntil: { $gt: new Date() }, deletedAt: null }).select('_id').lean()).map((b) => b._id)
}
