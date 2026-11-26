import { useState, type ReactNode } from 'react'
import { ArrowRight, ChevronDown, CreditCard, Download, Loader2, Store } from 'lucide-react'
import type { StatementSale, StatementSplit, StatementTotals } from '@/api/types'
import { Button } from '@/components/ui/button'
import { useStatementSales } from '@/hooks/api'
import { t, type MessageKey } from '@/i18n'
import { formatDate, formatMoney, formatTime } from '@/lib/format'
import { cn } from '@/lib/utils'

const pct = (rate: number) => `${Math.round(rate * 1000) / 10}%`

/** Who reads it: the partner ("tvoje"), Foodnesi's finance about one partner ("partneru"), or the whole platform ("partnerima"). */
export type Audience = 'partner' | 'admin' | 'platform'
const tt = (key: string, audience: Audience, vars?: Record<string, string | number>) => t(`${key}.${audience}` as MessageKey, vars)

const EMPTY: StatementSplit = { orders: 0, bags: 0, paidMinor: 0, grossMinor: 0, platformDiscountMinor: 0, deliveryMinor: 0, commissionMinor: 0, partnerMinor: 0, settleMinor: 0 }

/** Phone: a row (label left, amount right) so long amounts always fit. Wider screens: a tile. */
function Tile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'partner' | 'platform' }) {
  return (
    <div className={cn('flex items-center justify-between gap-3 rounded-2xl border px-4 py-3 sm:block sm:p-4', tone === 'partner' && 'border-success/40 bg-success/8', tone === 'platform' && 'bg-muted/50')}>
      <div className="min-w-0">
        <p className="text-sm font-semibold text-muted-foreground sm:text-xs">{label}</p>
        {sub && <p className="text-xs text-muted-foreground sm:hidden">{sub}</p>}
      </div>
      <p className={cn('shrink-0 text-lg font-extrabold whitespace-nowrap tabular-nums sm:mt-0.5 sm:text-xl', tone === 'partner' && 'text-success')}>{value}</p>
      {sub && <p className="hidden text-xs text-muted-foreground sm:block">{sub}</p>}
    </div>
  )
}

function Line({ label, value, strong, tone }: { label: ReactNode; value: string; strong?: boolean; tone?: 'good' | 'bad' }) {
  return (
    <div className={cn('flex items-baseline justify-between gap-3 py-1.5', strong && 'font-bold')}>
      <dt className={cn(!strong && 'text-muted-foreground')}>{label}</dt>
      <dd className={cn('shrink-0 tabular-nums', tone === 'good' && 'text-success', tone === 'bad' && 'text-destructive')}>{value}</dd>
    </div>
  )
}

/** One payment channel: what was sold, how it splits, where the money is and who owes whom. */
function ChannelCard({ channel, split, currency, audience }: { channel: 'card' | 'shop'; split: StatementSplit; currency: string; audience: Audience }) {
  const money = (minor: number) => formatMoney(minor, currency)
  const Icon = channel === 'card' ? CreditCard : Store
  // Card: Foodnesi holds the money and owes the partner. Shop: the partner holds it and owes the
  // commission — unless Foodnesi-paid discounts were bigger, then Foodnesi owes (negative).
  const foodnesiOwes = channel === 'card' ? split.settleMinor : -split.settleMinor
  return (
    <section className={cn('space-y-2 rounded-2xl border p-4', split.orders === 0 && 'opacity-60')}>
      <h4 className="flex items-center gap-2 font-bold">
        <Icon className="size-4 text-primary" />
        {t(`earn.ch.${channel}`)}
      </h4>
      <p className="text-xs text-muted-foreground">
        {t('statement.ordersCount', { count: split.orders })} · {t('offer.bags', { count: split.bags })}
      </p>
      <dl className="divide-y text-sm">
        <Line label={t('earn.sold')} value={money(split.grossMinor + split.deliveryMinor)} />
        <Line label={tt('earn.part', audience)} value={money(split.partnerMinor)} tone="good" />
        <Line label={t('earn.foodnesi')} value={money(split.commissionMinor)} />
        <Line label={t('earn.moneyAt')} value={t(channel === 'card' ? 'earn.at.foodnesi' : `earn.at.partner.${audience}` as MessageKey)} />
      </dl>
      {split.orders > 0 && (
        <p className={cn('flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-sm font-bold', foodnesiOwes >= 0 ? 'bg-success/10 text-success' : 'bg-destructive/10 text-destructive')}>
          <span>{foodnesiOwes >= 0 ? tt('earn.owes.foodnesi', audience) : tt('earn.owes.partner', audience)}</span>
          <span className="tabular-nums">{money(Math.abs(foodnesiOwes))}</span>
        </p>
      )}
      {(!!split.platformDiscountMinor || !!split.deliveryMinor) && (
        <p className="text-xs text-muted-foreground">
          {!!split.platformDiscountMinor && tt('earn.discountNote', audience, { amount: money(split.platformDiscountMinor) })}
          {!!split.platformDiscountMinor && !!split.deliveryMinor && ' '}
          {!!split.deliveryMinor && tt('earn.deliveryNote', audience, { amount: money(split.deliveryMinor) })}
        </p>
      )}
    </section>
  )
}

