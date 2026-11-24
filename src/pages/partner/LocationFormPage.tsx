import { Suspense, useRef, useState, type FormEvent } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { Geolocation } from '@capacitor/geolocation'
import { ArrowLeft, Loader2, LocateFixed, MapPin, Search } from 'lucide-react'
import { ApiError } from '@/api/client'
import { CATEGORIES, type Business, type BusinessInput, type Category, type GeoPoint } from '@/api/types'
import { FormField, FormSection } from '@/components/common/FormField'
import { PageHeader } from '@/components/common/PageHeader'
import { ImageUpload } from '@/components/common/ImageUpload'
import { ErrorState } from '@/components/common/StateViews'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { MARKETS, MARKET_LIST, MARKET_NAME_EN, market } from '@/config/markets'
import { PartnerGuard } from '@/features/business/PartnerGuard'
import { PartnerTermsGate } from '@/features/business/PartnerTermsNotice'
import { PaymentModeNotice } from '@/features/business/PaymentModeNotice'
import { ConfirmDelete } from '@/components/common/ConfirmDelete'
import { useBusiness, useDeleteBusiness, useSaveBusiness } from '@/hooks/api'
import { language, t } from '@/i18n'
import { geocodeAddress, reverseGeocodeAddress } from '@/lib/geocode'
import { lazyWithReload } from '@/lib/chunks'
import { fromMinor, toMinor } from '@/lib/format'

const LocationPickerMap = lazyWithReload(() => import('@/features/map/LocationPickerMap'))

interface FormState {
  name: string
  category: Category
  description: string
  phone: string
  countryCode: string
  street: string
  city: string
  postalCode: string
  collectionInstructions: string
  openingHours: string
  logoUrl: string
  coverUrl: string
  isActive: boolean
  location: GeoPoint | null
  deliveryEnabled: boolean
  /** Major units as typed ("150", "2,50"). */
  deliveryFee: string
  deliveryRadius: string
  deliveryFreeFrom: string
}

/** "2,50" → 2.5 (NaN when not a number). */
const num = (value: string) => (value.trim() === '' ? NaN : Number(value.replace(',', '.')))

const isUrl = (value: string) => !value || /^https?:\/\/\S+$/i.test(value)

function initialState(business?: Business): FormState {
  return {
    name: business?.name ?? '',
    category: business?.category ?? 'bakery',
    description: business?.description ?? '',
    phone: business?.phone ?? '',
    countryCode: business?.address.countryCode ?? market.code,
    street: business?.address.street ?? '',
    city: business?.address.city ?? market.cities[0].name,
    postalCode: business?.address.postalCode ?? '',
    collectionInstructions: business?.collectionInstructions ?? 'Pokaži kod za preuzimanje na kasi.',
    openingHours: business?.openingHours ?? '',
    logoUrl: business?.logoUrl ?? '',
    coverUrl: business?.coverUrl ?? '',
    isActive: business?.isActive ?? true,
    location: business?.location ?? null,
    deliveryEnabled: business?.delivery?.enabled ?? false,
    deliveryFee: business?.delivery ? String(fromMinor(business.delivery.feeMinor, business.currency)) : '',
    deliveryRadius: business?.delivery ? String(business.delivery.radiusKm) : '3',
    deliveryFreeFrom: business?.delivery?.freeFromMinor != null ? String(fromMinor(business.delivery.freeFromMinor, business.currency)) : '',
  }
}

