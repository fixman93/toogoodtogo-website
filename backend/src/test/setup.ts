// Runs before any test file is imported — config/env.ts validates at import
// time and exits the process if these are missing, so they must exist first.
process.env.MONGODB_URI ??= 'mongodb://127.0.0.1:27017/foodnesi-test'
process.env.JWT_SECRET ??= 'test-only-secret-at-least-32-characters-long'
// A standalone mongodb-memory-server instance isn't a replica set — no multi-doc transactions.
process.env.MONGODB_TRANSACTIONS ??= 'off'
// Tests must never reach real services: dotenv doesn't override variables that are
// already set, so empty values here win over backend/.env (MailerSend's daily quota,
// real pushes to phones, Stripe objects on the shared account).
for (const key of ['MAILERSEND_API_KEY', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'APNS_PRIVATE_KEY', 'APNS_KEY_FILE']) {
  process.env[key] = ''
}
