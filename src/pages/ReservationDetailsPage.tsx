import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { QRCodeSVG } from 'qrcode.react'
import { Link, useLocation as useRouterLocation, useParams, useSearchParams } from 'react-router'
import { ArrowLeft, CalendarClock, CheckCircle2, CreditCard, ExternalLink, Info, Leaf, Loader2, MapPin, ReceiptText, Send, Sparkles, Star, Truck, Camera, X, MapPinCheck } from 'lucide-react'
import type { Reservation } from '@/api/types'
import { ApiError } from '@/api/client'
import { RequireAuth } from '@/components/common/RequireAuth'
import { SafeImage } from '@/components/common/SafeImage'
import { EmptyState, ErrorState } from '@/components/common/StateViews'
import { StatusBadge } from '@/components/reservations/StatusBadge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { useAddReview, useUploadImage, useBusiness, useCancelReservation, usePickupCheck, useReservation, useShareReservation, useSyncPayment } from '@/hooks/api'
import { t } from '@/i18n'
import { formatMoney, formatPickupWindow, formatTime } from '@/lib/format'
import { pickupQrValue } from '@/lib/pickup'
import { directionsUrl } from '@/lib/geo'
import { DeliveryTracker } from '@/features/delivery/DeliveryTracker'
import { useArrivalCheck } from '@/features/reservations/useArrivalCheck'
import { onCheckoutClosed, openCheckout } from '@/lib/payment'

/** How it's paid, as the customer should read it. */
function paymentLabel(r: Reservation) {
  if (r.payment.status === 'refunded') return t('reservations.payment.refunded')
  if (r.payment.method === 'online' && r.payment.status === 'paid') return t('pay.paidOnline')
  if (r.payment.method === 'pay_at_pickup' && r.status !== 'collected') return t('pay.payAtShop')
  return t(`reservations.payment.${r.payment.status}`)
}

/** Bags are held but not paid yet: back to Stripe's payment page. */
function PaymentPending({ reservation: r, checking, interrupted }: { reservation: Reservation; checking: boolean; interrupted: boolean }) {
  const amount = r.payment.amountMinor ?? r.totalMinor + (r.delivery?.feeMinor ?? 0)
  const [opened, setOpened] = useState(false)
  if (checking) {
    return (
      <div role="status" className="flex items-center gap-3 rounded-2xl bg-secondary p-4 font-semibold">
        <Loader2 className="size-5 shrink-0 animate-spin" />
        {t('pay.checking')}
      </div>
    )
  }
  return (
    <Card className="space-y-3 border-accent p-5">
      <p className="flex items-center gap-2 text-lg font-extrabold">
        <CreditCard className="size-5 text-primary" />
        {t('pay.pendingTitle')}
      </p>
      {interrupted && <p className="text-sm font-semibold text-destructive">{t('pay.cancelled')}</p>}
      {r.payment.holdExpiresAt && <p className="text-sm text-muted-foreground">{t('pay.pendingText', { time: formatTime(r.payment.holdExpiresAt, r.timezone) })}</p>}
      <p className="text-xs text-muted-foreground">{t('pay.qrAfterPayment')}</p>
      {r.payment.checkoutUrl && (
        <Button
          size="lg"
          className="w-full"
          onClick={() => {
            setOpened(true)
            void openCheckout(r.payment.checkoutUrl!)
          }}
        >
          {t('pay.payNow', { amount: formatMoney(amount, r.currency) })}
        </Button>
      )}
      {opened && <p className="text-center text-xs text-muted-foreground">{t('pay.openedInBrowser')}</p>}
    </Card>
  )
}

