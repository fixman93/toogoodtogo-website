import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router'
import { BarChart3, CheckCircle2, Clock, CreditCard, Loader2, Megaphone, TrendingUp, XCircle } from 'lucide-react'
import { ApiError } from '@/api/client'
import type { PartnerFeaturing } from '@/api/types'
import { EmptyState, ErrorState } from '@/components/common/StateViews'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { NativeSelect } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { PartnerPageShell } from '@/features/business/PartnerPageShell'
import { useFeatureCheckout, useFeaturePurchase, usePartnerFeaturing } from '@/hooks/api'
import { t } from '@/i18n'
import { formatDate, formatMoney } from '@/lib/format'
import { onCheckoutClosed, openCheckout, paymentClient } from '@/lib/payment'
import { cn } from '@/lib/utils'

/** Back from Stripe (?purchase=…): waits for the payment to be confirmed. */
function PurchaseResult({ id, onDismiss }: { id: string; onDismiss: () => void }) {
  const { data } = useFeaturePurchase(id)
  if (!data) return null
  const view =
    data.status === 'paid'
      ? { icon: CheckCircle2, tone: 'border-success/40 bg-success/10', text: t('feature.paid', { name: data.businessName ?? '', date: data.endsAt ? formatDate(data.endsAt) : '' }) }
      : data.status === 'pending'
        ? { icon: Loader2, tone: 'bg-muted', text: t('feature.waiting') }
        : { icon: XCircle, tone: 'border-destructive/30 bg-destructive/5', text: t('feature.notPaid') }
  const Icon = view.icon
  return (
    <Card className={`flex items-start gap-3 p-4 ${view.tone}`} role="status">
      <Icon className={`mt-0.5 size-5 shrink-0 ${data.status === 'pending' ? 'animate-spin' : ''}`} />
      <p className="flex-1 text-sm font-semibold">{view.text}</p>
      {data.status !== 'pending' && (
        <button type="button" onClick={onDismiss} className="text-xs font-semibold text-muted-foreground hover:text-foreground">
          {t('common.close')}
        </button>
      )}
    </Card>
  )
}

/** Percentage change vs. the same span before the promotion; null when there's nothing to compare with. */
function change(now: number, before: number) {
  if (before === 0) return null
  return Math.round(((now - before) / before) * 100)
}

function Stat({ label, value, now, before }: { label: string; value: string; now: number; before: number }) {
  const pct = change(now, before)
  return (
    <div className="rounded-xl bg-muted/60 p-2.5">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-lg font-extrabold">{value}</p>
      <p className={cn('text-[11px] font-semibold', pct == null ? 'text-muted-foreground' : pct >= 0 ? 'text-success' : 'text-destructive')}>
        {pct == null ? t('feature.report.before', { value: String(before) }) : t('feature.report.change', { pct: `${pct > 0 ? '+' : ''}${pct}` })}
      </p>
    </div>
  )
}

/** Partner report: each promotion period with reservations, bags, revenue and customers, vs. the days before it. */
function Report({ purchases }: { purchases: PartnerFeaturing['purchases'] }) {
  const done = purchases.filter((p) => p.status !== 'pending' && p.status !== 'expired')
  if (!done.length) return null
  return (
    <section className="space-y-2">
      <h2 className="flex items-center gap-2 font-bold">
        <BarChart3 className="size-4 text-primary" />
        {t('feature.report.title')}
      </h2>
      <p className="text-xs text-muted-foreground">{t('feature.report.hint')}</p>
      {done.map((p) => {
        const r = p.report
        return (
          <Card key={p.id} className="space-y-3 p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate font-semibold">
                  {p.businessName} · {p.packageName}
                </p>
                <p className="text-xs text-muted-foreground">
                  {p.startsAt && p.endsAt ? `${formatDate(p.startsAt)} – ${formatDate(p.endsAt)}` : formatDate(p.createdAt)} · {t('feature.days', { count: p.days })}
                </p>
              </div>
              <div className="shrink-0 text-right">
                <Badge variant={r?.state === 'running' ? 'success' : r?.state === 'upcoming' ? 'secondary' : 'muted'}>
                  {p.status === 'revoked' ? t('feature.status.revoked') : t(`feature.report.state.${r?.state ?? 'finished'}`)}
                </Badge>
                <p className="mt-1 text-xs text-muted-foreground">{p.source === 'admin' ? t('feature.status.granted') : formatMoney(p.priceMinor, p.currency)}</p>
              </div>
            </div>
            {r?.during && r.before ? (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <Stat label={t('feature.report.reservations')} value={String(r.during.reservations)} now={r.during.reservations} before={r.before.reservations} />
                <Stat label={t('feature.report.bags')} value={String(r.during.bags)} now={r.during.bags} before={r.before.bags} />
                <Stat label={t('feature.report.revenue')} value={formatMoney(r.during.revenueMinor, p.currency)} now={r.during.revenueMinor} before={r.before.revenueMinor} />
                <Stat label={t('feature.report.customers')} value={String(r.during.customers)} now={r.during.customers} before={r.before.customers} />
              </div>
            ) : (
              r?.state === 'upcoming' && <p className="text-sm text-muted-foreground">{t('feature.report.upcoming')}</p>
            )}
          </Card>
        )
      })}
    </section>
  )
}

