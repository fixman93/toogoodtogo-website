import { useEffect } from 'react'
import { useLocation } from 'react-router'
import { Smartphone } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { t } from '@/i18n'
import { APP_SCHEME } from '@/lib/payment'

/**
 * Stripe's success/cancel page for payments started in the iOS/Android app.
 * It opens inside the app's in-app browser and hands over to the app with
 * foodnesi://… (Stripe only accepts https return URLs). The button is the
 * fallback when the browser asks for a tap before leaving.
 */
export function AppReturnPage() {
  const { pathname, search } = useLocation()
  const target = `${APP_SCHEME}://${pathname.replace(/^\/app-return\/?/, '')}${search}`
  useEffect(() => {
    window.location.replace(target)
  }, [target])
  return (
    <Card className="mx-auto mt-10 max-w-md space-y-4 p-6 text-center">
      <Smartphone className="mx-auto size-10 text-primary" />
      <p className="text-lg font-bold">{t(search.includes('payment=cancel') ? 'pay.returnCancelled' : 'pay.returnTitle')}</p>
      <Button asChild size="lg" className="w-full">
        <a href={target}>{t('pay.returnToApp')}</a>
      </Button>
    </Card>
  )
}