function Details() {
  const { id } = useParams()
  const routerLocation = useRouterLocation()
  const justReserved = (routerLocation.state as { justReserved?: boolean } | null)?.justReserved
  const { data: r, isLoading, isError, error, refetch } = useReservation(id)
  const { data: business } = useBusiness(r?.business.id)
  const cancel = useCancelReservation()
  const arrival = useArrivalCheck(r)
  const [confirming, setConfirming] = useState(false)
  const queryClient = useQueryClient()
  const [search, setSearch] = useSearchParams()
  const paymentReturn = search.get('payment') as 'success' | 'cancel' | null
  const pending = r?.status === 'pending_payment'

  // Back from Stripe (or the app came back to the foreground while unpaid): ask the
  // server to check the payment now instead of waiting for the webhook.
  const sync = useSyncPayment()
  const syncPayment = sync.mutate
  useEffect(() => {
    if (!id || !pending) return
    if (paymentReturn === 'success') syncPayment(id)
    const onVisible = () => document.visibilityState === 'visible' && syncPayment(id)
    document.addEventListener('visibilitychange', onVisible)
    // iOS/Android: the in-app payment browser was closed.
    const stopListening = onCheckoutClosed(() => syncPayment(id))
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      stopListening()
    }
  }, [id, pending, paymentReturn, syncPayment])
  // Drop ?payment=success once confirmed, so a reload doesn't show it again.
  useEffect(() => {
    if (paymentReturn === 'success' && r && !pending) setSearch({}, { replace: true, state: { justReserved: r.status === 'confirmed' } })
  }, [paymentReturn, r, pending, setSearch])

  // When the shop scans the code, polling flips the status to "collected":
  // refresh lists so history and profile stats include the new pickup, and
  // flag it as a just-now transition (not a revisit) for the rewards nudge below.
  const previousStatus = useRef(r?.status)
  const [justCollected, setJustCollected] = useState(false)
  useEffect(() => {
    if (previousStatus.current && previousStatus.current !== r?.status) {
      queryClient.invalidateQueries({ queryKey: ['reservations', 'list'] })
      if (previousStatus.current === 'confirmed' && r?.status === 'collected') {
        setJustCollected(true)
        queryClient.invalidateQueries({ queryKey: ['rewards'] })
      }
    }
    previousStatus.current = r?.status
  }, [r?.status, queryClient])

  if (isLoading) return <Skeleton className="h-96 rounded-3xl" />
  if (isError) {
    if (error instanceof ApiError && error.status === 404) return <EmptyState icon={ReceiptText} title={t('reservations.notFound')} />
    return <ErrorState onRetry={() => refetch()} />
  }
  if (!r) return null

  const active = r.status === 'confirmed' || r.status === 'pending_payment'

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      {pending && (
        <PaymentPending
          reservation={r}
          checking={sync.isPending || (paymentReturn === 'success' && sync.isIdle)}
          interrupted={paymentReturn === 'cancel'}
        />
      )}
      {r.status === 'cancelled' && r.payment.status === 'refunded' && (
        <div role="status" className="rounded-2xl bg-muted p-4 text-sm font-semibold">
          {t('pay.refunded')}
        </div>
      )}
      {justReserved && r.status === 'confirmed' && (
        <div role="status" className="flex items-center gap-3 rounded-2xl bg-success/12 p-4 font-semibold text-success">
          <CheckCircle2 className="size-6 shrink-0" />
          {t('offer.reserved')}
        </div>
      )}
      {/* Asked first: it's why the customer opened this reservation from the notification. */}
      <PickupCheck reservation={r} />
      {r.delivery && active && <DeliveryTracker reservation={r} />}
      {r.status === 'collected' && (
        <div role="status" className="flex items-start gap-4 rounded-2xl bg-success/12 p-5">
          <span className="flex size-12 shrink-0 items-center justify-center rounded-full bg-success text-white">
            <CheckCircle2 className="size-7" />
          </span>
          <div>
            <p className="text-lg font-extrabold text-success">{r.delivery ? t('track.delivered') : t('reservations.collectedTitle')}</p>
            <p className="mt-0.5 flex items-center gap-1.5 text-sm text-foreground/80">
              <Leaf className="size-4 shrink-0 text-success" />
              {t('reservations.collectedText', {
                count: t('offer.bags', { count: r.quantity }),
                amount: formatMoney((r.originalUnitPriceMinor - r.unitPriceMinor) * r.quantity, r.currency),
              })}
            </p>
            {r.collectedAt && (
              <p className="mt-1 text-xs text-muted-foreground">{t('reservations.collectedAt', { time: formatTime(r.collectedAt, r.timezone) })}</p>
            )}
            {justCollected && (
              <Link to="/rewards" className="mt-2 flex items-center gap-1 text-sm font-bold text-success underline">
                <Sparkles className="size-4" />
                {t('rewards.earnedHint')}
              </Link>
            )}
          </div>
        </div>
      )}
      {cancel.isSuccess && (
        <div role="status" className="rounded-2xl bg-muted p-4 text-sm font-semibold">
          {t('reservations.cancelled')}
        </div>
      )}

      <Card className="overflow-hidden">
        <div className="flex items-center gap-4 p-5">
          <SafeImage src={r.business.logoUrl} alt="" className="size-14 shrink-0 rounded-full" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-lg font-bold">{r.business.name}</p>
            <p className="truncate text-sm text-muted-foreground">
              {r.quantity} × {r.offer.title}
            </p>
          </div>
          <StatusBadge status={r.status} />
        </div>

        {active && !pending && (
          <div className="mx-5 mb-5 rounded-2xl border-2 border-dashed border-primary/30 bg-secondary/60 p-5 text-center">
            <div className="mx-auto w-fit rounded-2xl bg-white p-3 shadow-sm">
              <QRCodeSVG value={pickupQrValue(r.id, r.code)} size={184} level="M" marginSize={0} fgColor="#0f3d2e" title={r.code} />
            </div>
            <p className="mt-4 text-xs font-semibold tracking-wider text-muted-foreground uppercase">{t('reservations.code')}</p>
            <p className="mt-1 font-mono text-3xl font-extrabold tracking-widest text-primary">{r.code}</p>
            <p className="mt-2 text-sm text-muted-foreground">{r.delivery ? t('track.qrHint') : t('reservations.qrHint')}</p>
            <p className="mx-auto mt-3 flex max-w-sm items-start justify-center gap-1.5 text-xs text-muted-foreground">
              <Info className="mt-0.5 size-3.5 shrink-0" />
              {t('reservations.noGuarantee')}
            </p>
            {arrival.state === 'arrived' && (
              <p role="status" className="mx-auto mt-3 flex w-fit items-center gap-1.5 rounded-full bg-success/15 px-3 py-1.5 text-sm font-semibold text-success">
                <MapPinCheck className="size-4" />
                {t('arrival.here')}
              </p>
            )}
            {arrival.state === 'ask' && (
              <div className="mt-3 space-y-1">
                <Button size="sm" variant="outline" onClick={arrival.start}>
                  <MapPinCheck />
                  {t('arrival.confirm')}
                </Button>
                <p className="text-xs text-muted-foreground">{t('arrival.hint')}</p>
              </div>
            )}
          </div>
        )}

        <dl className="divide-y border-t text-sm">
          <div className="flex items-center gap-3 px-5 py-4">
            <CalendarClock className="size-5 shrink-0 text-primary" />
            <dt className="sr-only">{t('offer.pickup')}</dt>
            <dd className="font-semibold">{formatPickupWindow(r.pickupStart, r.pickupEnd, r.timezone)}</dd>
          </div>
          {r.delivery ? (
            <div className="flex items-start gap-3 px-5 py-4">
              <Truck className="size-5 shrink-0 text-primary" />
              <dt className="sr-only">{t('delivery.address')}</dt>
              <dd className="flex-1">
                <span className="font-semibold">{r.delivery.address}</span>
                {r.delivery.note && <span className="block text-muted-foreground">{r.delivery.note}</span>}
              </dd>
            </div>
          ) : (
            <div className="flex items-center gap-3 px-5 py-4">
              <MapPin className="size-5 shrink-0 text-primary" />
              <dt className="sr-only">{t('offer.address')}</dt>
              <dd className="flex-1">
                {r.business.address.street}, {r.business.address.city}
              </dd>
              <a href={directionsUrl(r.business.location)} target="_blank" rel="noreferrer" className="flex items-center gap-1 font-semibold text-primary">
                {t('offer.directions')}
                <ExternalLink className="size-3.5" />
              </a>
            </div>
          )}
          <div className="flex items-center justify-between px-5 py-4">
            <dt className="text-muted-foreground">{paymentLabel(r)}</dt>
            <dd className="text-right">
              <span className="block text-xs text-muted-foreground line-through">{formatMoney(r.originalUnitPriceMinor * r.quantity, r.currency)}</span>
              {!!r.discountMinor && (
                <span className="block text-xs font-semibold text-success">
                  {t('reservations.discount', { code: r.promoCode ?? '' })}: −{formatMoney(r.discountMinor, r.currency)}
                </span>
              )}
              {r.delivery && (
                <span className="block text-xs text-muted-foreground">
                  {t('track.fee')}: {r.delivery.feeMinor ? formatMoney(r.delivery.feeMinor, r.currency) : t('delivery.free')}
                </span>
              )}
              <span className="text-lg font-extrabold">
                {t('reservations.total')}: {formatMoney(r.payment.method === 'online' ? (r.payment.amountMinor ?? r.totalMinor + (r.delivery?.feeMinor ?? 0)) : r.amountDueMinor, r.currency)}
              </span>
            </dd>
          </div>
        </dl>
      </Card>

      {r.status === 'collected' && <ReviewForm reservation={r} />}
      {active && !pending && <ShareWithFriend reservationId={r.id} />}
      <Link to={`/support?reservation=${r.id}`} className="block text-center text-sm font-semibold text-muted-foreground underline">
        {t('profile.support')}
      </Link>

      {business?.collectionInstructions && active && !r.delivery && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Info className="size-5 text-primary" />
              {t('offer.instructions')}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-sm leading-relaxed">{business.collectionInstructions}</CardContent>
        </Card>
      )}

      {active &&
        (r.canCancel ? (
          confirming ? (
            <Card className="space-y-3 p-5 text-center">
              <p className="font-semibold">{t('reservations.cancelConfirm')}</p>
              <div className="flex gap-2">
                <Button variant="outline" className="flex-1" onClick={() => setConfirming(false)}>
                  {t('reservations.cancelNo')}
                </Button>
                <Button
                  variant="destructive"
                  className="flex-1"
                  disabled={cancel.isPending}
                  onClick={() => cancel.mutate(r.id, { onSettled: () => setConfirming(false) })}
                >
                  {cancel.isPending && <Loader2 className="animate-spin" />}
                  {t('reservations.cancelYes')}
                </Button>
              </div>
            </Card>
          ) : (
            <Button variant="ghost" className="w-full text-destructive hover:bg-destructive/10" onClick={() => setConfirming(true)}>
              {t('reservations.cancel')}
            </Button>
          )
        ) : (
          <p className="text-center text-sm text-muted-foreground">{t('reservations.cannotCancel')}</p>
        ))}
      {cancel.isError && (
        <p role="alert" className="text-center text-sm text-destructive">
          {cancel.error instanceof ApiError ? cancel.error.message : t('common.errorText')}
        </p>
      )}
    </div>
  )
}

