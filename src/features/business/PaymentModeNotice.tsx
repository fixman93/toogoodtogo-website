import { Link } from 'react-router'
import { CreditCard, Store } from 'lucide-react'
import type { Business } from '@/api/types'
import { Card } from '@/components/ui/card'
import { t } from '@/i18n'
import { formatDate } from '@/lib/format'

/**
 * Partner portal: how customers pay. Online prepayment (Stripe) is the default
 * for every location; paying in the shop is an exception only a Foodnesi super
 * admin approves — partners can't switch it themselves, so we say so plainly.
 */
export function PaymentModeNotice({ businesses }: { businesses: Business[] }) {
  if (!businesses.length) return null
  const inShop = businesses.filter((b) => b.paymentMode === 'pay_at_pickup')
  const online = businesses.length - inShop.length

  return (
    <div className="space-y-3">
      {online > 0 && (
        <Card className="space-y-2 p-5">
          <p className="flex items-center gap-2 font-bold">
            <CreditCard className="size-5 shrink-0 text-primary" />
            {t('payMode.onlineTitle')}
            {inShop.length > 0 && <span className="font-normal text-muted-foreground">({businesses.filter((b) => b.paymentMode !== 'pay_at_pickup').map((b) => b.name).join(', ')})</span>}
          </p>
          <p className="text-sm leading-relaxed">{t('payMode.onlineText')}</p>
          <p className="rounded-xl bg-secondary p-3 text-sm font-semibold">
            {t('payMode.onlyAdmin')}{' '}
            <Link to="/support" className="text-primary underline">
              {t('payMode.contact')}
            </Link>
          </p>
        </Card>
      )}
      {inShop.map((b) => (
        <Card key={b.id} className="space-y-1 p-5">
          <p className="flex items-center gap-2 font-bold">
            <Store className="size-5 shrink-0 text-primary" />
            {t('payMode.shopTitle')} · {b.name}
          </p>
          <p className="text-sm leading-relaxed">{t('payMode.shopText', { date: b.payAtPickupApprovedAt ? formatDate(b.payAtPickupApprovedAt) : '—' })}</p>
        </Card>
      ))}
    </div>
  )
}
