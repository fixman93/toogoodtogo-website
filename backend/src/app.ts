import cors from 'cors'
import express from 'express'
import helmet from 'helmet'
import { env } from './config/env.js'
import { handleStripeWebhook } from './controllers/stripeWebhook.controller.js'
import { SESSION_TOKEN_HEADER } from './middleware/auth.js'
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js'
import { apiRouter } from './routes/index.js'

export function createApp() {
  const app = express()
  /** The iOS (capacitor://) and Android (https://localhost) apps — the same in every environment. */
  const NATIVE_APP_ORIGINS = ['capacitor://localhost', 'https://localhost']

  app.set('trust proxy', 1)
  app.disable('x-powered-by')
  app.use(helmet())
  app.use(
    cors({
      origin: (origin, callback) => callback(null, !origin || env.CORS_ORIGINS.includes(origin) || NATIVE_APP_ORIGINS.includes(origin)),
      credentials: false,
      // Renewed session token (sliding sign-in), read by the web app.
      exposedHeaders: [SESSION_TOKEN_HEADER],
    }),
  )
  // Stripe signs the exact bytes it sent: this route needs the raw body, so it
  // must come BEFORE express.json().
  app.post('/api/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }), handleStripeWebhook)
  app.use(express.json({ limit: '100kb' }))

  app.use('/api', apiRouter)

  app.use(notFoundHandler)
  app.use(errorHandler)
  return app
}