/** 1–5 stars + optional comment, shown once after pickup. */
const PICKUP_CHECK_DAYS = 7

/**
 * Expired without a recorded hand-over: ask the customer. "Yes" counts the
 * pickup (points, review) — so a bag handed over without scanning isn't lost.
 */
function PickupCheck({ reservation: r }: { reservation: Reservation }) {
  const answer = usePickupCheck()
  const [now] = useState(() => Date.now())
  const open = r.status === 'expired' && r.pickupCheck && !r.pickupCheck.answer && now - new Date(r.pickupEnd).getTime() < PICKUP_CHECK_DAYS * 86_400_000
  if (r.pickupCheck?.answer === 'not_collected') return <p className="text-center text-sm text-muted-foreground">{t('pickupCheck.thanks')}</p>
  if (!open) return null
  return (
    <Card className="space-y-3 border-2 border-primary/30 p-5">
      <p className="text-lg font-extrabold">{t('pickupCheck.title')}</p>
      <p className="text-sm text-muted-foreground">{t('pickupCheck.text', { business: r.business.name })}</p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button className="h-12 w-full sm:w-auto sm:flex-1" disabled={answer.isPending} onClick={() => answer.mutate({ id: r.id, answer: 'collected' })}>
          {answer.isPending ? <Loader2 className="animate-spin" /> : <CheckCircle2 />}
          {t('pickupCheck.yes')}
        </Button>
        <Button variant="outline" className="h-12 w-full sm:w-auto sm:flex-1" disabled={answer.isPending} onClick={() => answer.mutate({ id: r.id, answer: 'not_collected' })}>
          {t('pickupCheck.no')}
        </Button>
      </div>
      {answer.isError && (
        <p role="alert" className="text-sm font-semibold text-destructive">
          {answer.error instanceof ApiError ? answer.error.message : t('common.errorText')}
        </p>
      )}
    </Card>
  )
}

