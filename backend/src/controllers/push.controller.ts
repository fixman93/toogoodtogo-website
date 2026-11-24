import type { Request, Response } from 'express'
import { z } from 'zod'
import { currentUser } from '../middleware/auth.js'
import * as pushService from '../services/push.service.js'
import { ok } from '../utils/respond.js'

const subscriptionBody = z.object({
  endpoint: z.url(),
  keys: z.object({ p256dh: z.string().min(10), auth: z.string().min(4) }),
})

export function publicKey(_req: Request, res: Response) {
  ok(res, pushService.publicKey())
}

export async function subscribe(req: Request, res: Response) {
  await pushService.subscribe(currentUser(req), subscriptionBody.parse(req.body), req.get('user-agent'))
  res.status(204).end()
}

const deviceBody = z.object({ token: z.string().regex(/^[0-9a-fA-F]{32,200}$|^[\w:-]{32,400}$/), platform: z.enum(['ios', 'android']) })

export async function registerDevice(req: Request, res: Response) {
  await pushService.registerDevice(currentUser(req), deviceBody.parse(req.body))
  res.status(204).end()
}

export async function unregisterDevice(req: Request, res: Response) {
  const { token } = z.object({ token: z.string().min(16).max(400) }).parse(req.body)
  await pushService.unregisterDevice(currentUser(req), token)
  res.status(204).end()
}

export async function unsubscribe(req: Request, res: Response) {
  const { endpoint } = z.object({ endpoint: z.url() }).parse(req.body)
  await pushService.unsubscribe(currentUser(req), endpoint)
  res.status(204).end()
}
