import { Link, NavLink, Outlet, useLocation as useRouterLocation, useNavigate } from 'react-router'
import { useEffect } from 'react'
import { ArrowLeft } from 'lucide-react'
import { useAuth } from '@/features/auth/auth-context'
import { scannerPrefs } from '@/lib/scanner-prefs'
import { Logo } from '@/components/common/Logo'
import { t } from '@/i18n'
import { cn } from '@/lib/utils'
import { PermissionBanner } from '@/features/permissions/PermissionBanner'
import { TermsUpdateNotice } from '@/features/auth/TermsUpdateNotice'
import { SupportBubble } from '@/features/contact/SupportBubble'
import { usePartnerTermsPending } from '@/features/business/partner-terms'
import { NotificationBell } from '@/features/notifications/NotificationBell'
import { LocationPicker } from './LocationPicker'
import { NAV_ITEMS, OWNER_NAV_ITEMS, PARTNER_NAV_ITEMS } from './nav-items'
import { listenForAppReturn } from '@/lib/payment'
import { listenForPushTaps, refreshNativePush } from '@/lib/push'

/** iOS app: keep this phone's push token current for the signed-in user; a tapped notification opens its screen. */
function NativePush() {
  const { user } = useAuth()
  const navigate = useNavigate()
  useEffect(() => listenForPushTaps((path) => navigate(path)), [navigate])
  useEffect(() => {
    if (user?.id) void refreshNativePush()
  }, [user?.id])
  return null
}

/** iOS/Android: foodnesi://… after paying on Stripe opens the reservation in the app. */
function NativePaymentReturn() {
  const navigate = useNavigate()
  useEffect(() => listenForAppReturn((path) => navigate(path, { replace: true })), [navigate])
  return null
}

function ScrollToTop() {
  const { pathname } = useRouterLocation()
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [pathname])
  return null
}

/**
 * Phone header: back arrow pinned top-left on every screen that isn't a tab
 * (the header is sticky, so it stays reachable however far you scroll).
 */
/** Where "back" goes when there's no previous screen in the app (opened from a push, link or payment return). */
function parentOf(pathname: string) {
  if (pathname.startsWith('/business/')) return '/business'
  if (pathname.startsWith('/reservations/')) return '/reservations'
  if (pathname.startsWith('/support/')) return '/support'
  if (['/impact', '/rewards', '/support', '/kontakt'].includes(pathname)) return '/profile'
  return '/'
}

function HeaderBack({ show }: { show: boolean }) {
  const navigate = useNavigate()
  const { pathname } = useRouterLocation()
  if (!show) return null
  const back = () => {
    // react-router keeps its own history index; 0 means this is the first screen (e.g. opened from a link or push).
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0
    if (idx > 0) navigate(-1)
    else navigate(parentOf(pathname), { replace: true })
  }
  return (
    <button
      type="button"
      onClick={back}
      aria-label={t('common.back')}
      className="flex size-11 items-center justify-center rounded-full hover:bg-muted active:bg-muted"
    >
      <ArrowLeft className="size-5" />
    </button>
  )
}

const LAUNCH_KEY = 'foodnesi.launched'

/**
 * Partners and staff open the app to scan: on launch (the first screen of a
 * session, at "/") go straight to the scanner, unless turned off on the scan page.
 */
