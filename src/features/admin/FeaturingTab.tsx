import { useState } from 'react'
import { Loader2, Megaphone, Pencil, Plus, Search } from 'lucide-react'
import { ApiError } from '@/api/client'
import type { AdminFeaturing, FeaturePackage, FeaturePackageInput } from '@/api/types'
import { EmptyState, ErrorState } from '@/components/common/StateViews'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { useAdminBusinesses, useAdminFeaturing, useSaveFeaturePackage, useSetFeatured } from '@/hooks/api'
import { t } from '@/i18n'
import { formatDate, formatMoney, fromMinor, toMinor } from '@/lib/format'
import { cn } from '@/lib/utils'

const errorText = (error: unknown) => (error instanceof ApiError ? error.message : t('common.errorText'))

/** Create or edit one package (name, days, price in one currency, description, on/off). */
function PackageForm({ initial, currencies, onDone }: { initial?: FeaturePackage; currencies: AdminFeaturing['currencies']; onDone: () => void }) {
  const save = useSaveFeaturePackage()
  const [name, setName] = useState(initial?.name ?? '')
  const [days, setDays] = useState(String(initial?.days ?? 7))
  const [currency, setCurrency] = useState(initial?.currency ?? currencies[0]?.code ?? 'EUR')
  const [price, setPrice] = useState(initial ? String(fromMinor(initial.priceMinor, initial.currency)) : '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [isActive, setIsActive] = useState(initial?.isActive ?? true)
  const reach = currencies.find((c) => c.code === currency)?.locations ?? 0
  const valid = name.trim().length >= 2 && Number(days) >= 1 && Number(price) > 0

  const submit = () => {
    const body: FeaturePackageInput = {
      name: name.trim(),
      days: Math.round(Number(days)),
      priceMinor: toMinor(Number(price.replace(',', '.')), currency),
      currency,
      description: description.trim() || undefined,
      isActive,
    }
    save.mutate({ id: initial?.id, ...body }, { onSuccess: onDone })
  }

  return (
    <div className="space-y-2 rounded-xl border bg-muted/40 p-3">
      <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('feature.admin.name')} maxLength={60} aria-label={t('feature.admin.name')} />
      <div className="grid grid-cols-3 gap-2">
        <Input type="number" inputMode="numeric" min={1} max={365} value={days} onChange={(e) => setDays(e.target.value)} aria-label={t('feature.admin.days')} placeholder={t('feature.admin.days')} />
        <Input type="number" inputMode="decimal" min={0} step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} aria-label={t('feature.admin.price')} placeholder={t('feature.admin.price')} />
        <NativeSelect value={currency} onChange={(e) => setCurrency(e.target.value)} aria-label={t('feature.admin.currency')}>
          {currencies.map((c) => (
            <option key={c.code} value={c.code}>
              {c.code} ({c.locations})
            </option>
          ))}
        </NativeSelect>
      </div>
      <p className={cn('text-xs', reach === 0 ? 'font-semibold text-destructive' : 'text-muted-foreground')}>
        {reach === 0 ? t('feature.admin.noReach', { currency }) : t('feature.admin.reach', { count: reach, currency })}
      </p>
      <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t('feature.admin.description')} maxLength={300} aria-label={t('feature.admin.description')} />
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} className="size-4 accent-primary" />
        {t('feature.admin.active')}
      </label>
      {save.isError && (
        <p role="alert" className="text-sm font-semibold text-destructive">
          {errorText(save.error)}
        </p>
      )}
      <div className="flex gap-2">
        <Button size="sm" variant="outline" onClick={onDone}>
          {t('common.cancel')}
        </Button>
        <Button size="sm" disabled={!valid || save.isPending} onClick={submit}>
          {save.isPending && <Loader2 className="animate-spin" />}
          {t('feature.admin.save')}
        </Button>
      </div>
    </div>
  )
}

/** Search a location and feature it for free for N days. */
function FeatureBusiness() {
  const [q, setQ] = useState('')
  const [days, setDays] = useState('7')
  const businesses = useAdminBusinesses({ q: q.trim() || undefined, status: 'active', limit: 8 })
  const setFeatured = useSetFeatured()
  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('admin.searchBusinesses')} className="pl-9" aria-label={t('admin.searchBusinesses')} />
        </div>
        <Input type="number" inputMode="numeric" min={1} max={365} value={days} onChange={(e) => setDays(e.target.value)} className="w-24" aria-label={t('feature.admin.days')} />
      </div>
      {q.trim() && (
        <Card className="divide-y">
          {businesses.data?.data.map((b) => (
            <div key={b.id} className="flex items-center justify-between gap-3 p-3 text-sm">
              <div className="min-w-0">
                <p className="truncate font-semibold">{b.name}</p>
                <p className="truncate text-xs text-muted-foreground">{b.address.city}</p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                disabled={setFeatured.isPending || !(Number(days) >= 1)}
                onClick={() => setFeatured.mutate({ businessId: b.id, days: Math.round(Number(days)) }, { onSuccess: () => setQ('') })}
              >
                {t('feature.admin.grant', { count: Math.round(Number(days)) || 0 })}
              </Button>
            </div>
          ))}
          {businesses.data && !businesses.data.data.length && <p className="p-3 text-sm text-muted-foreground">{t('admin.noResults')}</p>}
        </Card>
      )}
      {setFeatured.isError && (
        <p role="alert" className="text-sm font-semibold text-destructive">
          {errorText(setFeatured.error)}
        </p>
      )}
    </div>
  )
}

