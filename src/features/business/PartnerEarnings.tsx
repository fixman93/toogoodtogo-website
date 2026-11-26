import { useState } from 'react'
import { ChevronDown, Download, Loader2 } from 'lucide-react'
import type { StatementSale, StatementTotals } from '@/api/types'
import { Button } from '@/components/ui/button'
import { useStatementSales } from '@/hooks/api'
import { t } from '@/i18n'
import { formatDate, formatMoney, formatTime } from '@/lib/format'
import { cn } from '@/lib/utils'

const pct = (rate: number) => `${Math.round(rate * 1000) / 10}%`

function Row({ label, value, currency, sub, strong, tone }: { label: string; value: number; currency: string; sub?: string; strong?: boolean; tone?: 'good' | 'minus' }) {
  return (
    <div className={cn('flex items-start justify-between gap-3 py-2', strong && 'text-base font-extrabold')}>
      <dt className={cn(!strong && 'text-muted-foreground')}>
        {label}
        {sub && <span className="block text-xs font-normal text-muted-foreground">{sub}</span>}
      </dt>
      <dd className={cn('shrink-0 tabular-nums', tone === 'good' && 'text-success')}>
        {tone === 'minus' && value > 0 ? '−' : ''}
        {formatMoney(value, currency)}
      </dd>
    </div>
  )
}

/**
 * The partner's month in two steps: what they earned (gross − Foodnesi's
 * commission + delivery) and where that money is (paid by card → held by
 * Foodnesi, paid in the shop → already with the partner) → who pays whom.
 * `rate`: the commission when all locations share one (default 20%).
 */
export function PartnerEarnings({ s, currency, rate }: { s: StatementTotals; currency: string; rate?: number }) {
  const earnings = s.partnerEarningsMinor ?? s.grossMinor - s.commissionMinor
  const card = s.onlinePaidMinor ?? 0
  const shop = s.collectedInShopMinor ?? s.revenueMinor
  const boosts = s.boostMinor ?? 0
  const payout = -s.balanceMinor
  return (
    <div className="space-y-4 text-sm">
      <section>
        <h3 className="text-xs font-bold tracking-wide text-muted-foreground uppercase">{t('earn.sales')}</h3>
        <dl className="divide-y">
          <div className="flex justify-between py-2">
            <dt className="text-muted-foreground">{t('earn.orders')}</dt>
            <dd>
              {t('statement.ordersCount', { count: s.orders })} · {t('offer.bags', { count: s.bags })}
            </dd>
          </div>
          <Row label={t('earn.gross')} value={s.grossMinor} currency={currency} sub={s.platformDiscountMinor ? t('earn.grossHint', { amount: formatMoney(s.platformDiscountMinor, currency) }) : undefined} />
          <Row label={rate != null ? t('earn.commission', { rate: pct(rate) }) : t('earn.commissionMixed')} value={s.commissionMinor} currency={currency} tone="minus" />
          {!!s.deliveryFeesMinor && <Row label={t('earn.delivery')} value={s.deliveryFeesMinor} currency={currency} />}
          <Row label={rate != null ? t('earn.total', { rate: pct(1 - rate) }) : t('earn.totalMixed')} value={earnings} currency={currency} strong tone="good" />
        </dl>
      </section>

      <section>
        <h3 className="text-xs font-bold tracking-wide text-muted-foreground uppercase">{t('earn.money')}</h3>
        <dl className="divide-y">
          <Row label={t('earn.card')} sub={t('statement.ordersCount', { count: s.onlineOrders ?? 0 })} value={card} currency={currency} />
          <Row label={t('earn.shop')} sub={t('statement.ordersCount', { count: s.shopOrders ?? s.orders })} value={shop} currency={currency} />
          {!!boosts && <Row label={t('earn.boosts')} value={boosts} currency={currency} tone="minus" />}
          <Row
            label={payout > 0 ? t('earn.payout') : payout < 0 ? t('earn.due') : t('earn.even')}
            sub={payout > 0 ? t('earn.payoutHint') : payout < 0 ? t('earn.dueHint') : undefined}
            value={Math.abs(payout)}
            currency={currency}
            strong
            tone={payout > 0 ? 'good' : undefined}
          />
        </dl>
      </section>
    </div>
  )
}

