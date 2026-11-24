import 'dotenv/config'
import { z } from 'zod'

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  MONGODB_URI: z
    .string({ error: 'MONGODB_URI is required (see backend/.env.example)' })
    .min(1, 'MONGODB_URI is required (see backend/.env.example)'),
  MONGODB_TRANSACTIONS: z.enum(['auto', 'on', 'off']).default('auto'),
  JWT_SECRET: z
    .string({ error: 'JWT_SECRET is required (see backend/.env.example)' })
    .min(32, 'JWT_SECRET must be at least 32 characters'),
  /** How long an unused device stays signed in (renewed daily while used — see middleware/auth). */
  JWT_EXPIRES_IN: z.string().default('60d'),
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((value) => value.split(',').map((o) => o.trim()).filter(Boolean)),
  DEFAULT_MARKET: z.string().default('RS'),
  /** Max login/register attempts per IP per 15 minutes. */
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),
  /** Max pickup-code scan/verify attempts per IP per minute (a busy counter can scan dozens/minute). */
  SCAN_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),
  /**
   * Public web app URL — used for links in e-mails and push notifications.
   * Falls back to the first CORS origin (the web app) when not set.
   */
  APP_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),
  /** Web push (optional). Generate with: npx web-push generate-vapid-keys */
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().default('mailto:civcicboris93@gmail.com'),
  /**
   * Native push to the iOS app (APNs, token auth). Apple Developer → Keys → a key
   * with "Apple Push Notifications service"; the .p8 file can be downloaded once.
   * APNS_PRIVATE_KEY = its contents (newlines may be written as \n), or
   * APNS_KEY_FILE = path to the .p8. Without them the app only gets in-app notifications.
   */
  APNS_KEY_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  APNS_TEAM_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  APNS_BUNDLE_ID: z.string().default('com.foodnesi.app'),
  APNS_PRIVATE_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  APNS_KEY_FILE: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  /** E-mail via MailerSend (optional). Without it e-mails are only logged. */
  MAILERSEND_API_KEY: z.string().optional(),
  /** Sender — its domain must be verified in MailerSend. */
  MAIL_FROM: z.string().default('Foodnesi <noreply@fixman-app.online>'),
  /** Optional Reply-To (e.g. the team's inbox) — the sender is a no-reply address. */
  MAIL_REPLY_TO: z.preprocess((v) => (v === '' ? undefined : v), z.email().optional()),
  /** Inbox that receives the public contact form ("Kontakt"). */
  CONTACT_EMAIL: z.preprocess((v) => (v === '' ? undefined : v), z.email().default('civcicboris93@gmail.com')),
  /** Cloudflare R2 (S3-compatible) for uploaded images — optional. */
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().optional(),
  /** Public base URL of the bucket (r2.dev or custom domain). */
  R2_PUBLIC_URL: z.string().url().optional(),
  /** Folder inside the bucket — keeps this app's files separate in a shared bucket. */
  R2_PREFIX: z.string().default('toogoodtogo'),
  /**
   * Stripe (online prepayment of bags). The account is shared with other apps of
   * the company: use a restricted key for this app and its OWN webhook endpoint.
   * Without a key, locations that must be prepaid can't take reservations.
   */
  STRIPE_SECRET_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  /** Signing secret of this app's webhook endpoint (`stripe listen` prints one for local use). */
  STRIPE_WEBHOOK_SECRET: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  /** Written to `metadata.app` on everything this app creates; webhook events of other apps are ignored. */
  STRIPE_APP: z.string().default('foodnesi'),
  /** Bags stay held this long while the customer pays (Stripe Checkout allows 30 min – 24 h). */
  PAYMENT_HOLD_MINUTES: z.coerce.number().int().min(30).max(1440).default(30),
})

const parsed = schema.safeParse(process.env)

if (!parsed.success) {
  console.error('❌ Invalid environment configuration:')
  for (const issue of parsed.error.issues) console.error(`   • ${issue.path.join('.')}: ${issue.message}`)
  process.exit(1)
}

const isLocal = (url: string) => /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(url)
const appUrl = parsed.data.APP_URL ?? parsed.data.CORS_ORIGINS.find((o) => /^https?:\/\//.test(o)) ?? 'http://localhost:5173'

export const env = { ...parsed.data, APP_URL: appUrl.replace(/\/+$/, '') }
export const isProduction = env.NODE_ENV === 'production'

// Links in e-mails/push must point at the public site: a localhost link breaks
// the button and makes mail providers treat the message as suspicious.
if (isProduction && isLocal(env.APP_URL)) console.warn('⚠️  APP_URL is not set to the public web app URL — e-mail and push links will not work.')
else if (isProduction && !parsed.data.APP_URL) console.warn(`ℹ️  APP_URL not set; using ${env.APP_URL} (first CORS origin) for e-mail and push links.`)
