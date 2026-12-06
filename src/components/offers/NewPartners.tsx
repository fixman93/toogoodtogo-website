import { Link } from 'react-router'
import { MapPin, Megaphone, Sparkles, type LucideIcon } from 'lucide-react'
import type { Business } from '@/api/types'
import { SafeImage } from '@/components/common/SafeImage'
import { Badge } from '@/components/ui/badge'
import { useFeaturedPartners, useNewPartners } from '@/hooks/api'
import { t } from '@/i18n'

/** Horizontal strip of partner locations (links to their profile). */
function PartnerStrip({ title, icon: Icon, badge, items }: { title: string; icon: LucideIcon; badge: string; items: Business[] }) {
  if (!items.length) return null
  return (
    <section className="space-y-3">
      <h2 className="flex items-center gap-2 text-lg font-bold sm:text-xl">
        <Icon className="size-5 text-accent-foreground" />
        {title}
      </h2>
      <div className="scrollbar-none -mx-4 flex snap-x gap-3 overflow-x-auto px-4 pb-2 sm:mx-0 sm:px-0">
        {items.map((b) => (
          <Link
            key={b.id}
            to={`/businesses/${b.id}`}
            className="w-56 shrink-0 snap-start overflow-hidden rounded-2xl border border-border/70 bg-card shadow-card transition-transform hover:-translate-y-0.5"
          >
            <div className="relative h-24">
              <SafeImage src={b.coverUrl} alt="" className="size-full" />
              <Badge variant="accent" className="absolute top-2 left-2">
                {badge}
              </Badge>
            </div>
            <div className="flex items-center gap-2.5 p-3">
              <SafeImage src={b.logoUrl} alt="" className="size-9 shrink-0 rounded-full" />
              <div className="min-w-0">
                <p className="truncate text-sm font-bold">{b.name}</p>
                <p className="flex items-center gap-1 truncate text-xs text-muted-foreground">
                  <MapPin className="size-3" />
                  {b.address.city} · {t(`category.${b.category}`)}
                </p>
              </div>
            </div>
          </Link>
        ))}
      </div>
    </section>
  )
}

/** Discover: partners that joined in the last few weeks (the API drops older ones). */
export function NewPartners() {
  const { data } = useNewPartners()
  return <PartnerStrip title={t('discover.newPartners')} icon={Sparkles} badge={t('common.new')} items={data?.data ?? []} />
}

/** Discover, near the top: partners that bought a promotion package or were featured by the team. */
export function FeaturedPartners({ origin, maxDistanceKm }: { origin: { lat: number; lng: number }; maxDistanceKm: number }) {
  const { data } = useFeaturedPartners(origin, maxDistanceKm)
  return <PartnerStrip title={t('discover.featuredPartners')} icon={Megaphone} badge={t('boost.badge')} items={data?.data ?? []} />
}