/**
 * A partner's month, readable without accounting knowledge:
 * 1) sold = partner's part + Foodnesi's commission;
 * 2) the same split by how customers paid (card → Foodnesi has the money, shop → the partner has it);
 * 3) the final settlement as a short calculation.
 * `rate`: the commission when all locations share one (default 20%).
 */
export function PartnerEarnings({ s, currency, rate, audience = 'partner' }: { s: StatementTotals; currency: string; rate?: number; audience?: Audience }) {
  const money = (minor: number) => formatMoney(minor, currency)
  const card = s.card ?? EMPTY
  const shop = s.shop ?? { ...EMPTY, orders: s.orders, bags: s.bags, grossMinor: s.grossMinor, commissionMinor: s.commissionMinor, partnerMinor: s.grossMinor - s.commissionMinor, settleMinor: s.commissionMinor - s.platformDiscountMinor }
  const sold = s.grossMinor + (s.deliveryFeesMinor ?? 0)
  const partner = s.partnerEarningsMinor ?? s.grossMinor - s.commissionMinor
  const boosts = s.boostMinor ?? 0
  const payout = -s.balanceMinor
  const shopFoodnesiOwes = -shop.settleMinor
  return (
    <div className="space-y-4 text-sm">
      <div className="grid gap-2 sm:grid-cols-3 sm:gap-3">
        <Tile label={t('earn.sold')} value={money(sold)} sub={t('offer.bags', { count: s.bags })} />
        <Tile label={tt('earn.part', audience)} value={money(partner)} sub={rate != null ? pct(1 - rate) : undefined} tone="partner" />
        <Tile label={t('earn.foodnesi')} value={money(s.commissionMinor)} sub={rate != null ? pct(rate) : undefined} tone="platform" />
      </div>
      {sold > 0 && <p className="text-center text-xs text-muted-foreground">{tt('earn.equation', audience, { sold: money(sold), part: money(partner), foodnesi: money(s.commissionMinor) })}</p>}

      <div className="grid gap-3 sm:grid-cols-2">
        <ChannelCard channel="card" split={card} currency={currency} audience={audience} />
        <ChannelCard channel="shop" split={shop} currency={currency} audience={audience} />
      </div>

      {audience === 'platform' ? (
        <div className="grid gap-2 sm:grid-cols-3 sm:gap-3">
          <Tile label={t('earn.platform.discounts')} value={money(s.platformDiscountMinor)} sub={t('earn.platform.discountsHint')} />
          <Tile label={t('earn.platform.boosts')} value={money(boosts)} sub={t('earn.platform.boostsHint')} />
          <Tile label={t('earn.platform.net')} value={money(s.platformNetMinor ?? s.commissionMinor - s.platformDiscountMinor + boosts)} sub={t('earn.platform.netHint')} tone="partner" />
        </div>
      ) : (
      <section className="space-y-1 rounded-2xl bg-secondary/60 p-4">
        <h4 className="font-bold">{t('earn.final')}</h4>
        <dl>
          {card.orders > 0 && <Line label={tt('earn.final.card', audience)} value={`+ ${money(card.settleMinor)}`} />}
          {shop.orders > 0 && (
            <Line
              label={shopFoodnesiOwes >= 0 ? tt('earn.final.shopCredit', audience) : tt('earn.final.shop', audience)}
              value={`${shopFoodnesiOwes >= 0 ? '+' : '−'} ${money(Math.abs(shopFoodnesiOwes))}`}
            />
          )}
          {!!boosts && <Line label={tt('earn.final.boosts', audience)} value={`− ${money(boosts)}`} />}
          <div className="mt-1 border-t pt-1">
            <Line
              strong
              label={
                <span className="flex items-center gap-1.5">
                  <ArrowRight className="size-4" />
                  {payout > 0 ? tt('earn.result.payout', audience) : payout < 0 ? tt('earn.result.due', audience) : t('earn.result.even')}
                </span>
              }
              value={money(Math.abs(payout))}
              tone={payout > 0 ? 'good' : payout < 0 ? 'bad' : undefined}
            />
          </div>
        </dl>
      </section>
      )}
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
                  {t('earn.foodnesi')} {formatMoney(r.commissionMinor, r.currency)} ({pct(r.rate)})
                  {!!r.deliveryFeeMinor && ` · ${t('sales.col.delivery')} +${formatMoney(r.deliveryFeeMinor, r.currency)}`}
                </p>
              </li>
            ))}
          </ul>
        ))}
    </div>
  )
}
