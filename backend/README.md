# Foodnesi API

This is the REST API for the Foodnesi marketplace. It uses Node.js, Express 5,
TypeScript, MongoDB (Mongoose 8), Zod validation and JWT bearer auth.

## Setup

```bash
cd backend
cp .env.example .env
npm install
npm run seed      # test partner + customer (development only)
npm run dev       # http://localhost:4000/api, check /api/health
```

| Command | Description |
| --- | --- |
| `npm run dev` | Start with auto-reload (`tsx watch`) |
| `npm run build` / `npm start` | Compile to `dist/` / run the compiled server |
| `npm run typecheck` | TypeScript check only |
| `npm run seed` | **Drops the database** and loads one test partner (3 locations, offers for 3 days) + a test customer. Refuses when `NODE_ENV=production` or when real accounts exist (`--force` overrides) |
| `npm run set-role -- <email> <customer\|business\|admin>` | Grant a role to an existing account (e.g. make yourself admin) |

### Environment variables

The server validates all variables at startup and exits with a clear message
if any are missing.

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `MONGODB_URI` | ✅ | – | Atlas or local connection string |
| `JWT_SECRET` | ✅ | – | ≥ 32 chars. Generate: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` |
| `JWT_EXPIRES_IN` | | `60d` | Sign-out after this long without use; the token is renewed daily while the app is used (`X-Session-Token`). |
| `PORT` | | `4000` | |
| `NODE_ENV` | | `development` | `production` hides internal error details |
| `CORS_ORIGINS` | | `http://localhost:5173` | Comma-separated list of browser origins |
| `MONGODB_TRANSACTIONS` | | `auto` | `auto` / `on` / `off` (see below) |
| `DEFAULT_MARKET` | | `RS` | Market from `src/config/markets.ts` |
| `AUTH_RATE_LIMIT_MAX` | | `20` | Login/register attempts per IP per 15 min |

`.env` is git-ignored. Never commit real credentials.

### Connecting MongoDB Atlas

1. Create a cluster. The free M0 tier works.
2. **Database Access**: create a database user with a strong password.
3. **Network Access**: add your IP for development. For production, add your
   host's egress IPs (or use VPC peering or private endpoints).
4. **Connect → Drivers**: copy the connection string, put the database name
   after the host, and set it in `.env`:
   `MONGODB_URI=mongodb+srv://USER:PASSWORD@cluster0.xxxxx.mongodb.net/zalogaj?retryWrites=true&w=majority`
   URL-encode special characters in the password.
5. Run `npm run seed`, then `npm run dev`. The log should say
   `transactions: on`.

For local development without Atlas, use `mongodb://127.0.0.1:27017/zalogaj`.
A standalone local server works too; see the next section.

## Countries and currencies

Supported countries live in `src/config/markets.ts` (backend) and `src/config/markets.ts` (frontend):
RS (RSD), BA (BAM), ME (EUR), HR (EUR), SI (EUR), MK (MKD). To add a country, add it to both files.

- A location's **currency and timezone come from its country** and can't change later (`COUNTRY_LOCKED`).
- **One currency per partner**: statements and payments are per partner, so all of a partner's locations share a currency (`CURRENCY_MISMATCH`); a business in another currency zone uses a separate partner account.
- Prices are always stored and shown in the location's currency (`offer.currency`, `reservation.currency`).
- Statements and payments are in the partner's currency; admin totals are returned **per currency** (`currencies[]`), never summed across currencies.
- Fixed-amount promo codes carry a `currency` and apply only to offers in it; percent codes work everywhere.
- `GET /offers?maxPriceMinor=&currency=` compares prices only within that currency.
- The visitor's country (Profile → Zemlja, or detected from the browser timezone) only decides cities, the default city and the price-filter currency; it's also saved on the account (`PATCH /auth/me { countryCode }`).

## Reservations and inventory

The reservation code lives in `src/services/reservation.service.ts`.