function Promote() {
  const [params, setParams] = useSearchParams()
  const returned = params.get('purchase')
  const { data, isLoading, isError, refetch } = usePartnerFeaturing()
  const checkout = useFeatureCheckout()
  const [businessId, setBusinessId] = useState<string>()
  // App: the in-app browser was closed — show this purchase's state even without the redirect.
  const [started, setStarted] = useState<string | null>(null)
  useEffect(() => onCheckoutClosed(() => started && setParams({ purchase: started }, { replace: true })), [started, setParams])

  if (isLoading) return <Skeleton className="h-72 rounded-2xl" />
  if (isError || !data) return <ErrorState onRetry={() => refetch()} />
  if (!data.locations.length) return <EmptyState icon={Megaphone} title={t('feature.noLocations')} />

  const location = data.locations.find((l) => l.id === businessId) ?? data.locations[0]
  const buy = (packageId: string) =>
    checkout.mutate(
      { businessId: location.id, packageId, client: paymentClient() },
      {
        onSuccess: ({ purchaseId, checkoutUrl }) => {
          setStarted(purchaseId)
          void openCheckout(checkoutUrl)
        },
      },
    )

  return (
    <div className="space-y-5">
      {returned && <PurchaseResult id={returned} onDismiss={() => setParams({}, { replace: true })} />}

      <Card className="space-y-3 p-4">
        <p className="flex items-start gap-2 text-sm">
          <TrendingUp className="mt-0.5 size-4 shrink-0 text-primary" />
          {t('feature.what')}
        </p>
        {data.locations.length > 1 && (
          <NativeSelect value={location.id} onChange={(e) => setBusinessId(e.target.value)} aria-label={t('feature.location')}>
            {data.locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name} · {l.city}
              </option>
            ))}
          </NativeSelect>
        )}
        {location.featuredUntil ? (
          <p className="flex items-center gap-2 text-sm font-semibold text-success">
            <CheckCircle2 className="size-4" />
            {t('feature.activeUntil', { name: location.name, date: formatDate(location.featuredUntil) })}
          </p>
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Clock className="size-4" />
            {t('feature.notActive', { name: location.name })}
          </p>
        )}
      </Card>

      {!data.packages.length ? (
        <EmptyState icon={Megaphone} title={t('feature.noPackages')} text={t('feature.noPackagesText')} className="rounded-2xl border bg-card py-10" />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {data.packages.map((p) => (
            <Card key={p.id} className="flex flex-col gap-3 p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-bold">{p.name}</p>
                  <Badge variant="secondary" className="mt-1">
                    {t('feature.days', { count: p.days })}
                  </Badge>
                </div>
                <p className="shrink-0 text-lg font-extrabold">{formatMoney(p.priceMinor, p.currency)}</p>
              </div>
              {p.description && <p className="text-sm text-muted-foreground">{p.description}</p>}
              <Button className="mt-auto w-full" disabled={checkout.isPending || !data.paymentsAvailable} onClick={() => buy(p.id)}>
                {checkout.isPending && checkout.variables?.packageId === p.id ? <Loader2 className="animate-spin" /> : <CreditCard />}
                {location.featuredUntil ? t('feature.extend') : t('feature.buy')}
              </Button>
            </Card>
          ))}
        </div>
      )}
      {checkout.isError && (
        <p role="alert" className="text-sm font-semibold text-destructive">
          {checkout.error instanceof ApiError ? checkout.error.message : t('common.errorText')}
        </p>
      )}
      {!data.paymentsAvailable && <p className="text-sm text-muted-foreground">{t('feature.paymentsOff')}</p>}
      <p className="text-xs text-muted-foreground">{t('feature.billing')}</p>

      <Report purchases={data.purchases} />
    </div>
  )
}

/** Partner: buy a promotion package ("Izdvojeni partner") and pay by card. */
export function PromotePage() {
  return (
    <PartnerPageShell title={t('feature.title')} intro={t('feature.intro')}>
      <Promote />
    </PartnerPageShell>
  )
}