/** Super admin: promotion packages partners can buy, and who is featured now. */
export function FeaturingTab() {
  const { data, isLoading, isError, refetch } = useAdminFeaturing()
  const setFeatured = useSetFeatured()
  const [editing, setEditing] = useState<string | 'new' | null>(null)
  if (isLoading) return <Skeleton className="h-64 rounded-2xl" />
  if (isError || !data) return <ErrorState onRetry={() => refetch()} />

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">{t('feature.admin.intro')}</p>

      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-bold">{t('feature.admin.packages')}</h2>
          {editing !== 'new' && (
            <Button size="sm" variant="secondary" onClick={() => setEditing('new')}>
              <Plus />
              {t('feature.admin.newPackage')}
            </Button>
          )}
        </div>
        {editing === 'new' && <PackageForm currencies={data.currencies} onDone={() => setEditing(null)} />}
        {!data.packages.length && editing !== 'new' ? (
          <p className="rounded-xl bg-muted p-3 text-sm text-muted-foreground">{t('feature.admin.noPackages')}</p>
        ) : (
          <Card className="divide-y">
            {data.packages.map((p) =>
              editing === p.id ? (
                <div key={p.id} className="p-2">
                  <PackageForm initial={p} currencies={data.currencies} onDone={() => setEditing(null)} />
                </div>
              ) : (
                <div key={p.id} className="flex items-center justify-between gap-3 p-3 text-sm">
                  <div className="min-w-0">
                    <p className="flex items-center gap-2 font-semibold">
                      <span className="truncate">{p.name}</span>
                      {!p.isActive && <Badge variant="muted">{t('feature.admin.inactive')}</Badge>}
                      {p.isActive && !data.currencies.find((c) => c.code === p.currency)?.locations && <Badge variant="destructive">{t('feature.admin.nobody')}</Badge>}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t('feature.days', { count: p.days })} · {formatMoney(p.priceMinor, p.currency)}
                      {p.description ? ` · ${p.description}` : ''}
                    </p>
                  </div>
                  <Button size="icon" variant="ghost" aria-label={t('feature.admin.edit')} onClick={() => setEditing(p.id)}>
                    <Pencil className="size-4" />
                  </Button>
                </div>
              ),
            )}
          </Card>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="font-bold">{t('feature.admin.featuredNow')}</h2>
        {!data.featured.length ? (
          <p className="rounded-xl bg-muted p-3 text-sm text-muted-foreground">{t('feature.admin.noneFeatured')}</p>
        ) : (
          <Card className="divide-y">
            {data.featured.map((b) => (
              <div key={b.id} className="flex items-center justify-between gap-3 p-3 text-sm">
                <div className="min-w-0">
                  <p className="truncate font-semibold">{b.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {b.city} · {t('feature.admin.until', { date: formatDate(b.featuredUntil) })}
                  </p>
                </div>
                <Button size="sm" variant="outline" disabled={setFeatured.isPending} onClick={() => window.confirm(t('feature.admin.removeConfirm', { name: b.name })) && setFeatured.mutate({ businessId: b.id, days: null })}>
                  {t('feature.admin.remove')}
                </Button>
              </div>
            ))}
          </Card>
        )}
      </section>

      <section className="space-y-2">
        <h2 className="font-bold">{t('feature.admin.grantTitle')}</h2>
        <p className="text-xs text-muted-foreground">{t('feature.admin.grantHint')}</p>
        <FeatureBusiness />
      </section>

      <section className="space-y-2">
        <h2 className="font-bold">{t('feature.history')}</h2>
        {!data.purchases.length ? (
          <EmptyState icon={Megaphone} title={t('feature.admin.noPurchases')} className="rounded-2xl border bg-card py-8" />
        ) : (
          <Card className="divide-y">
            {data.purchases.map((p) => (
              <div key={p.id} className="flex items-center justify-between gap-3 p-3 text-sm">
                <div className="min-w-0">
                  <p className="truncate font-semibold">
                    {p.businessName ?? '—'} · {p.packageName}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {p.startsAt && p.endsAt ? `${formatDate(p.startsAt)} – ${formatDate(p.endsAt)}` : formatDate(p.createdAt)}
                  </p>
                </div>
                <div className="shrink-0 text-right">
                  <p className="font-bold">{p.source === 'admin' ? t('feature.free') : formatMoney(p.priceMinor, p.currency)}</p>
                  <p className="text-xs text-muted-foreground">{t(`feature.status.${p.status}`)}</p>
                </div>
              </div>
            ))}
          </Card>
        )}
      </section>
    </div>
  )
}
