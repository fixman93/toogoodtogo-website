import { App } from '@capacitor/app'
import { Browser } from '@capacitor/browser'
import { isNativeApp } from './platform'

/** Custom URL scheme of the iOS/Android app (Info.plist / AndroidManifest.xml). */
export const APP_SCHEME = 'foodnesi'

/** Tells the API where Stripe should send the customer back to. */
export const paymentClient = (): 'web' | 'app' => (isNativeApp() ? 'app' : 'web')

/**
 * Opens Stripe's payment page. Web: the page itself navigates there. App: an
 * in-app browser (Safari View Controller / Chrome Custom Tab — Apple Pay and
 * Google Pay work there, unlike inside the app's web view).
 */
export async function openCheckout(url: string) {
  if (!isNativeApp()) {
    window.location.assign(url)
    return
  }
  await Browser.open({ url, presentationStyle: 'popover' })
}

/** App only: the customer closed the in-app browser by hand (paid or not). Returns the cleanup function. */
export function onCheckoutClosed(callback: () => void) {
  if (!isNativeApp()) return () => {}
  const pending = Browser.addListener('browserFinished', callback)
  return () => void pending.then((h) => h.remove())
}

/**
 * App only: after paying, Stripe → /app-return/… → foodnesi://reservations/<id>?payment=…
 * reopens the app. Closes the in-app browser and shows that reservation.
 * Returns the cleanup function.
 */
export function listenForAppReturn(navigate: (path: string) => void) {
  if (!isNativeApp()) return () => {}
  const pending = App.addListener('appUrlOpen', ({ url }) => {
    if (!url.startsWith(`${APP_SCHEME}://`)) return
    void Browser.close().catch(() => {})
    // foodnesi://reservations/abc?payment=success → /reservations/abc?payment=success
    navigate(`/${url.slice(`${APP_SCHEME}://`.length).replace(/^\/+/, '')}`)
  })
  return () => void pending.then((h) => h.remove())
}