function OpenScannerOnLaunch() {
  const { user, isLoading, hasRole } = useAuth()
  const navigate = useNavigate()
  const { pathname } = useRouterLocation()
  useEffect(() => {
    if (isLoading) return
    let firstScreen = false
    try {
      firstScreen = !sessionStorage.getItem(LAUNCH_KEY)
      sessionStorage.setItem(LAUNCH_KEY, '1')
    } catch {
      /* ignore */
    }
    if (firstScreen && pathname === '/' && user && hasRole('business', 'staff') && scannerPrefs.openOnLaunch()) navigate('/business/scan', { replace: true })
    // Only the first screen of the session counts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading])
  return null
}

export function AppShell() {
  const { hasRole } = useAuth()
  const navItems = hasRole('business') ? OWNER_NAV_ITEMS : hasRole('staff') ? PARTNER_NAV_ITEMS : NAV_ITEMS
  // "Nova ponuda" is dimmed until the partner rules are accepted (it opens the acceptance card).
  const termsPending = usePartnerTermsPending()
  const locked = (to: string) => termsPending && to === '/business/new'
  const { pathname } = useRouterLocation()
  const isTabRoot = pathname === '/' || navItems.some(({ to }) => pathname === to || pathname === `${to}/`)
  return (
    <div className="min-h-dvh">
      <ScrollToTop />
      <NativePaymentReturn />
      <NativePush />
      <OpenScannerOnLaunch />
      <header className="sticky top-0 z-30 border-b border-border/60 bg-background/85 pt-safe backdrop-blur-lg">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-2 px-2 md:gap-4 md:px-4">
          {/* Phones: back · location (centred) · bell. Fixed-width sides keep the location centred. */}
          <div className="flex w-11 shrink-0 md:hidden">
            <HeaderBack show={!isTabRoot} />
          </div>
          <Link to="/" className="hidden shrink-0 md:block" aria-label={t('brand.name')}>
            <Logo />
          </Link>
          <div className="flex min-w-0 flex-1 justify-center md:flex-none">
            <LocationPicker className="md:ml-2" />
          </div>
          <nav className="ml-auto hidden items-center gap-1 md:flex" aria-label="Glavna navigacija">
            {navItems.map(({ to, label, Icon, end }) => (
              <NavLink
                key={to}
                to={to}
                end={end}
                className={({ isActive }) =>
                  cn(
                    'flex h-10 items-center gap-2 rounded-full px-3.5 text-sm font-semibold transition-colors',
                    isActive ? 'bg-secondary text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                    locked(to) && 'opacity-50',
                  )
                }
              >
                <Icon className="size-4" />
                {t(label)}
              </NavLink>
            ))}
          </nav>
          <div className="flex w-11 shrink-0 justify-end md:w-auto">
            <NotificationBell />
          </div>
        </div>
      </header>

      {/* Bottom padding: tab bar + support bubble on phones, bubble on larger screens. */}
      <main className="mx-auto max-w-6xl px-4 pt-5 pb-36 md:pb-24">
        <PermissionBanner />
        <TermsUpdateNotice />
        <Outlet />
        <footer className="mt-12 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 border-t pt-5 text-xs text-muted-foreground">
          <span>© {new Date().getFullYear()} Foodnesi</span>
          <Link to="/privacy" className="hover:text-foreground hover:underline">
            {t('legal.privacy')}
          </Link>
          <Link to="/terms" className="hover:text-foreground hover:underline">
            {t('legal.terms')}
          </Link>
          <Link to="/partner-uslovi" className="hover:text-foreground hover:underline">
            {t('legal.partnerTerms')}
          </Link>
          <Link to="/support" className="hover:text-foreground hover:underline">
            {t('profile.support')}
          </Link>
          <Link to="/kontakt" className="hover:text-foreground hover:underline">
            {t('contact.title')}
          </Link>
        </footer>
      </main>

      <SupportBubble />

      <nav
        aria-label="Glavna navigacija"
        className="fixed inset-x-0 bottom-0 z-30 border-t border-border/70 bg-card/95 pb-safe backdrop-blur-lg md:hidden"
      >
        <ul className="mx-auto grid max-w-lg grid-cols-5">
          {navItems.map(({ to, label, Icon, end, highlight }) => (
            <li key={to}>
              <NavLink
                to={to}
                end={end}
                className={({ isActive }) =>
                  cn(
                    'flex h-16 flex-col items-center justify-center gap-1 text-[11px] font-semibold transition-colors',
                    isActive ? 'text-primary' : 'text-muted-foreground',
                    locked(to) && 'opacity-50',
                  )
                }
              >
                {({ isActive }) => (
                  <>
                    {highlight ? (
                      <span className="-mt-1 flex size-10 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-md">
                        <Icon className="size-6" strokeWidth={2.6} />
                      </span>
                    ) : (
                      <span className={cn('flex h-7 w-12 items-center justify-center rounded-full transition-colors', isActive && 'bg-secondary')}>
                        <Icon className="size-5" strokeWidth={isActive ? 2.4 : 2} />
                      </span>
                    )}
                    {t(label)}
                  </>
                )}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  )
}