const csvCell = (v: string | number) => {
  const text = String(v)
  return /[;"\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}
/** Excel (sr/bs/hr locale): semicolons, decimal comma, UTF-8 BOM for č/ć/š. */
const amount = (minor: number) => (minor / 100).toFixed(2).replace('.', ',')

function downloadCsv(rows: StatementSale[], month: string) {
  const head = ['sales.col.date', 'sales.col.code', 'sales.col.location', 'sales.col.offer', 'sales.col.bags', 'sales.col.payment', 'sales.col.paid', 'sales.col.discount', 'sales.col.gross', 'sales.col.commission', 'sales.col.delivery', 'sales.col.share', 'sales.col.currency'] as const
  const lines = rows.map((r) =>
    [
      `${formatDate(r.collectedAt, r.timezone)} ${formatTime(r.collectedAt, r.timezone)}`,
      r.code,
      r.businessName,
      r.offerTitle,
      r.quantity,
      t(`sales.pay.${r.payment}`),
      amount(r.paidMinor),
      r.discountMinor ? `${amount(r.discountMinor)} (${r.discountFundedBy === 'platform' ? t('sales.discount.platform') : t('sales.discount.partner')})` : '',
      amount(r.grossMinor),
      `${amount(r.commissionMinor)} (${pct(r.rate)})`,
      amount(r.deliveryFeeMinor),
      amount(r.partnerShareMinor),
      r.currency,
    ]
      .map(csvCell)
      .join(';'),
  )
  const csv = '﻿' + [head.map((k) => csvCell(t(k))).join(';'), ...lines].join('\r\n')
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const a = Object.assign(document.createElement('a'), { href: url, download: `foodnesi-prodaja-${month}.csv` })
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** Every collected sale of the month, opened on demand; CSV for Excel. `ownerId`: finance viewing one partner. */
export function StatementSales({ month, count, ownerId }: { month: string; count: number; ownerId?: string }) {
  const [open, setOpen] = useState(false)
  const { data, isLoading, isError } = useStatementSales(month, { ownerId, enabled: open })
  if (count === 0) return null
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {t('sales.detailShow', { count })}
          <ChevronDown className={cn('transition-transform', open && 'rotate-180')} />
        </Button>
        {open && data && data.length > 0 && (
          <Button size="sm" variant="ghost" onClick={() => downloadCsv(data, month)}>
            <Download />
            {t('sales.csv')}
          </Button>
        )}
      </div>
      {open &&
        (isLoading ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : isError || !data ? (
          <p className="text-sm text-destructive">{t('common.errorText')}</p>
        ) : (
          <ul className="divide-y rounded-xl border text-sm">
            {data.map((r) => (
              <li key={r.id} className="space-y-1 p-3">
                <div className="flex items-start justify-between gap-3">
                  <span className="min-w-0">
                    <span className="block truncate font-semibold">
                      {r.quantity} × {r.offerTitle}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {formatDate(r.collectedAt, r.timezone)} {formatTime(r.collectedAt, r.timezone)} · <span className="font-mono">{r.code}</span> · {r.businessName}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="block font-bold text-success tabular-nums">{formatMoney(r.partnerShareMinor, r.currency)}</span>
                    <span className="block text-xs text-muted-foreground">{t('sales.col.share')}</span>
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  <span className={cn('font-semibold', r.payment === 'online' ? 'text-primary' : 'text-foreground')}>{t(`sales.pay.${r.payment}`)}</span>
                  {' · '}
                  {t('sales.col.paid')} {formatMoney(r.paidMinor, r.currency)}
                  {!!r.discountMinor && ` · ${t('sales.col.discount')} −${formatMoney(r.discountMinor, r.currency)} (${r.discountFundedBy === 'platform' ? t('sales.discount.platform') : t('sales.discount.partner')})`}
                  {' · '}
                  {t('sales.col.commission')} −{formatMoney(r.commissionMinor, r.currency)} ({pct(r.rate)})
                  {!!r.deliveryFeeMinor && ` · ${t('sales.col.delivery')} +${formatMoney(r.deliveryFeeMinor, r.currency)}`}
                </p>
              </li>
            ))}
          </ul>
        ))}
    </div>
  )
}