function ReviewForm({ reservation }: { reservation: Reservation }) {
  const [rating, setRating] = useState(0)
  const [comment, setComment] = useState('')
  const [photos, setPhotos] = useState<string[]>([])
  const add = useAddReview(reservation.business.id)
  const upload = useUploadImage('review')
  const fileInput = useRef<HTMLInputElement>(null)
  // Keep the thank-you visible even after the refetch marks it as reviewed.
  if (!add.isSuccess && reservation.reviewed) return null
  if (add.isSuccess) {
    return (
      <div role="status" className="flex items-center gap-3 rounded-2xl bg-success/12 p-4 font-semibold text-success">
        <CheckCircle2 className="size-5" />
        {t('reservations.rateThanks')}
      </div>
    )
  }
  return (
    <Card className="space-y-3 p-5">
      <div>
        <p className="font-bold">{t('reservations.rateTitle')}</p>
        <p className="text-sm text-muted-foreground">{t('reservations.rateText')}</p>
      </div>
      <div className="flex gap-1" role="radiogroup" aria-label={t('reservations.rateTitle')}>
        {[1, 2, 3, 4, 5].map((value) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={rating === value}
            aria-label={`${value}/5`}
            onClick={() => setRating(value)}
            className="flex size-11 items-center justify-center rounded-full hover:bg-muted"
          >
            <Star className={value <= rating ? 'size-7 fill-warning text-warning' : 'size-7 text-border'} />
          </button>
        ))}
      </div>
      <Textarea value={comment} onChange={(e) => setComment(e.target.value)} maxLength={1000} placeholder={t('reservations.ratePlaceholder')} className="min-h-20" />
      {/* "Šta je bilo u kesi" — photos help others decide. */}
      <div className="space-y-2">
        <p className="text-sm font-semibold">{t('photos.add')}</p>
        <div className="flex flex-wrap gap-2">
          {photos.map((url) => (
            <span key={url} className="relative">
              <img src={url} alt="" className="size-20 rounded-xl object-cover" />
              <button
                type="button"
                aria-label={t('photos.remove')}
                onClick={() => setPhotos((p) => p.filter((x) => x !== url))}
                className="absolute -top-2 -right-2 rounded-full bg-foreground p-1 text-background"
              >
                <X className="size-3.5" />
              </button>
            </span>
          ))}
          {photos.length < 3 && (
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              disabled={upload.isPending}
              className="flex size-20 flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed text-xs text-muted-foreground"
            >
              {upload.isPending ? <Loader2 className="size-5 animate-spin" /> : <Camera className="size-5" />}
              {t('photos.addShort')}
            </button>
          )}
        </div>
        <input
          ref={fileInput}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) upload.mutate(file, { onSuccess: ({ url }) => setPhotos((p) => [...p, url].slice(0, 3)) })
          }}
        />
        {upload.isError && (
          <p role="alert" className="text-xs text-destructive">
            {upload.error instanceof ApiError ? upload.error.message : t('common.errorText')}
          </p>
        )}
      </div>
      {add.isError && (
        <p role="alert" className="text-sm text-destructive">
          {add.error instanceof ApiError ? add.error.message : t('common.errorText')}
        </p>
      )}
      <Button
        disabled={!rating || add.isPending}
        onClick={() => add.mutate({ reservationId: reservation.id, rating, comment: comment.trim() || undefined, photos: photos.length ? photos : undefined })}
      >
        {add.isPending && <Loader2 className="animate-spin" />}
        {t('reservations.rateSubmit')}
      </Button>
    </Card>
  )
}