* **No overselling.** The stock check and the decrement are a single
  conditional update:
  `findOneAndUpdate({ _id, status: 'active', pickupEnd > now, quantityAvailable ≥ qty, maxPerReservation ≥ qty }, { $inc: { quantityAvailable: -qty } })`.
  MongoDB applies it atomically per document, so concurrent requests can't
  push stock below zero. In testing, 10 parallel requests for 3 bags gave
  exactly 3 reservations and 7 `409 SOLD_OUT` responses.
* **Price snapshot.** The reservation stores `unitPriceMinor`,
  `originalUnitPriceMinor`, `totalMinor`, currency, title and pickup window as
  they were at booking time.
* **Pickup:** staff scan the customer's QR code (or type the short code).
  Collecting is a status-guarded update, so it happens exactly once.
  Pay-at-pickup reservations are recorded as `payment.status = 'paid'`.
  Staff responses include the customer's name; customers never see other
  users' data.
* **Statuses:** `pending_payment` (reserved for online payments) →
  `confirmed` → `collected` | `cancelled` | `expired`.
  * A background job runs every 5 minutes and marks unclaimed reservations
    `expired` once the grace period after pickup has passed.
* **Cancellation rules** come from the market config:
  * Customers may cancel until `cancellationCutoffMinutes` before pickup
    starts. In Serbia that is 30 minutes.
  * The business may cancel any active reservation.
  * Cancellation is idempotent: a status-guarded update restores stock exactly
    once.
* **Transactions.** Creating a reservation touches two documents: the offer
  decrement and the reservation insert. `utils/transaction.ts` handles both
  setups:
  * On a **replica set or sharded cluster**, which includes **every MongoDB
    Atlas tier**, both writes run in one multi-document transaction.
  * On a **standalone** `mongod`, which doesn't support transactions, each
    step is still atomic. If a later step fails, a compensating update (e.g.
    restocking) runs.
  * `MONGODB_TRANSACTIONS=on` makes the server refuse to start without
    transaction support. Use it in production.
* **Payments later:** create the reservation as `pending_payment` with
  `payment.method = 'online'` and `payment.holdExpiresAt`. Confirm it from the
  payment provider's webhook, and release stock when the hold expires. The
  cancellation path already marks where refunds belong.

## Online payment (Stripe)

Customers **prepay bags online** (Stripe Checkout) at every location by default.
Paying in the shop is an exception that only a super admin (role `admin`) can
approve: Admin → Lokacije → "Odobri plaćanje u lokalu"
(`PATCH /api/admin/businesses/:id/pay-at-pickup`). The partner is notified and
the change is written to the audit log.

Flow:

1. `POST /reservations` at an online location holds the bags (`pending_payment`)
   and returns `payment.checkoutUrl` (Stripe-hosted page). Nothing is announced yet.
2. Paid → webhook `checkout.session.completed` (or `POST /reservations/:id/payment/sync`
   when the customer returns) → `confirmed`, ticket e-mail and "new order" to the partner.
3. Not paid within `PAYMENT_HOLD_MINUTES` → the payment page is closed and the bags go
   back on sale (webhook `checkout.session.expired` or the 5-minute job).
4. Cancelled after paying (customer before the cutoff, or the partner) → full refund.
5. The monthly statement subtracts online-paid amounts (bags + delivery) from what the
   partner owes, so a negative balance = the platform pays the partner.

The Stripe account is shared with other company apps: everything carries
`metadata.app = STRIPE_APP`, and the webhook ignores other apps' events. Give this
app its own webhook endpoint `https://<api>/api/stripe/webhook` with
`checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`.

Local testing: `stripe listen --forward-to localhost:4000/api/stripe/webhook`, put the
printed `whsec_...` in `STRIPE_WEBHOOK_SECRET`, pay with `4242 4242 4242 4242`
(3-D Secure: `4000 0025 0000 3155`, declined: `4000 0000 0000 0002`).

## API

Base path: `/api`. Requests and responses are JSON.

* Success: `{ "data": … }`, or `{ "data": [...], "meta": { page, limit, total } }` for lists.
* Error: `{ "error": { "code": "SOLD_OUT", "message": "…", "details"?: … } }`.
* Status codes: `400` validation, `401` not authenticated, `403` not allowed,
  `404` not found, `409` conflict (sold out, duplicates, invalid state), `429`
  rate limited.
