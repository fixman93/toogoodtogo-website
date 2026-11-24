/**
 * Web push on this device: register the service worker, ask permission,
 * subscribe with the server's VAPID key and send the subscription to the API.
 * iPhone/iPad browser: works only when Foodnesi is added to the home screen (iOS 16.4+).
 * In the iOS app the same functions use native push (APNs) instead.
 */
import { PushNotifications } from '@capacitor/push-notifications'
import { pushApi } from '@/api/services'
import { isNativeApp } from './platform'

const webPushSupported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
const nativePlatform = () => (window as unknown as { Capacitor?: { getPlatform?: () => string } }).Capacitor?.getPlatform?.() === 'android' ? 'android' : 'ios'
/** iOS app: native push (APNs). Android needs Firebase first, so it has no push yet. */
const nativePush = () => isNativeApp() && nativePlatform() === 'ios'

export const pushSupported = () => (isNativeApp() ? nativePush() : webPushSupported())

// ---------------------------------------------------------------------------
// Native app (iOS): the phone's APNs token is sent to the API.

const TOKEN_KEY = 'foodnesi.push.deviceToken'
const savedToken = () => {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

/** Asks iOS for a device token; resolves with it (or null on error / timeout). */
function registerDevice(): Promise<string | null> {
  return new Promise((resolve) => {
    const handles: Promise<{ remove: () => Promise<void> }>[] = []
    const finish = (token: string | null) => {
      clearTimeout(timer)
      handles.forEach((h) => void h.then((x) => x.remove()))
      resolve(token)
    }
    const timer = setTimeout(() => finish(null), 15_000)
    handles.push(PushNotifications.addListener('registration', ({ value }) => finish(value)))
    handles.push(PushNotifications.addListener('registrationError', () => finish(null)))
    void PushNotifications.register().catch(() => finish(null))
  })
}

async function enableNativePush(): Promise<PushResult> {
  // Always ask iOS and register the phone, even if the server can't send yet (no APNs
  // key): the token is stored, and push starts working once the server is configured.
  let { receive } = await PushNotifications.checkPermissions()
  if (receive === 'prompt' || receive === 'prompt-with-rationale') receive = (await PushNotifications.requestPermissions()).receive
  if (receive !== 'granted') return 'denied'
  const token = await registerDevice()
  if (!token) return 'unsupported'
  await pushApi.registerDevice(token, nativePlatform())
  try {
    localStorage.setItem(TOKEN_KEY, token)
  } catch {
    /* ignore */
  }
  return 'enabled'
}

async function disableNativePush() {
  const token = savedToken()
  if (token) await pushApi.unregisterDevice(token).catch(() => undefined)
  try {
    localStorage.removeItem(TOKEN_KEY)
  } catch {
    /* ignore */
  }
}

/** Sign-out in the app: this phone stops getting that account's notifications. */
export function forgetDevice(sessionToken: string | null) {
  if (!isNativeApp()) return
  const token = savedToken()
  try {
    localStorage.removeItem(TOKEN_KEY)
  } catch {
    /* ignore */
  }
  if (token && sessionToken) void pushApi.unregisterDevice(token, sessionToken).catch(() => undefined)
}

/** Native: permission for notifications is granted (the token may still need sending). */
export async function nativePermission(): Promise<'granted' | 'denied' | 'prompt'> {
  const { receive } = await PushNotifications.checkPermissions()
  return receive === 'granted' ? 'granted' : receive === 'denied' ? 'denied' : 'prompt'
}

/**
 * App start (signed in, iOS app): if notifications are allowed, send this phone's
 * token again — it can change (reinstall, restore) and the user may have switched accounts.
 */
export async function refreshNativePush() {
  if (!nativePush()) return
  if ((await nativePermission()) !== 'granted') return
  await enableNativePush().catch(() => undefined)
}

/**
 * Tapping a notification opens its `link` in the app (sent by the API with every push).
 * Returns the cleanup function.
 */
export function listenForPushTaps(navigate: (path: string) => void) {
  if (!nativePush()) return () => {}
  const handle = PushNotifications.addListener('pushNotificationActionPerformed', ({ notification }) => {
    const link = (notification.data as { link?: unknown } | undefined)?.link
    if (typeof link === 'string' && link.startsWith('/')) navigate(link)
  })
  return () => void handle.then((h) => h.remove())
}

// ---------------------------------------------------------------------------
// Web push (browsers).

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return
  void navigator.serviceWorker.register('/sw.js').catch(() => undefined)
}

function urlBase64ToUint8Array(base64: string) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4)
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

/** Truthy when this device gets push (web: the subscription; app: the saved device token). */
export async function currentSubscription(): Promise<{ endpoint: string } | null> {
  if (isNativeApp()) return nativePush() && savedToken() && (await nativePermission()) === 'granted' ? { endpoint: savedToken()! } : null
  if (!webPushSupported()) return null
  const reg = await navigator.serviceWorker.ready
  return reg.pushManager.getSubscription()
}

export type PushResult = 'enabled' | 'unsupported' | 'denied' | 'server-disabled'

export async function enablePush(): Promise<PushResult> {
  if (isNativeApp()) return nativePush() ? enableNativePush() : 'unsupported'
  if (!webPushSupported()) return 'unsupported'
  const { enabled, publicKey } = await pushApi.key()
  if (!enabled || !publicKey) return 'server-disabled'
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') return 'denied'
  const reg = await navigator.serviceWorker.ready
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) }))
  await pushApi.subscribe(sub.toJSON())
  return 'enabled'
}

export async function disablePush() {
  if (isNativeApp()) return disableNativePush()
  if (!webPushSupported()) return
  const reg = await navigator.serviceWorker.ready
  const sub = await reg.pushManager.getSubscription()
  if (!sub) return
  await pushApi.unsubscribe(sub.endpoint).catch(() => undefined)
  await sub.unsubscribe()
}