/** "Send to a friend": a secret link with this pickup's QR code. */
function ShareWithFriend({ reservationId }: { reservationId: string }) {
  const share = useShareReservation()
  const [link, setLink] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const onShare = async () => {
    const { token } = await share.mutateAsync(reservationId)
    const url = `${window.location.origin}/pickup/${token}`
    setLink(url)
    if (navigator.share) {
      try {
        await navigator.share({ title: t('pickup.title'), text: t('reservations.shareMessage'), url })
        return
      } catch {
        /* user closed the share sheet — fall back to copying */
      }
    }
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
    } catch {
      /* clipboard blocked: the link is shown below */
    }
  }

  return (
    <Card className="space-y-3 p-5">
      <p className="text-sm text-muted-foreground">{t('reservations.shareText')}</p>
      <Button variant="outline" className="w-full" disabled={share.isPending} onClick={onShare}>
        {share.isPending ? <Loader2 className="animate-spin" /> : <Send />}
        {t('reservations.share')}
      </Button>
      {link && (
        <div className="space-y-1">
          <input readOnly value={link} onFocus={(e) => e.target.select()} className="w-full rounded-lg border bg-muted px-3 py-2 font-mono text-xs" aria-label="Link" />
          {copied && <p className="text-xs font-semibold text-success">{t('reservations.shareCopied')}</p>}
        </div>
      )}
    </Card>
  )
}

export function ReservationDetailsPage() {
  return (
    <div>
      <Button asChild variant="ghost" className="mb-3 -ml-3">
        <Link to="/reservations">
          <ArrowLeft />
          {t('reservations.title')}
        </Link>
      </Button>
      <RequireAuth>
        <Details />
      </RequireAuth>
    </div>
  )
}