* Auth: `Authorization: Bearer <token>` from login/register. The role is read from the database on every request, so role changes apply immediately.
* Money is in integer minor units; dates are ISO-8601 UTC.

| Method & path | Access | Notes |
| --- | --- | --- |
| `POST /auth/register` | public, rate-limited | Always creates a `customer` |
| `POST /auth/login` | public, rate-limited | |
| `GET /auth/me` | user | |
| `GET /admin/stats` | admin | Counts: users by role, locations, live offers, reservations |
| `GET /admin/users` | admin | `?q=&role=&page=&limit=`; includes each user's location count |
| `PATCH /admin/users/:id/role` | admin | `{ role }`. Can't change your own role or demote the last admin |
| `GET /admin/businesses` | admin | All locations incl. inactive, with owner and live offer count (`?q=&status=active\|inactive`) |
| `GET /businesses` | public | `?city=&category=&page=&limit=`; `?owner=me` lists your own |
| `GET /businesses/:id` | public | Inactive businesses are visible only to the owner or an admin |
| `POST /businesses` | business, admin | Timezone and currency default from the market |
| `PATCH /businesses/:id` | owner, admin | Syncs denormalized offer fields; deactivating pauses offers |
| `DELETE /businesses/:id` | owner, admin | `409` while reservations are active; soft-deletes (hides) a location with history, otherwise removes it and its offers |
| `GET /businesses/:id/offers` | owner, admin | All of a location's offers incl. paused and past (partner portal) |
| `GET /businesses/:id/reviews` | public | |
| `POST /businesses/:id/reviews` | user | Needs one of *your* **collected** reservations at that business; one review per reservation |
| `GET /offers` | public | `q, category, businessId, lat, lng, maxDistanceKm, maxPriceMinor, pickupDay=today\|tomorrow, timeOfDay=morning\|afternoon\|evening, sort=distance\|price\|popularity\|pickup, page, limit` |
| `GET /offers/locations` | public | Map pins: `minLat, maxLat, minLng, maxLng` (+ list filters). One row per location with live offers: cheapest available price and bags left |
| `GET /offers/:id` | public | |
| `POST /offers` | owner of `businessId`, admin | |
| `PATCH /offers/:id` | owner, admin | Changing `quantityTotal` shifts availability by the same amount; it can't go below what's already reserved |
| `DELETE /offers/:id` | owner, admin | `409` while reservations are active; offers with past reservations are archived |
| `GET /reservations` | user | `?scope=upcoming\|history\|all`; owners can pass `?businessId=` |
| `GET /reservations/:id` | customer, business owner, admin | Anyone else gets `404` |
| `POST /reservations` | user | `{ offerId, quantity }` |
| `PATCH /reservations/:id/cancel` | customer, business owner, admin | Follows the cancellation rules |
| `PATCH /reservations/:id/collect` | business owner, admin | Marks the pickup as done (from the list) |
| `POST /reservations/collect` | business, admin | `{ code, reservationId? }` from a QR scan or typed code. Only searches your own businesses. `409 ALREADY_COLLECTED / RESERVATION_CANCELLED / RESERVATION_EXPIRED / AMBIGUOUS_CODE`, `404 CODE_NOT_FOUND` |
| `GET /partner/sales` | business, admin | `?date=YYYY-MM-DD&businessId=`. Per location/offer for that local day: total, sold, collected, pending, not collected, cancelled, remaining, revenue |
| `GET /favorites` | user | Expanded with business (+ active offer count) or offer |
| `POST /favorites` | user | `{ targetType: 'business'\|'offer', targetId }`; idempotent |
| `DELETE /favorites/:id` | owner | |
| `POST /auth/forgot-password` · `POST /auth/reset-password` | public, rate-limited | `{ email }` → always 200 (no account enumeration) · `{ token, password }` → new session; older tokens are rejected |
| `DELETE /auth/me` | user | `{ password }`. Anonymizes the account; refused with active reservations or own locations |
| `GET /notifications` · `GET /notifications/unread-count` · `POST /notifications/read-all` | user | In-app notifications (auto-deleted after 90 days) |
| `GET /waitlist` · `PUT /waitlist/:offerId` · `DELETE /waitlist/:offerId` | user | "Notify me" for sold-out offers |
| `POST /reservations/:id/share` | owner | Returns a secret token for a friend's pickup link |
| `GET /pickup/:token` | public | Pickup pass (QR data, code, place and time) behind a share link |
| `GET /partner/orders` | business, admin | `?date=&status=active\|collected\|cancelled\|expired`, reservations for the day at own locations |
| `POST /partner-applications` · `GET /partner-applications/me` | user | "Postani partner" (one pending application per user) |
| `PATCH /admin/users/:id/block` | admin | `{ blocked }` |
| `GET /admin/reservations` | admin | `?status=&q=` (q matches pickup code or offer title) |
| `GET /admin/reviews` · `PATCH /admin/reviews/:id` | admin | Moderation `{ hidden }`; rating average kept consistent |
| `GET /admin/applications` · `PATCH /admin/applications/:id` | admin | `{ status: approved\|rejected, note? }` |
| `GET /admin/audit` | admin | Audit log of administrative actions |
| `GET /admin/statements?month=` | finance.view | Monthly statement per partner incl. payments and status (`unpaid\|partial\|paid\|overpaid`) |
| `GET /admin/statements/outstanding` | finance.view | Every month not fully settled, per partner |
| `POST /admin/payments` · `DELETE /admin/payments/:id` | finance.manage | Confirm a payment `{ ownerId, month, amountMinor, direction: to_platform\|to_partner, method, paidAt?, note? }` / undo it |
| `GET /admin/partners/:id/standing` | partners.manage | Partner status and moderation history |
| `PATCH /admin/partners/:id/status` | partners.manage | `{ status: active\|paused\|blocked, reason }` – paused/blocked hides all locations and offers |
| `POST /admin/partners/:id/warnings` · `PATCH /admin/partner-notes/:id/resolve` | partners.manage | Warning visible to the partner / mark resolved |
| `DELETE /admin/partners/:id` | partners.manage | `{ reason }`; refused while there are active reservations; sales and payment history kept |
| `GET /partner/standing` · `GET /partner/statements/outstanding` | partner | Own status/warnings and unsettled months |
| `GET /health` | public | |

