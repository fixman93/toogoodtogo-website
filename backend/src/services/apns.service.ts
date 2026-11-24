/**
 * Native push to the iOS app via Apple Push Notification service (APNs),
 * token-based auth (.p8 key). Plain HTTP/2 from Node — no extra dependency.
 *
 * Debug builds from Xcode get sandbox tokens, TestFlight/App Store builds get
 * production tokens. A token's environment isn't known up front, so the first
 * send tries production and falls back to sandbox, then remembers it.
 */
import { readFileSync } from 'node:fs'
import http2 from 'node:http2'
import jwt from 'jsonwebtoken'
import { env } from '../config/env.js'
import { DeviceToken, type IDeviceToken } from '../models/index.js'

type ApnsEnv = 'production' | 'sandbox'
const HOSTS: Record<ApnsEnv, string> = { production: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' }

let keyCache: string | null | undefined
function privateKey() {
  if (keyCache !== undefined) return keyCache
  try {
    keyCache = env.APNS_PRIVATE_KEY ? env.APNS_PRIVATE_KEY.replace(/\\n/g, '\n') : env.APNS_KEY_FILE ? readFileSync(env.APNS_KEY_FILE, 'utf8') : null
  } catch (error) {
    console.error('APNs key file could not be read', error)
    keyCache = null
  }
  return keyCache
}

export const apnsConfigured = () => !!(env.APNS_KEY_ID && env.APNS_TEAM_ID && privateKey())

/** Apple accepts a provider token for up to 60 min (and rejects refreshing more than every 20). */
let providerToken: { value: string; at: number } | undefined
function authToken() {
  if (!providerToken || Date.now() - providerToken.at > 50 * 60_000) {
    providerToken = { value: jwt.sign({}, privateKey()!, { algorithm: 'ES256', keyid: env.APNS_KEY_ID, issuer: env.APNS_TEAM_ID }), at: Date.now() }
  }
  return providerToken.value
}

const sessions: Partial<Record<ApnsEnv, http2.ClientHttp2Session>> = {}
function session(target: ApnsEnv) {
  const existing = sessions[target]
  if (existing && !existing.closed && !existing.destroyed) return existing
  const created = http2.connect(HOSTS[target])
  const drop = () => {
    if (sessions[target] === created) delete sessions[target]
  }
  created.on('error', drop)
  created.on('goaway', drop)
  created.on('close', drop)
  // Don't keep the process (or a test run) alive just for an idle connection.
  created.unref()
  sessions[target] = created
  return created
}

type Result = { status: number; reason?: string }

function send(target: ApnsEnv, token: string, payload: object): Promise<Result> {
  return new Promise((resolve) => {
    let settled = false
    const done = (r: Result) => {
      if (!settled) (settled = true), resolve(r)
    }
    try {
      const req = session(target).request({
        ':method': 'POST',
        ':path': `/3/device/${token}`,
        authorization: `bearer ${authToken()}`,
        'apns-topic': env.APNS_BUNDLE_ID,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600),
        'content-type': 'application/json',
      })
      let status = 0
      let body = ''
      req.setEncoding('utf8')
      req.on('response', (headers) => (status = Number(headers[':status'])))
      req.on('data', (chunk: string) => (body += chunk))
      req.on('end', () => {
        let reason: string | undefined
        try {
          reason = body ? (JSON.parse(body) as { reason?: string }).reason : undefined
        } catch {
          reason = body.slice(0, 100)
        }
        done({ status, reason })
      })
      req.on('error', (error) => done({ status: 0, reason: error.message }))
      req.setTimeout(10_000, () => {
        req.close()
        done({ status: 0, reason: 'timeout' })
      })
      req.end(JSON.stringify(payload))
    } catch (error) {
      done({ status: 0, reason: error instanceof Error ? error.message : String(error) })
    }
  })
}

/** Token is dead (app removed, permission revoked…): stop sending to it. */
const isGone = (r: Result) => r.status === 410 || r.reason === 'Unregistered' || r.reason === 'DeviceTokenNotForTopic'

/**
 * Sends one notification to these devices. Tapping it opens `link` in the app.
 * Returns the ids of users reached on at least one device.
 */
export async function sendToDevices(devices: (Pick<IDeviceToken, 'token' | 'environment' | 'user'> & { _id: unknown })[], message: { title: string; body?: string; link?: string }) {
  const reached = new Set<string>()
  if (!devices.length || !apnsConfigured()) return reached
  const payload = { aps: { alert: { title: message.title, ...(message.body ? { body: message.body } : {}) }, sound: 'default' }, ...(message.link ? { link: message.link } : {}) }

  await Promise.all(
    devices.map(async (device) => {
      const order: ApnsEnv[] = device.environment ? [device.environment] : ['production', 'sandbox']
      let last: Result = { status: 0 }
      for (const target of order) {
        last = await send(target, device.token, payload)
        if (last.status === 200) {
          reached.add(device.user.toString())
          if (device.environment !== target) await DeviceToken.updateOne({ _id: device._id }, { $set: { environment: target } })
          return
        }
        // A sandbox token sent to production (or the reverse) → try the other one.
        if (last.reason !== 'BadDeviceToken') break
      }
      if (isGone(last) || last.reason === 'BadDeviceToken') await DeviceToken.deleteOne({ _id: device._id })
      else console.error('APNs push failed', last.status, last.reason)
    }),
  )
  return reached
}
