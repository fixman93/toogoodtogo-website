import { Schema, model, type HydratedDocument, type Types } from 'mongoose'

/**
 * A promotion package the super admin sells ("Izdvojeni partner"): the location
 * and all its bags are shown first for `days` days. One price per currency, so
 * a partner only sees packages in its own currency.
 */
export interface IFeaturePackage {
  name: string
  description?: string
  days: number
  priceMinor: number
  currency: string
  isActive: boolean
  createdBy: Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const featurePackageSchema = new Schema<IFeaturePackage>(
  {
    name: { type: String, required: true, trim: true, maxlength: 60 },
    description: { type: String, trim: true, maxlength: 300 },
    days: { type: Number, required: true, min: 1, max: 365, validate: Number.isInteger },
    priceMinor: { type: Number, required: true, min: 1, validate: Number.isInteger },
    currency: { type: String, required: true, uppercase: true, minlength: 3, maxlength: 3 },
    isActive: { type: Boolean, default: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
)

export const FeaturePackage = model<IFeaturePackage>('FeaturePackage', featurePackageSchema)

export const FEATURE_PURCHASE_STATUSES = ['pending', 'paid', 'expired', 'granted', 'revoked'] as const
export type FeaturePurchaseStatus = (typeof FEATURE_PURCHASE_STATUSES)[number]

/**
 * One period of featuring a location.
 * - `stripe`: bought by the partner; `pending` until Stripe confirms, then `paid`
 *   (or `expired` when the checkout lapsed);
 * - `admin`: given by the super admin (`granted`, free).
 * `revoked` = the super admin ended the featuring early.
 * Paid online, so it is not part of the monthly statement.
 */
export interface IFeaturePurchase {
  business: Types.ObjectId
  owner: Types.ObjectId
  package?: Types.ObjectId
  /** Copy of the package at the time of purchase (the package may change later). */
  packageName: string
  days: number
  priceMinor: number
  currency: string
  source: 'stripe' | 'admin'
  status: FeaturePurchaseStatus
  /** Set once active: the featuring runs from startsAt to endsAt (queued after an earlier one). */
  startsAt?: Date
  endsAt?: Date
  stripeSessionId?: string
  paymentIntentId?: string
  paidAt?: Date
  createdBy: Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const featurePurchaseSchema = new Schema<IFeaturePurchase>(
  {
    business: { type: Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    package: { type: Schema.Types.ObjectId, ref: 'FeaturePackage' },
    packageName: { type: String, required: true },
    days: { type: Number, required: true, min: 1 },
    priceMinor: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true },
    source: { type: String, enum: ['stripe', 'admin'], required: true },
    status: { type: String, enum: FEATURE_PURCHASE_STATUSES, required: true, default: 'pending' },
    startsAt: Date,
    endsAt: Date,
    stripeSessionId: { type: String, index: true, sparse: true },
    paymentIntentId: String,
    paidAt: Date,
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
)

featurePurchaseSchema.index({ createdAt: -1 })

export type FeaturePurchaseDoc = HydratedDocument<IFeaturePurchase>
export const FeaturePurchase = model<IFeaturePurchase>('FeaturePurchase', featurePurchaseSchema)
