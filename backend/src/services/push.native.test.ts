import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { resetTestDb, startTestDb, stopTestDb } from '../test/db.js'
import { makeCustomer } from '../test/fixtures.js'
import { DeviceToken } from '../models/index.js'
import * as apns from './apns.service.js'
import { notify } from './notification.service.js'
import * as push from './push.service.js'

// Apple is never called in tests.
vi.mock('./apns.service.js', () => ({
  apnsConfigured: () => true,
  sendToDevices: vi.fn(async (devices: { user: { toString(): string } }[]) => new Set(devices.map((d) => d.user.toString()))),
}))

describe('native push (iOS app)', () => {
  beforeAll(startTestDb, 60_000)
  afterEach(async () => {
    vi.clearAllMocks()
    await resetTestDb()
  })
  afterAll(stopTestDb)

  it('sends notifications to the phones of the user, with the link to open', async () => {
    const { user, actor } = await makeCustomer()
    await push.registerDevice(actor, { token: 'a'.repeat(64), platform: 'ios' })

    await notify([user._id], { type: 'reservation_confirmed', title: 'Plaćeno i rezervisano · FN-TEST', body: '1 × Kesa', link: '/reservations/x' })

    expect(apns.sendToDevices).toHaveBeenCalledTimes(1)
    const [devices, message] = vi.mocked(apns.sendToDevices).mock.calls[0]
    expect(devices.map((d) => d.token)).toEqual(['a'.repeat(64)])
    expect(message).toMatchObject({ title: 'Plaćeno i rezervisano · FN-TEST', link: '/reservations/x' })
  })

  it('moves a phone to the account that signed in last, and forgets it on sign-out', async () => {
    const first = await makeCustomer()
    const second = await makeCustomer()
    const token = 'b'.repeat(64)
    await push.registerDevice(first.actor, { token, platform: 'ios' })
    await push.registerDevice(second.actor, { token, platform: 'ios' })
    expect(await DeviceToken.find({ token }).lean()).toMatchObject([{ user: second.user._id }])

    await push.unregisterDevice(second.actor, token)
    expect(await DeviceToken.countDocuments({ token })).toBe(0)
  })

  it('respects users who turned push off', async () => {
    const { user, actor } = await makeCustomer()
    await push.registerDevice(actor, { token: 'c'.repeat(64), platform: 'ios' })
    await user.updateOne({ $set: { 'notificationPrefs.push': false } })
    await notify([user._id], { type: 'reservation_confirmed', title: 'x' })
    expect(apns.sendToDevices).not.toHaveBeenCalled()
  })
})