function LocationForm({ business }: { business?: Business }) {
  const navigate = useNavigate()
  const save = useSaveBusiness()
  const remove = useDeleteBusiness()
  const [form, setForm] = useState<FormState>(() => initialState(business))
  const [errors, setErrors] = useState<Partial<Record<keyof FormState, string>>>({})
  const [locating, setLocating] = useState<'address' | 'gps' | null>(null)
  const [locateError, setLocateError] = useState<string | null>(null)
  const [lookingUp, setLookingUp] = useState(false)
  /** The pin is in a country we can't use (not supported, or the location's country is locked). */
  const [countryError, setCountryError] = useState<string | null>(null)
  /** Only the newest pin position may fill the address (earlier lookups can answer later). */
  const lookup = useRef(0)

  // The country sets the location's currency and timezone; it can't change after creation.
  const country = MARKETS[form.countryCode] ?? market
  // Where the map opens before a pin is placed: the typed city if known, else the country's default.
  const city = country.cities.find((c) => c.name.toLowerCase() === form.city.trim().toLowerCase()) ?? country.cities.find((c) => c.id === country.defaultCityId) ?? country.cities[0]
  const cityCenter = { lat: city.lat, lng: city.lng }
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((f) => ({ ...f, [key]: value }))
    // A field's error disappears as soon as the user edits it.
    setErrors((e) => (e[key] ? { ...e, [key]: undefined } : e))
  }
  const text = (
    key: 'name' | 'description' | 'phone' | 'street' | 'city' | 'postalCode' | 'collectionInstructions' | 'openingHours' | 'deliveryFee' | 'deliveryRadius' | 'deliveryFreeFrom',
  ) => ({
    id: key,
    value: form[key],
    'aria-invalid': !!errors[key] || undefined,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set(key, e.target.value),
  })

  const findAddress = async () => {
    setLocating('address')
    setLocateError(null)
    try {
      const point = await geocodeAddress({ street: form.street, city: form.city, postalCode: form.postalCode }, country.code)
      if (point) {
        set('location', point)
        setCountryError(null)
      } else setLocateError(t('partner.field.addressNotFound'))
    } catch {
      setLocateError(t('partner.field.addressNotFound'))
    } finally {
      setLocating(null)
    }
  }

  /** The pin was placed by hand (drag, tap, GPS): fill street, city and postal code from that point. */
  const fillAddressFrom = async (point: GeoPoint) => {
    const id = ++lookup.current
    setLookingUp(true)
    try {
      const found = await reverseGeocodeAddress(point)
      if (id !== lookup.current || !found) return
      // A pin across the border switches the country — if we support it and the location is new.
      const next = found.countryCode ? MARKETS[found.countryCode] : country
      if (!next) return setCountryError(t('partner.field.countryUnsupported', { country: found.countryName ?? found.countryCode ?? '' }))
      if (business && next.code !== country.code)
        return setCountryError(
          t('partner.field.countryLockedPin', {
            country: language === 'en' ? MARKET_NAME_EN[next.code] ?? next.name : next.name,
            current: language === 'en' ? MARKET_NAME_EN[country.code] ?? country.name : country.name,
          }),
        )
      setCountryError(null)
      // The pin decides the address: always replace it, so nothing from the previous spot stays behind.
      setForm((f) => ({
        ...f,
        countryCode: next.code,
        street: found.street ?? '',
        city: found.city ?? f.city,
        postalCode: found.postalCode ?? '',
      }))
      setErrors((e) => ({ ...e, street: undefined, city: undefined }))
    } catch {
      // Offline or rate-limited: the partner can still type the address.
    } finally {
      if (id === lookup.current) setLookingUp(false)
    }
  }

  const placePin = (point: GeoPoint) => {
    set('location', point)
    void fillAddressFrom(point)
  }

  const useGps = async () => {
    setLocating('gps')
    setLocateError(null)
    try {
      const pos = await Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 15_000 })
      placePin({ lat: pos.coords.latitude, lng: pos.coords.longitude })
    } catch {
      setLocateError(t('location.denied'))
    } finally {
      setLocating(null)
    }
  }

  const validate = () => {
    const next: typeof errors = {}
    if (form.name.trim().length < 2) next.name = t('partner.error.required')
    if (form.street.trim().length < 2) next.street = t('partner.error.required')
    if (form.city.trim().length < 2) next.city = t('partner.error.required')
    if (!form.location) next.location = t('partner.field.locationMissing')
    else if (countryError) next.location = countryError
    if (!isUrl(form.logoUrl)) next.logoUrl = t('partner.error.url')
    if (!isUrl(form.coverUrl)) next.coverUrl = t('partner.error.url')
    if (form.deliveryEnabled) {
      if (!(num(form.deliveryFee) >= 0)) next.deliveryFee = t('partner.error.required')
      const radius = num(form.deliveryRadius)
      if (!(radius >= 0.5 && radius <= 50)) next.deliveryRadius = t('delivery.radiusRange')
      if (form.deliveryFreeFrom.trim() && !(num(form.deliveryFreeFrom) > 0)) next.deliveryFreeFrom = t('partner.error.required')
    }
    setErrors(next)
    return Object.keys(next).length === 0
  }

  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    if (!validate()) return
    const body: BusinessInput = {
      name: form.name.trim(),
      category: form.category,
      description: form.description.trim() || undefined,
      phone: form.phone.trim() || undefined,
      address: { street: form.street.trim(), city: form.city.trim(), postalCode: form.postalCode.trim() || undefined, countryCode: country.code },
      location: form.location!,
      collectionInstructions: form.collectionInstructions.trim() || undefined,
      openingHours: form.openingHours.trim(),
      logoUrl: form.logoUrl.trim(),
      coverUrl: form.coverUrl.trim(),
      ...(business ? { isActive: form.isActive } : {}),
      // Kept (switched off) when disabled, so the prices are there next time.
      ...(form.deliveryEnabled || business?.delivery
        ? {
            delivery: {
              enabled: form.deliveryEnabled,
              feeMinor: toMinor(num(form.deliveryFee) || 0, country.currency),
              radiusKm: Math.min(50, Math.max(0.5, num(form.deliveryRadius) || 3)),
              freeFromMinor: num(form.deliveryFreeFrom) > 0 ? toMinor(num(form.deliveryFreeFrom), country.currency) : null,
            },
          }
        : {}),
    }
    save.mutate({ id: business?.id, body }, { onSuccess: () => navigate('/business') })
  }

  return (
    <form onSubmit={onSubmit} noValidate className="mx-auto max-w-2xl space-y-5">
      <FormSection title={t('partner.section.basic')}>
        <FormField label={t('partner.field.name')} htmlFor="name" error={errors.name}>
          <Input {...text('name')} placeholder="Pekara Klas – Vračar" maxLength={120} />
        </FormField>
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label={t('partner.field.category')} htmlFor="category">
            <NativeSelect id="category" value={form.category} onChange={(e) => set('category', e.target.value as Category)}>
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {t(`category.${c}`)}
                </option>
              ))}
            </NativeSelect>
          </FormField>
          <FormField label={t('partner.field.phone')} htmlFor="phone">
            <Input {...text('phone')} type="tel" inputMode="tel" placeholder="+381 11 123 4567" />
          </FormField>
        </div>
        <FormField label={t('partner.field.description')} htmlFor="description">
          <Textarea {...text('description')} maxLength={2000} placeholder="Porodična pekara sa hlebom na kiselom testu…" />
        </FormField>
        {business && (
          <label className="flex min-h-11 items-center gap-3 text-sm font-medium">
            <input type="checkbox" checked={form.isActive} onChange={(e) => set('isActive', e.target.checked)} className="size-5 accent-[var(--primary)]" />
            {t('partner.field.isActive')}
          </label>
        )}
      </FormSection>

      <FormSection title={t('partner.section.address')}>
        <FormField
          label={t('partner.field.country')}
          htmlFor="countryCode"
          hint={business ? t('partner.field.countryLocked', { currency: country.currency }) : t('partner.field.countryHint', { currency: country.currency })}
        >
          <NativeSelect
            id="countryCode"
            value={form.countryCode}
            disabled={!!business}
            onChange={(e) => {
              const next = MARKETS[e.target.value]
              setForm((f) => ({
                ...f,
                countryCode: next.code,
                // Keep a typed city, but swap the old country's default for the new one's.
                city: country.cities.some((c) => c.name === f.city) ? next.cities[0].name : f.city,
                location: null,
              }))
              setCountryError(null)
            }}
          >
            {MARKET_LIST.map((m) => (
              <option key={m.code} value={m.code}>
                {language === 'en' ? MARKET_NAME_EN[m.code] ?? m.name : m.name} ({m.currency})
              </option>
            ))}
          </NativeSelect>
        </FormField>
        <FormField label={t('partner.field.street')} htmlFor="street" error={errors.street}>
          <Input {...text('street')} autoComplete="street-address" placeholder="Cara Dušana 45" />
        </FormField>
        <div className="grid grid-cols-[1fr_8rem] gap-4">
          <FormField label={t('partner.field.city')} htmlFor="city" error={errors.city}>
            <Input {...text('city')} list="market-cities" autoComplete="address-level2" />
            <datalist id="market-cities">
              {country.cities.map((c) => (
                <option key={c.id} value={c.name} />
              ))}
            </datalist>
          </FormField>
          <FormField label={t('partner.field.postalCode')} htmlFor="postalCode">
            <Input {...text('postalCode')} inputMode="numeric" autoComplete="postal-code" placeholder="11000" />
          </FormField>
        </div>

        <FormField label={t('partner.field.location')} hint={t('partner.field.locationHint')} error={errors.location ?? countryError ?? locateError ?? undefined}>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button type="button" variant="secondary" className="flex-1" disabled={!!locating || !form.street || !form.city} onClick={findAddress}>
              {locating === 'address' ? <Loader2 className="animate-spin" /> : <Search />}
              {t('partner.field.findOnMap')}
            </Button>
            <Button type="button" variant="outline" className="flex-1" disabled={!!locating} onClick={useGps}>
              {locating === 'gps' ? <Loader2 className="animate-spin" /> : <LocateFixed />}
              {t('partner.field.useGps')}
            </Button>
          </div>
          <div className="overflow-hidden rounded-xl border">
            <div className="relative isolate h-72 bg-muted sm:h-80">
              <Suspense fallback={<Skeleton className="absolute inset-0 rounded-none" />}>
                <LocationPickerMap
                  value={form.location}
                  fallbackCenter={cityCenter}
                  onChange={placePin}
                  radiusKm={form.deliveryEnabled && num(form.deliveryRadius) >= 0.5 ? Math.min(50, num(form.deliveryRadius)) : null}
                />
              </Suspense>
            </div>
            <p className="flex items-center gap-1.5 bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
              {lookingUp ? <Loader2 className="size-3.5 shrink-0 animate-spin" /> : <MapPin className="size-3.5 shrink-0" />}
              {lookingUp
                ? t('partner.field.lookingUpAddress')
                : form.location ? `${form.location.lat.toFixed(5)}, ${form.location.lng.toFixed(5)} · ${t('partner.field.dragPin')}` : t('partner.field.tapToPlace')}
            </p>
          </div>
        </FormField>
      </FormSection>

      <FormSection title={t('delivery.section')}>
        <label className="flex min-h-11 items-start gap-3 text-sm">
          <input
            type="checkbox"
            checked={form.deliveryEnabled}
            onChange={(e) => set('deliveryEnabled', e.target.checked)}
            className="mt-0.5 size-5 shrink-0 accent-[var(--primary)]"
          />
          <span>
            <span className="block font-semibold">{t('delivery.enable')}</span>
            <span className="text-muted-foreground">{t('delivery.enableHint')}</span>
          </span>
        </label>
        {form.deliveryEnabled && (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField label={t('delivery.fee', { currency: country.currency })} htmlFor="deliveryFee" error={errors.deliveryFee} hint={t('delivery.feeHint')}>
                <Input {...text('deliveryFee')} inputMode="decimal" placeholder={country.currency === 'RSD' ? '150' : '2,50'} />
              </FormField>
              <FormField label={t('delivery.radius')} htmlFor="deliveryRadius" error={errors.deliveryRadius} hint={t('delivery.radiusHint')}>
                <Input {...text('deliveryRadius')} inputMode="decimal" placeholder="3" />
              </FormField>
            </div>
            <FormField label={t('delivery.freeFrom', { currency: country.currency })} htmlFor="deliveryFreeFrom" error={errors.deliveryFreeFrom} hint={t('delivery.freeFromHint')}>
              <Input {...text('deliveryFreeFrom')} inputMode="decimal" placeholder={t('delivery.freeFromPlaceholder')} />
            </FormField>
          </>
        )}
      </FormSection>

      <FormSection title={t('partner.section.pickup')}>
        <FormField label={t('partner.field.openingHours')} htmlFor="openingHours" hint={t('partner.field.openingHoursHint')}>
          <Input {...text('openingHours')} maxLength={300} placeholder="Pon–Pet 7–21, Sub 8–15" />
        </FormField>
        <FormField label={t('partner.field.instructions')} htmlFor="collectionInstructions" hint={t('partner.field.instructionsHint')}>
          <Textarea {...text('collectionInstructions')} maxLength={1000} className="min-h-20" />
        </FormField>
      </FormSection>

      <FormSection title={t('partner.section.images')}>
        <p className="text-xs text-muted-foreground">{t('partner.field.imagesHint')}</p>
        <ImageUpload kind="business-cover" label={t('partner.field.coverUrl')} value={form.coverUrl} onChange={(url) => set('coverUrl', url)} />
        <ImageUpload kind="business-logo" shape="round" label={t('partner.field.logoUrl')} value={form.logoUrl} onChange={(url) => set('logoUrl', url)} />
      </FormSection>

      {save.isError && (
        <p role="alert" className="rounded-xl bg-destructive/10 p-3 text-sm font-medium text-destructive">
          {save.error instanceof ApiError ? save.error.message : t('common.errorText')}
        </p>
      )}

      <div className="flex gap-3">
        <Button type="button" variant="outline" className="flex-1" asChild>
          <Link to="/business">{t('partner.cancel')}</Link>
        </Button>
        <Button type="submit" className="flex-1" disabled={save.isPending}>
          {save.isPending && <Loader2 className="animate-spin" />}
          {t('partner.save')}
        </Button>
      </div>

      {business && (
        <ConfirmDelete
          size="default"
          label={t('partner.deleteLocation')}
          question={t('partner.deleteLocationConfirm', { name: business.name })}
          hint={t('partner.deleteLocationHint')}
          onConfirm={() => remove.mutate(business.id, { onSuccess: () => navigate('/business') })}
          pending={remove.isPending}
          error={remove.error}
        />
      )}
    </form>
  )
}

function EditLocation({ id }: { id: string }) {
  const { data, isLoading, isError, refetch } = useBusiness(id)
  if (isLoading) return <Skeleton className="mx-auto h-96 max-w-2xl rounded-2xl" />
  if (isError || !data) return <ErrorState onRetry={() => refetch()} />
  return (
    <div className="space-y-4">
      <div className="mx-auto max-w-2xl">
        <PaymentModeNotice businesses={[data]} />
      </div>
      <LocationForm key={data.id} business={data} />
    </div>
  )
}

export function LocationFormPage() {
  const { id } = useParams()
  return (
    <div>
      <Button asChild variant="ghost" className="mb-3 -ml-3">
        <Link to="/business">
          <ArrowLeft />
          {t('business.title')}
        </Link>
      </Button>
      <PageHeader title={id ? t('partner.editLocation') : t('partner.addLocation')} />
      <PartnerGuard>
        {id ? (
          <EditLocation id={id} />
        ) : (
          <PartnerTermsGate>
            <LocationForm />
          </PartnerTermsGate>
        )}
      </PartnerGuard>
    </div>
  )
}