## Structure

```text
src/
├── app.ts / server.ts      # Express app factory / startup, expiry job, graceful shutdown
├── config/                 # env (Zod-validated), db connection, markets
├── models/                 # User, Business, Offer, Reservation, Favorite, Review
├── validators/             # Zod schemas per resource
├── middleware/             # authenticate / optionalAuth / requireRole, errors
├── controllers/            # HTTP layer: parse input → call service → respond
├── services/               # Business logic and authorization (ownership checks)
├── routes/                 # Routers mounted under /api
├── utils/                  # ApiError, response helpers, serializers, time zones, transactions
├── types/                  # Express request augmentation
├── scripts/                # set-role CLI
└── seed/                   # Test data + seed script
```

Design notes:

* **Geo search.** Offers keep a denormalized GeoJSON `location`, business name
  and city, so `$geoNear` with a 2dsphere index handles distance filtering and
  sorting in a single query. `PATCH /businesses/:id` keeps these copies in
  sync.
* **One business per location.** A chain registers each store as its own
  business under the same owner account.
* **Timezones.** Times are stored in UTC. Each offer carries its business's
  IANA timezone, which drives "today/tomorrow" and time-of-day filters.

## Production checklist

* `NODE_ENV=production` and `MONGODB_TRANSACTIONS=on`, with a strong unique
  `JWT_SECRET`.
* Set `CORS_ORIGINS` to the real web origin(s).
* Run behind HTTPS. `trust proxy` is enabled for one proxy hop, which the rate
  limiter needs.
* Run only one instance of the expiry job, or move it to a scheduled worker,
  once you scale horizontally.
