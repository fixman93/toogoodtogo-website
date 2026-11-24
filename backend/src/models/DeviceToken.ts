import { Schema, model, type Types } from 'mongoose'

/** A phone running the native app that registered for push (APNs on iOS). One user can have many. */
export interface IDeviceToken {
  user: Types.ObjectId
  token: string
  platform: 'ios' | 'android'
  /**
   * APNs environment the token belongs to: Xcode/debug builds = sandbox,
   * TestFlight/App Store = production. Learned on the first send.
   */
  environment?: 'production' | 'sandbox'
  createdAt: Date
  updatedAt: Date
}

const deviceTokenSchema = new Schema<IDeviceToken>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    token: { type: String, required: true, unique: true },
    platform: { type: String, enum: ['ios', 'android'], required: true },
    environment: { type: String, enum: ['production', 'sandbox'] },
  },
  { timestamps: true },
)

export const DeviceToken = model<IDeviceToken>('DeviceToken', deviceTokenSchema)
