import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { App } from '@capacitor/app'
import { Geolocation } from '@capacitor/geolocation'
import { isNativeApp } from '@/lib/platform'
import { market } from '@/config/markets'
import { t } from '@/i18n'
import { LocationContext, type LocationContextValue, type UserLocation } from './location-context'

const STORAGE_KEY = 'foodnesi.location'
/** "My location" is refreshed on launch and when the app comes back, at most this often. */
const REFRESH_MS = 5 * 60_000

function cityLocation(cityId: string): UserLocation {
  const city = market.cities.find((c) => c.id === cityId) ?? market.cities[0]
  return { lat: city.lat, lng: city.lng, label: city.name, source: city.id }
}

function storedLocation(): UserLocation | null {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored) return JSON.parse(stored) as UserLocation
  } catch {
    /* ignore */
  }
  return null
}

export function LocationProvider({ children }: { children: ReactNode }) {
  const [hadStoredLocation] = useState(() => storedLocation() != null)
  const [location, setLocation] = useState<UserLocation>(() => storedLocation() ?? cityLocation(market.defaultCityId))
  const [isLocating, setIsLocating] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const persist = useCallback((next: UserLocation) => {
    setLocation(next)
    setError(null)
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  }, [])

  // The native Capacitor plugin uses the OS's real, permanently-remembered location
  // permission (CoreLocation/FusedLocationProvider) on iOS/Android; on plain web it
  // falls back to the browser's own geolocation — one API for both.
  const locateDevice = useCallback(async () => {
    if (!window.isSecureContext) {
      setError(t('location.insecure'))
      return false
    }
    setIsLocating(true)
    setError(null)
    try {
      const pos = await Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 15_000, maximumAge: 60_000 })
      persist({ lat: pos.coords.latitude, lng: pos.coords.longitude, label: t('location.current'), source: 'gps' })
      setIsLocating(false)
      return true
    } catch (err) {
      setError((err as { message?: string })?.message?.toLowerCase().includes('denied') ? t('location.denied') : t('location.unavailable'))
      setIsLocating(false)
      return false
    }
  }, [persist])

  // First visit: the device location is the primary choice. Ask once; if it's
  // refused or unavailable, the default city stays selected.
  const triedFirstVisit = useRef(false)
  useEffect(() => {
    if (hadStoredLocation || triedFirstVisit.current || !window.isSecureContext) return
    triedFirstVisit.current = true
    void Geolocation.checkPermissions()
      .then((status) => status.location !== 'denied' && locateDevice())
      .catch(() => locateDevice())
  }, [hadStoredLocation, locateDevice])

  // "My location" (GPS) follows the device: refresh it silently on every launch and when the
  // app/tab comes back to the foreground. Without this the first position was kept forever
  // (e.g. still Serbia after travelling to Bosnia). Never prompts; a chosen city stays as is.
  const lastRefresh = useRef(0)
  const sourceRef = useRef(location.source)
  useEffect(() => {
    sourceRef.current = location.source
  }, [location.source])
  useEffect(() => {
    const refresh = async () => {
      if (sourceRef.current !== 'gps' || !window.isSecureContext || Date.now() - lastRefresh.current < REFRESH_MS) return
      lastRefresh.current = Date.now()
      try {
        if ((await Geolocation.checkPermissions()).location !== 'granted') return
        const pos = await Geolocation.getCurrentPosition({ enableHighAccuracy: false, timeout: 15_000, maximumAge: REFRESH_MS })
        if (sourceRef.current === 'gps') persist({ lat: pos.coords.latitude, lng: pos.coords.longitude, label: t('location.current'), source: 'gps' })
      } catch {
        /* keep the last known position */
      }
    }
    void refresh()
    const onVisible = () => document.visibilityState === 'visible' && void refresh()
    document.addEventListener('visibilitychange', onVisible)
    const resume = isNativeApp() ? App.addListener('resume', () => void refresh()) : null
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      void resume?.then((h) => h.remove())
    }
  }, [persist])

  const value = useMemo<LocationContextValue>(() => {
    const isDeviceLocation = location.source === 'gps'
    return {
      location,
      isDeviceLocation,
      setCity: (id) => persist(cityLocation(id)),
      locateDevice,
      isLocating,
      error,
    }
  }, [location, persist, locateDevice, isLocating, error])

  return <LocationContext.Provider value={value}>{children}</LocationContext.Provider>
}
